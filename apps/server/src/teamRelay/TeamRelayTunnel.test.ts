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
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcServer from "effect/rpc/RpcServer";
import * as NodeHttp from "node:http";

import { layerTestAnalytics } from "../../testkit/AnalyticsFixtures.ts";
import { makeFakeRelay } from "../../testkit/TeamRelayTunnelFixtures.ts";
import * as AuthHttp from "../auth/http.ts";
import { makeDpopKey } from "../auth/dpop.testkit.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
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
        Layer.provide(TeamRelayHttp.layer.pipe(Layer.provide(TeamRelayConnect.layer))),
        Layer.provide(AuthHttp.layerAuthenticatedAuth),
      ),
      route,
    );
    const context = yield* Layer.build(
      TeamRelayTunnel.layer.pipe(
        Layer.provideMerge(
          HttpRouter.serve(layerRoutes, { disableListenLog: true, disableLogger: true }),
        ),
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
    };
  });

/** A phone's connect request, with anything it signs or sends open to change. */
const connectRequest = (
  relay: { readonly signedUrl: string },
  thumbprint: string,
  now: number,
  overrides: { readonly u?: string; readonly signedBody?: string } = {},
) => {
  const body = JSON.stringify({ clientProofKeyThumbprint: thumbprint });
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
          return { mine: true };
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
      const phone = connectRequest(relay, key.thumbprint, now);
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
  }>([
    { name: "another person's phone", status: 403, answer: { mine: false } },
    { name: "a relay that doesn't answer", status: 403, answer: undefined },
    { name: "an answer that isn't the contract's", status: 403, answer: "true" },
    { name: "a replayed signature", status: 401, answer: { mine: true }, alreadySent: true },
    {
      name: "a signature for the listener's own URL",
      status: 401,
      answer: { mine: true },
      sign: (signedUrl) => ({ u: new URL(TEAM_RELAY_CONNECT_PATH, signedUrl).href }),
    },
    {
      name: "a signature over another body",
      status: 401,
      answer: { mine: true },
      sign: () => ({ signedBody: JSON.stringify({ clientProofKeyThumbprint: "other" }) }),
    },
  ])("refuses $name", ({ answer, sign, status, alreadySent }) =>
    Effect.gen(function* () {
      const relay = yield* makeFakeRelay({ answer: () => answer });
      const { auth } = yield* serve(relay.relayUrl);
      yield* Queue.take(relay.hosts);
      const url = `${relay.phoneUrl}${TEAM_RELAY_CONNECT_PATH}`;
      const { init } = connectRequest(
        relay,
        makeDpopKey().thumbprint,
        yield* nowSeconds,
        sign?.(relay.signedUrl),
      );
      if (alreadySent) expect((yield* send(url, init)).status).toBe(200);
      const issued = (yield* auth.listPairingLinks()).length;
      expect((yield* send(url, init)).status).toBe(status);
      expect((yield* auth.listPairingLinks()).length).toBe(issued);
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
