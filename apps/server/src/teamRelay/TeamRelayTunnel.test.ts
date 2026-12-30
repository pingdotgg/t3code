// oxlint-disable effecttsgo/node-builtin-import -- the listener under test is a node http server.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { WebSocket } from "@effect/platform-node/NodeWS";
import { describe, expect, it } from "@effect/vitest";
import { schnorr } from "@noble/curves/secp256k1";
import {
  AuthAccessTokenType,
  AuthEnvironmentBootstrapTokenType,
  AuthTokenExchangeGrantType,
} from "@t3tools/contracts/auth";
import {
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import {
  TEAM_RELAY_CONNECT_PATH,
  TeamRelayConnectResponse,
} from "@t3tools/contracts/teamRelayTunnel";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as NetAddress from "effect/net/NetAddress";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcServer from "effect/rpc/RpcServer";
import * as NodeHttp from "node:http";

import { layerTestAnalytics } from "../../testkit/AnalyticsFixtures.ts";
import { KEY_TURNED_AWAY, makeFakeRelay } from "../../testkit/TeamRelayTunnelFixtures.ts";
import * as AuthHttp from "../auth/http.ts";
import { makeDpopKey } from "../auth/dpop.testkit.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Ws from "../ws.ts";
import * as TeamRelayHttp from "./http.ts";
import { nostrAuthorization, signHttpRequest, TEAM_RELAY_KEY_SECRET } from "./nip98.ts";
import { asNostrEvent, hasValidSignature, publicKeyOf, tagValue } from "./nostr.ts";
import * as TeamRelay from "./TeamRelay.ts";
import * as TeamRelayConnect from "./TeamRelayConnect.ts";
import * as TeamRelayTunnel from "./TeamRelayTunnel.ts";

class TunnelTestApi extends HttpApi.make("environment")
  .add(EnvironmentHttpApi.groups.auth)
  .add(EnvironmentHttpApi.groups.teamRelay) {}

const LABEL = "Study Mac – büro";
const encoder = new TextEncoder();
const nowSeconds = Effect.map(Clock.currentTimeMillis, (now) => Math.floor(now / 1000));
const decodeConnected = Schema.decodeUnknownSync(TeamRelayConnectResponse);

const layerPlatform = HttpPlatform.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeHttpClient.layerUndici),
  ),
  Layer.provideMerge(Etag.layerWeak),
);

/** A signed-in server whose relay is `relay`, listening on loopback like the desktop app's. */
const serve = (relayUrl: string) =>
  Effect.gen(function* () {
    const connections = yield* Queue.unbounded<Ws.WsConnectionContext>();
    const route = Ws.makeWsRoute((connection) =>
      Queue.offer(connections, connection).pipe(
        Effect.andThen(RpcServer.make(RpcGroup.make(), Ws.WS_RPC_SERVER_OPTIONS)),
      ),
    );
    const layerEnvironment = Layer.effect(
      ServerEnvironment.ServerEnvironment,
      Effect.gen(function* () {
        const { getEnvironmentId } = yield* ServerEnvironment.ServerEnvironmentIdentity;
        const environmentId = yield* getEnvironmentId;
        return ServerEnvironment.ServerEnvironment.of({
          getEnvironmentId,
          getDescriptor: Effect.succeed({
            environmentId,
            label: LABEL,
            platform: { os: "darwin", arch: "arm64" },
            serverVersion: "0.0.0",
            capabilities: { repositoryIdentity: true },
          }),
        });
      }),
    );
    const layerKey = Layer.effectDiscard(
      ServerSecretStore.ServerSecretStore.pipe(
        Effect.flatMap((secrets) =>
          secrets.set(TEAM_RELAY_KEY_SECRET, schnorr.utils.randomPrivateKey()),
        ),
      ),
    );
    const layerBase = Layer.mergeAll(EnvironmentAuth.layer, layerEnvironment, layerKey).pipe(
      Layer.provideMerge(ServerEnvironment.layerIdentity),
      Layer.provideMerge(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          SqlitePersistence.layerMemory,
          ServerSecretStore.layer,
          ServerSettings.layerTest({ teamRelayUrl: relayUrl }),
          layerTestAnalytics,
        ),
      ),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-relay-tunnel-" })),
      Layer.provideMerge(layerPlatform),
    );
    const layerRoutes = Layer.merge(
      HttpApiBuilder.layer(TunnelTestApi).pipe(
        Layer.provide(AuthHttp.layer),
        Layer.provide(TeamRelayHttp.layer),
        Layer.provide(AuthHttp.layerAuthenticatedAuth),
      ),
      route,
    );
    const context = yield* Layer.build(
      TeamRelayTunnel.layer.pipe(
        Layer.provideMerge(
          HttpRouter.serve(layerRoutes, { disableListenLog: true, disableLogger: true }),
        ),
        Layer.provideMerge(TeamRelayConnect.layer),
        Layer.provideMerge(TeamRelay.layer),
        Layer.provideMerge(
          NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 }),
        ),
        Layer.provideMerge(Layer.fresh(layerBase)),
      ),
    );
    return {
      connections,
      auth: Context.get(context, EnvironmentAuth.EnvironmentAuth),
      settings: Context.get(context, ServerSettings.ServerSettingsService),
      teamRelay: Context.get(context, TeamRelay.TeamRelay),
      connect: Context.get(context, TeamRelayConnect.TeamRelayConnect),
      sessions: Context.get(context, SessionStore.SessionStore),
      address: Context.get(context, HttpServer.HttpServer).address,
    };
  });

/** A phone's connect request, with anything it signs or sends open to change. */
const connectRequest = (
  relay: { readonly signedUrl: string },
  thumbprint: string,
  now: number,
  environmentId: string,
  overrides: { readonly u?: string; readonly signedBody?: string } = {},
) => {
  const body = JSON.stringify({ clientProofKeyThumbprint: thumbprint, environmentId });
  const secretKey = schnorr.utils.randomPrivateKey();
  const event = signHttpRequest(
    secretKey,
    {
      u: overrides.u ?? `${relay.signedUrl}${TEAM_RELAY_CONNECT_PATH}`,
      method: "POST",
      body: encoder.encode(overrides.signedBody ?? body),
    },
    now,
  );
  return {
    pubkey: publicKeyOf(secretKey),
    init: {
      method: "POST",
      headers: { "content-type": "application/json", authorization: nostrAuthorization(event) },
      body,
    },
  };
};

// oxlint-disable-next-line effecttsgo/global-fetch-in-effect -- a phone's own requests, status and all.
const send = (url: string, init: RequestInit) => Effect.promise(() => fetch(url, init));

const MY_PHONE = { mine: true, phone: true };

describe("Team Relay tunnel", () => {
  it.live("lets this person's phone in through the relay, as a remote client", () =>
    Effect.gen(function* () {
      const asked: unknown[] = [];
      const relay = yield* makeFakeRelay({
        // A phone on the server's own tailnet still comes through the relay.
        clientIp: "100.101.102.103",
        answer: (method, params) => {
          if (method !== "teamrelay.ismykey") return {};
          asked.push(...params);
          return { mine: true, phone: true };
        },
      });
      const { auth, connections, teamRelay } = yield* serve(relay.relayUrl);

      const { headers } = yield* Queue.take(relay.hosts);
      const { pubkey } = yield* teamRelay.credentials;
      const signed = asNostrEvent(
        JSON.parse(
          Buffer.from(headers.authorization!.replace("Nostr ", ""), "base64").toString("utf8"),
        ),
      )!;
      expect(hasValidSignature(signed)).toBe(true);
      expect(signed.pubkey).toBe(pubkey);
      expect(tagValue(signed, "u")).toBe(relay.relayUrl.replace("ws:", "http:") + "tunnel/host");
      expect(decodeURIComponent(String(headers["x-hub-label"]))).toBe(LABEL);

      const now = yield* nowSeconds;
      const key = makeDpopKey();
      const phone = connectRequest(
        relay,
        key.thumbprint,
        now,
        String(headers["x-hub-environment"]),
      );
      const response = yield* send(`${relay.phoneUrl}${TEAM_RELAY_CONNECT_PATH}`, phone.init);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const connected = decodeConnected(yield* Effect.promise(() => response.json()));
      expect(connected.environmentId).toBe(headers["x-hub-environment"]);
      expect(asked).toEqual([phone.pubkey]);

      const proof = (signer: typeof key, url: string, token = "") =>
        signer.sign({ method: "POST", url, token, iat: now });
      const redeem = (dpop: string) =>
        send(`${relay.phoneUrl}/oauth/token`, {
          method: "POST",
          headers: { dpop },
          body: new URLSearchParams({
            grant_type: AuthTokenExchangeGrantType,
            subject_token: connected.credential,
            subject_token_type: AuthEnvironmentBootstrapTokenType,
            requested_token_type: AuthAccessTokenType,
          }),
        });
      const tokenUrl = `${relay.signedUrl}/oauth/token`;
      const wrongKey = yield* redeem(proof(makeDpopKey(), tokenUrl));
      expect(wrongKey.status).toBe(401);
      yield* Effect.promise(() => wrongKey.body?.cancel() ?? Promise.resolve());
      for (const wrong of [
        tokenUrl.replace("phone-1", "phone-2"),
        new URL("/oauth/token", tokenUrl).href,
      ]) {
        const refused = yield* redeem(proof(key, wrong));
        expect(refused.status).toBe(401);
        yield* Effect.promise(() => refused.body?.cancel() ?? Promise.resolve());
      }
      const exchanged = yield* redeem(proof(key, tokenUrl));
      expect(exchanged.status).toBe(200);
      const { access_token: token } = yield* Effect.promise(
        () => exchanged.json() as Promise<{ access_token: string }>,
      );

      const ticketPath = "/api/auth/websocket-ticket/rpc";
      const ticketResponse = yield* send(`${relay.phoneUrl}${ticketPath}`, {
        method: "POST",
        headers: {
          authorization: `DPoP ${token}`,
          dpop: proof(key, `${relay.signedUrl}${ticketPath}`, token),
        },
      });
      expect(ticketResponse.status).toBe(200);
      const { ticket } = yield* Effect.promise(
        () => ticketResponse.json() as Promise<{ ticket: string }>,
      );
      const query = new URLSearchParams({
        [ORCHESTRATION_PROTOCOL_QUERY_PARAM]: String(ORCHESTRATION_PROTOCOL_VERSION),
        wsTicket: ticket,
        dpop: key.sign({
          method: "GET",
          url: `${relay.signedUrl}/ws`,
          token: ticket,
          iat: now,
        }),
      });
      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => new WebSocket(`${relay.phoneUrl.replace("http:", "ws:")}/ws?${query}`)),
        (opened) => Effect.sync(() => opened.terminate()),
      );
      const answer = yield* Effect.promise(
        () =>
          new Promise<string>((resolve, reject) => {
            socket.once("error", reject);
            socket.once("open", () => socket.send('{"_tag":"Ping"}'));
            socket.once("message", (data) => resolve(String(data)));
          }),
      );
      expect(answer).toContain("Pong");

      const { session, directFileAttachments } = yield* Queue.take(connections);
      expect(session.subject).toBe(EnvironmentAuth.CLOUD_CONNECT_SUBJECT);
      expect(directFileAttachments).toBeUndefined();
      const [device] = yield* auth.listClientSessions(session.sessionId);
      expect(device?.client.ipAddress).toBe("100.101.102.103");
    }).pipe(Effect.scoped),
  );

  it.live.each<{
    readonly name: string;
    readonly status: number;
    readonly answer?: unknown;
    readonly sign?: (signedUrl: string) => { readonly u?: string; readonly signedBody?: string };
    readonly alreadySent?: boolean;
    readonly environmentId?: string;
  }>([
    { name: "another person's phone", status: 403, answer: { mine: false, phone: false } },
    {
      name: "this person's other computer",
      status: 403,
      answer: { mine: true, phone: false },
    },
    {
      name: "a request signed for another computer",
      status: 403,
      answer: MY_PHONE,
      environmentId: "another-environment",
    },
    { name: "a relay that doesn't answer", status: 403, answer: undefined },
    { name: "an answer that isn't the contract's", status: 403, answer: "true" },
    { name: "a replayed signature", status: 401, answer: MY_PHONE, alreadySent: true },
    {
      name: "a signature for the listener's own URL",
      status: 401,
      answer: MY_PHONE,
      sign: (signedUrl) => ({ u: new URL(TEAM_RELAY_CONNECT_PATH, signedUrl).href }),
    },
    {
      name: "a signature over another body",
      status: 401,
      answer: MY_PHONE,
      sign: () => ({ signedBody: JSON.stringify({ clientProofKeyThumbprint: "other" }) }),
    },
  ])("refuses $name", ({ answer, sign, status, alreadySent, environmentId }) =>
    Effect.gen(function* () {
      const relay = yield* makeFakeRelay({ answer: () => answer });
      const { auth } = yield* serve(relay.relayUrl);
      const { headers } = yield* Queue.take(relay.hosts);
      const url = `${relay.phoneUrl}${TEAM_RELAY_CONNECT_PATH}`;
      const { init } = connectRequest(
        relay,
        makeDpopKey().thumbprint,
        yield* nowSeconds,
        environmentId ?? String(headers["x-hub-environment"]),
        sign?.(relay.signedUrl),
      );
      if (alreadySent) expect((yield* send(url, init)).status).toBe(200);
      const issued = (yield* auth.listPairingLinks()).length;
      expect((yield* send(url, init)).status).toBe(status);
      expect((yield* auth.listPairingLinks()).length).toBe(issued);
    }).pipe(Effect.scoped),
  );

  it.live("refuses a phone that comes straight to the server while phone access is off", () =>
    Effect.gen(function* () {
      const relay = yield* makeFakeRelay({ answer: () => MY_PHONE });
      const { address, settings } = yield* serve(relay.relayUrl);
      const { headers } = yield* Queue.take(relay.hosts);
      if (!NetAddress.isInetAddress(address)) return expect.fail("not listening on a port");
      const origin = `127.0.0.1:${address.port}`;
      const connect = Effect.gen(function* () {
        const { init } = connectRequest(
          relay,
          makeDpopKey().thumbprint,
          yield* nowSeconds,
          String(headers["x-hub-environment"]),
          { u: `https://${origin}${TEAM_RELAY_CONNECT_PATH}` },
        );
        const forwarded = { ...init.headers, "x-forwarded-proto": "https" };
        return yield* send(`http://${origin}${TEAM_RELAY_CONNECT_PATH}`, {
          ...init,
          headers: forwarded,
        });
      });
      expect((yield* connect).status).toBe(200);
      yield* settings.updateSettings({ teamRelayRemoteAccess: false });
      expect((yield* connect).status).toBe(403);
    }).pipe(Effect.scoped),
  );

  it.live.each<{
    readonly name: string;
    readonly end: (server: {
      readonly settings: ServerSettings.ServerSettingsService["Service"];
      readonly teamRelay: TeamRelay.TeamRelay["Service"];
      readonly connect: TeamRelayConnect.TeamRelayConnect["Service"];
      readonly disown: () => void;
      readonly turnAway: () => void;
    }) => Effect.Effect<unknown>;
  }>([
    {
      name: "phone access is turned off",
      end: ({ settings }) =>
        settings.updateSettings({ teamRelayRemoteAccess: false }).pipe(Effect.orDie),
    },
    {
      name: "the server changes accounts",
      end: ({ teamRelay }) => teamRelay.rotateKey.pipe(Effect.ignore),
    },
    {
      name: "the relay disowns the phone",
      end: ({ connect, disown }) =>
        Effect.sync(disown).pipe(Effect.andThen(connect.recheckPhones), Effect.orDie),
    },
    {
      name: "the relay turns this server's own key away",
      end: ({ connect, turnAway }) =>
        Effect.sync(turnAway).pipe(Effect.andThen(connect.recheckPhones), Effect.orDie),
    },
  ])("ends a phone's sessions when $name, but not one it got from a pairing link", ({ end }) =>
    Effect.gen(function* () {
      let answer: unknown = MY_PHONE;
      const relay = yield* makeFakeRelay({ answer: () => answer });
      const { auth, connect, sessions, settings, teamRelay } = yield* serve(relay.relayUrl);
      const { headers } = yield* Queue.take(relay.hosts);
      const { thumbprint } = makeDpopKey();
      const { init } = connectRequest(
        relay,
        thumbprint,
        yield* nowSeconds,
        String(headers["x-hub-environment"]),
      );
      const response = yield* send(`${relay.phoneUrl}${TEAM_RELAY_CONNECT_PATH}`, init);
      const { credential } = decodeConnected(yield* Effect.promise(() => response.json()));
      const paired = yield* auth.issuePairingCredential();
      for (const code of [credential, paired.credential])
        yield* auth.exchangeBootstrapCredentialForAccessToken(
          code,
          undefined,
          { deviceType: "mobile" },
          { proofKeyThumbprint: thumbprint },
        );
      const subjects = Effect.map(auth.listSessions(), (active) =>
        active.map((session) => session.subject).toSorted(),
      );
      const both = yield* subjects;
      expect(both).toHaveLength(2);
      expect(both).toContain(EnvironmentAuth.CLOUD_CONNECT_SUBJECT);

      // An unanswered question is not a no.
      answer = undefined;
      yield* connect.recheckPhones;
      expect(yield* subjects).toEqual(both);

      answer = MY_PHONE;
      const removed = yield* sessions.streamChanges.pipe(
        Stream.filter((change) => change.type === "clientRemoved"),
        Stream.take(1),
        Stream.runCollect,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* end({
        settings,
        teamRelay,
        connect,
        disown: () => (answer = { mine: false, phone: false }),
        turnAway: () => (answer = KEY_TURNED_AWAY),
      });
      yield* Fiber.join(removed);
      expect(yield* subjects).toEqual(
        both.filter((subject) => subject !== EnvironmentAuth.CLOUD_CONNECT_SUBJECT),
      );
    }).pipe(Effect.scoped),
  );

  it.live(
    "authenticates teammates on a shared server with user:<email> subject and revokes on disown",
    () =>
      Effect.gen(function* () {
        let allowed = true;
        const checked: unknown[] = [];
        const relay = yield* makeFakeRelay({
          clientIp: "100.101.102.104",
          answer: (method, params) => {
            if (method !== "teamrelay.checktunnelkey") return {};
            checked.push(params);
            return allowed
              ? {
                  allowed: true,
                  owner: false,
                  phone: false,
                  personId: "person-michael",
                  email: "Michael.Holloway@trulyfreehome.com",
                  displayName: "Michael Holloway",
                }
              : {
                  allowed: false,
                  owner: false,
                  phone: false,
                  personId: null,
                  email: null,
                  displayName: null,
                };
          },
        });
        const { auth, connect, sessions, settings } = yield* serve(relay.relayUrl);
        yield* settings.updateSettings({ sharedEnvironment: true });

        const { headers } = yield* Queue.take(relay.hosts);
        const envId = String(headers["x-hub-environment"]);
        const { thumbprint } = makeDpopKey();
        const req = connectRequest(relay, thumbprint, yield* nowSeconds, envId);
        const response = yield* send(`${relay.phoneUrl}${TEAM_RELAY_CONNECT_PATH}`, req.init);
        expect(response.status).toBe(200);
        const { credential } = decodeConnected(yield* Effect.promise(() => response.json()));
        expect(checked).toEqual([[envId, req.pubkey]]);

        const paired = yield* auth.issuePairingCredential();
        for (const code of [credential, paired.credential]) {
          yield* auth.exchangeBootstrapCredentialForAccessToken(
            code,
            undefined,
            { deviceType: "desktop" },
            { proofKeyThumbprint: thumbprint },
          );
        }

        const subjects = Effect.map(auth.listSessions(), (active) =>
          active.map((session) => session.subject).toSorted(),
        );
        const both = yield* subjects;
        expect(both).toContain("user:michael.holloway@trulyfreehome.com");
        expect(both).toHaveLength(2);

        const removed = yield* sessions.streamChanges.pipe(
          Stream.filter((change) => change.type === "clientRemoved"),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkScoped({ startImmediately: true }),
        );
        allowed = false;
        yield* connect.recheckPhones;
        yield* Fiber.join(removed);
        expect(yield* subjects).toEqual(
          both.filter((subject) => subject !== "user:michael.holloway@trulyfreehome.com"),
        );
      }).pipe(Effect.scoped),
  );

  it.live("closes when the setting is turned off or the server signs out", () =>
    Effect.gen(function* () {
      const relay = yield* makeFakeRelay({ answer: () => ({}) });
      const { settings, teamRelay } = yield* serve(relay.relayUrl);
      const first = yield* Queue.take(relay.hosts);
      yield* settings.updateSettings({ teamRelayRemoteAccess: false });
      yield* Effect.promise(() => first.closed);
      yield* settings.updateSettings({ teamRelayRemoteAccess: true });
      const second = yield* Queue.take(relay.hosts);
      yield* teamRelay.rotateKey.pipe(Effect.ignore);
      yield* Effect.promise(() => second.closed);
    }).pipe(Effect.scoped),
  );
});
