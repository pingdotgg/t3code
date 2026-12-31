import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthTokenExchangeGrantType,
  AuthEnvironmentBootstrapTokenType,
  AuthAccessTokenType,
} from "@t3tools/contracts/auth";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as Etag from "effect/http/Etag";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpRouter from "effect/http/HttpRouter";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import { makeDpopKey } from "./dpop.testkit.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as AuthHttp from "./http.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";

const DEV_TOKEN = "reusable-dev-auth-token-that-is-long-enough";
class AuthTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.auth) {}

const layerConfig = Layer.effect(
  ServerConfig.ServerConfig,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return {
      ...config,
      mode: "web",
      devUrl: new URL("http://127.0.0.1:5173"),
      devAuthToken: Redacted.make(DEV_TOKEN),
    } satisfies ServerConfig.ServerConfig["Service"];
  }),
).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-auth-http-test-" })));

const layerEnvironmentAuth = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(layerConfig),
);
const layerRoutes = HttpApiBuilder.layer(AuthTestApi).pipe(
  Layer.provide(AuthHttp.layer),
  Layer.provide(AuthHttp.layerAuthenticatedAuth),
  Layer.provideMerge(layerEnvironmentAuth),
  Layer.provide(layerConfig),
  Layer.provideMerge(
    HttpPlatform.layer.pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Layer.provideMerge(Etag.layerWeak),
    ),
  ),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const postJson = (path: string, body: unknown, headers?: Readonly<Record<string, string>>) =>
  new Request(`http://127.0.0.1${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: encodeJson(body),
  });

it.effect("sets the selected browser session cookies through the HTTP route", () =>
  Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom;
    const secretStore = yield* ServerSecretStore.ServerSecretStore;
    const requestContext = Context.make(SecureRandom.SecureRandom, random).pipe(
      Context.add(ServerSecretStore.ServerSecretStore, secretStore),
    );
    return yield* Effect.acquireUseRelease(
      Effect.sync(
        () =>
          [
            HttpRouter.toWebHandler(layerRoutes, { disableLogger: true }),
            HttpRouter.toWebHandler(layerRoutes, { disableLogger: true }),
          ] as const,
      ),
      ([environmentA, environmentB]) =>
        Effect.promise(async () => {
          const devResponse = await environmentA.handler(
            postJson("/api/auth/browser-session", { credential: DEV_TOKEN }),
            requestContext,
          );
          expect(devResponse.status).toBe(200);
          const retiredScopeResponse = await environmentA.handler(
            new Request("http://127.0.0.1/oauth/token", {
              method: "POST",
              body: new URLSearchParams({
                grant_type: AuthTokenExchangeGrantType,
                subject_token: DEV_TOKEN,
                subject_token_type: AuthEnvironmentBootstrapTokenType,
                requested_token_type: AuthAccessTokenType,
                scope: "review:write",
              }),
            }),
            requestContext,
          );
          expect(retiredScopeResponse.status).toBe(400);
          expect(await retiredScopeResponse.json()).toMatchObject({ reason: "invalid_scope" });

          const devCookies = devResponse.headers.getSetCookie();
          const devCookie = devCookies.find((cookie) => cookie.startsWith("t3_dev_session_"));
          expect(devCookie).toContain("HttpOnly");
          expect(devCookie).toContain(`=${DEV_TOKEN};`);
          expect(devCookies).toContainEqual(
            expect.stringMatching(/^t3_session_[^=]*=;.*Max-Age=0/),
          );
          expect(devCookies.filter((cookie) => /;\s*Secure/i.test(cookie))).toEqual([]);
          const httpsResponse = await environmentA.handler(
            postJson(
              "/api/auth/browser-session",
              { credential: DEV_TOKEN },
              { "x-forwarded-proto": "https" },
            ),
            requestContext,
          );
          const httpsCookies = httpsResponse.headers.getSetCookie();
          expect(httpsCookies).toHaveLength(2);
          for (const cookie of httpsCookies) expect(cookie).toMatch(/;\s*Secure/i);
          const devCookieHeader = devCookie?.split(";", 1)[0] ?? "";
          const environmentBSession = await environmentB.handler(
            new Request("http://127.0.0.1/api/auth/session", {
              headers: { cookie: devCookieHeader },
            }),
            requestContext,
          );
          expect(environmentBSession.status).toBe(200);
          expect(await environmentBSession.json()).toMatchObject({ authenticated: true });

          const pairingResponse = await environmentA.handler(
            postJson(
              "/api/auth/pairing-token",
              { scopes: ["orchestration:read"] },
              { cookie: devCookieHeader },
            ),
            requestContext,
          );
          expect(pairingResponse.status).toBe(200);
          // Only a session with a proof key can bind a code to it.
          const unboundKeyResponse = await environmentA.handler(
            postJson(
              "/api/auth/pairing-token",
              { bindToSessionKey: true },
              { cookie: devCookieHeader },
            ),
            requestContext,
          );
          expect(unboundKeyResponse.status).toBe(400);
          expect(await unboundKeyResponse.json()).toMatchObject({ reason: "session_key_required" });
          const pairing = (await pairingResponse.json()) as { credential: string };
          const restrictedResponse = await environmentA.handler(
            postJson("/api/auth/browser-session", { credential: pairing.credential }),
            requestContext,
          );
          expect(restrictedResponse.status).toBe(200);
          const restrictedCookies = restrictedResponse.headers.getSetCookie();
          expect(restrictedCookies).toHaveLength(1);
          expect(restrictedCookies[0]).toMatch(/^t3_session_/);
          expect(restrictedCookies[0]).not.toContain("t3_dev_session_");
        }),
      ([environmentA, environmentB]) =>
        Effect.promise(() => Promise.all([environmentA.dispose(), environmentB.dispose()])),
    );
  }).pipe(
    Effect.provide(
      ServerSecretStore.layer.pipe(
        Layer.provide(layerConfig),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

// The web handler runs on its own runtime, so proofs need wall-clock time.
it.live("checks token-endpoint DPoP proofs without writing replay state", () =>
  Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom;
    const baseSecretStore = yield* ServerSecretStore.ServerSecretStore;
    const written: Array<string> = [];
    const recordingSecretStore = ServerSecretStore.ServerSecretStore.of({
      ...baseSecretStore,
      create: (name, value) =>
        Effect.sync(() => void written.push(name)).pipe(
          Effect.andThen(baseSecretStore.create(name, value)),
        ),
    });
    const requestContext = Context.make(SecureRandom.SecureRandom, random).pipe(
      Context.add(ServerSecretStore.ServerSecretStore, recordingSecretStore),
    );
    const url = "http://127.0.0.1/oauth/token";
    const key = makeDpopKey();
    const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
    const tokenRequest = (subjectToken: string, proof: string) =>
      new Request(url, {
        method: "POST",
        headers: { host: "127.0.0.1", dpop: proof },
        body: new URLSearchParams({
          grant_type: AuthTokenExchangeGrantType,
          subject_token: subjectToken,
          subject_token_type: AuthEnvironmentBootstrapTokenType,
          requested_token_type: AuthAccessTokenType,
        }),
      });
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => HttpRouter.toWebHandler(layerRoutes, { disableLogger: true })),
      (environment) =>
        Effect.promise(async () => {
          const unknownToken = await environment.handler(
            tokenRequest("not-a-pairing-token", key.sign({ method: "POST", url, token: "", iat })),
            requestContext,
          );
          expect(unknownToken.status).toBe(401);
          expect(await unknownToken.json()).not.toHaveProperty("dpopFailureReason");

          const accepted = await environment.handler(
            tokenRequest(DEV_TOKEN, key.sign({ method: "POST", url, token: "", iat })),
            requestContext,
          );
          expect(accepted.status).toBe(200);
          expect(await accepted.json()).toMatchObject({ token_type: "DPoP" });

          const badProof = await environment.handler(
            tokenRequest(DEV_TOKEN, "not-a-proof"),
            requestContext,
          );
          expect(badProof.status).toBe(401);
          expect(badProof.headers.get("www-authenticate")).toBe("DPoP");
          expect(written).toEqual([]);
        }),
      (environment) => Effect.promise(() => environment.dispose()),
    );
  }).pipe(
    Effect.provide(
      ServerSecretStore.layer.pipe(
        Layer.provide(layerConfig),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect("reports expired and revoked sessions on 401 without revealing unverified tokens", () =>
  Effect.gen(function* () {
    const services = yield* Layer.build(
      HttpRouter.serve(layerRoutes, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.provideMerge(layerEnvironmentAuth),
        Layer.provide(ServerSecretStore.layer.pipe(Layer.provide(layerConfig))),
        Layer.provideMerge(NodeHttpServer.layerTest),
      ),
    );
    const serverAuth = Context.get(services, EnvironmentAuth.EnvironmentAuth);
    const client = Context.get(services, HttpClient.HttpClient);

    const expired = yield* serverAuth.issueSession();
    const revoked = yield* serverAuth.issueSession();
    yield* serverAuth.revokeSession(revoked.sessionId);

    const ticket = (authorization: string) =>
      client
        .execute(
          HttpClientRequest.post("/api/auth/websocket-ticket/rpc").pipe(
            HttpClientRequest.setHeader("authorization", authorization),
          ),
        )
        .pipe(
          Effect.flatMap((response) =>
            response.json.pipe(Effect.map((body) => ({ status: response.status, body }))),
          ),
        );

    const revokedReply = yield* ticket(`Bearer ${revoked.token}`);
    expect(revokedReply.status).toBe(401);
    expect(revokedReply.body).toMatchObject({
      code: "auth_invalid",
      reason: "invalid_credential",
      credentialFailureReason: "session_revoked",
    });

    yield* TestClock.adjust("31 days");
    const expiredReply = yield* ticket(`Bearer ${expired.token}`);
    expect(expiredReply.status).toBe(401);
    expect(expiredReply.body).toMatchObject({
      code: "auth_invalid",
      reason: "invalid_credential",
      credentialFailureReason: "session_expired",
    });

    const forgedReply = yield* ticket("Bearer forged.token");
    expect(forgedReply.status).toBe(401);
    expect(forgedReply.body).toMatchObject({
      code: "auth_invalid",
      reason: "invalid_credential",
    });
    expect(forgedReply.body).not.toHaveProperty("credentialFailureReason");
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("returns a proof-bound RPC ticket from /oauth/token only when requested with DPoP", () =>
  Effect.gen(function* () {
    const services = yield* Layer.build(
      HttpRouter.serve(layerRoutes, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.provideMerge(layerEnvironmentAuth),
        Layer.provide(ServerSecretStore.layer.pipe(Layer.provide(layerConfig))),
        Layer.provideMerge(NodeHttpServer.layerTest),
      ),
    );
    const serverAuth = Context.get(services, EnvironmentAuth.EnvironmentAuth);
    const client = Context.get(services, HttpClient.HttpClient);
    const server = Context.get(services, HttpServer.HttpServer);
    const baseUrl = HttpServer.formatAddress(server.address);
    const tokenUrl = `${baseUrl}/oauth/token`;
    const wsUrl = `${baseUrl}/ws`;
    const host = new URL(baseUrl).host;
    const key = makeDpopKey();
    const otherKey = makeDpopKey();

    const nowSec = Effect.map(DateTime.now, (now) => Math.floor(now.epochMilliseconds / 1_000));
    const postToken = (params: Record<string, string>, dpop?: string) => {
      const request = HttpClientRequest.post("/oauth/token").pipe(
        HttpClientRequest.bodyUrlParams(params),
        dpop === undefined ? (req) => req : HttpClientRequest.setHeader("dpop", dpop),
      );
      return client
        .execute(request)
        .pipe(
          Effect.flatMap((response) =>
            response.json.pipe(Effect.map((body) => ({ status: response.status, body }))),
          ),
        );
    };

    const upgradeWith = (ticket: string, use: "rpc" | "media", proof?: string) =>
      serverAuth.authenticateWebSocketUpgrade(
        {
          method: "GET",
          url: `/ws?wsTicket=${ticket}${proof ? `&dpop=${proof}` : ""}`,
          cookies: {},
          headers: { host },
        } as never,
        use,
      );

    // Bearer exchange requesting an RPC ticket is rejected and leaves the pairing link unspent.
    const pairingA = yield* serverAuth.createPairingLink();
    const bearerRejected = yield* postToken({
      grant_type: AuthTokenExchangeGrantType,
      subject_token: pairingA.credential,
      subject_token_type: AuthEnvironmentBootstrapTokenType,
      requested_token_type: AuthAccessTokenType,
      websocket_ticket_use: "rpc",
    });
    expect(bearerRejected.status).toBe(400);
    expect(bearerRejected.body).toMatchObject({
      code: "invalid_request",
      reason: "session_key_required",
    });

    // Invalid ticket use value is rejected with 400.
    const invalidUse = yield* postToken(
      {
        grant_type: AuthTokenExchangeGrantType,
        subject_token: pairingA.credential,
        subject_token_type: AuthEnvironmentBootstrapTokenType,
        requested_token_type: AuthAccessTokenType,
        websocket_ticket_use: "media",
      },
      key.sign({ method: "POST", url: tokenUrl, token: "", iat: yield* nowSec }),
    );
    expect(invalidUse.status).toBe(400);

    // DPoP bootstrap exchange with websocket_ticket_use=rpc returns a proof-bound RPC ticket.
    const bundledReply = yield* postToken(
      {
        grant_type: AuthTokenExchangeGrantType,
        subject_token: pairingA.credential,
        subject_token_type: AuthEnvironmentBootstrapTokenType,
        requested_token_type: AuthAccessTokenType,
        websocket_ticket_use: "rpc",
      },
      key.sign({ method: "POST", url: tokenUrl, token: "", iat: yield* nowSec }),
    );
    expect(bundledReply.status).toBe(200);
    const bundledBody = bundledReply.body as {
      access_token: string;
      token_type: string;
      websocket_ticket?: { ticket: string; expiresAt: string };
    };
    expect(bundledBody.token_type).toBe("DPoP");
    expect(bundledBody.websocket_ticket?.ticket).toBeTypeOf("string");
    expect(bundledBody.websocket_ticket?.expiresAt).toBeTypeOf("string");
    const bundledTicket = bundledBody.websocket_ticket!.ticket;

    // Bare, wrong-key, and media upgrades are rejected; matching DPoP key RPC upgrade succeeds.
    expect((yield* Effect.flip(upgradeWith(bundledTicket, "rpc")))._tag).toBe(
      "ServerAuthInvalidCredentialError",
    );
    expect(
      (yield* Effect.flip(
        upgradeWith(
          bundledTicket,
          "rpc",
          otherKey.sign({
            method: "GET",
            url: wsUrl,
            token: bundledTicket,
            iat: yield* nowSec,
          }),
        ),
      ))._tag,
    ).toBe("ServerAuthInvalidCredentialError");
    expect(
      (yield* Effect.flip(
        upgradeWith(
          bundledTicket,
          "media",
          key.sign({ method: "GET", url: wsUrl, token: bundledTicket, iat: yield* nowSec }),
        ),
      ))._tag,
    ).toBe("ServerAuthInvalidCredentialError");

    const upgradeProof = key.sign({
      method: "GET",
      url: wsUrl,
      token: bundledTicket,
      iat: yield* nowSec,
    });
    const verified = yield* upgradeWith(bundledTicket, "rpc", upgradeProof);
    expect(verified.proofKeyThumbprint).toBe(key.thumbprint);
    // Replaying the same upgrade proof is rejected.
    const replayed = yield* Effect.flip(upgradeWith(bundledTicket, "rpc", upgradeProof));
    expect(replayed._tag).toBe("ServerAuthInvalidCredentialError");

    // Renewal without websocket_ticket_use omits websocket_ticket; with it returns a fresh one.
    const renewedPlain = yield* postToken(
      {
        grant_type: AuthTokenExchangeGrantType,
        subject_token: bundledBody.access_token,
        subject_token_type: AuthAccessTokenType,
        requested_token_type: AuthAccessTokenType,
      },
      key.sign({ method: "POST", url: tokenUrl, token: "", iat: yield* nowSec }),
    );
    expect(renewedPlain.status).toBe(200);
    expect(renewedPlain.body).not.toHaveProperty("websocket_ticket");

    const renewedAccess = (renewedPlain.body as { access_token: string }).access_token;
    const renewedBundled = yield* postToken(
      {
        grant_type: AuthTokenExchangeGrantType,
        subject_token: renewedAccess,
        subject_token_type: AuthAccessTokenType,
        requested_token_type: AuthAccessTokenType,
        websocket_ticket_use: "rpc",
      },
      key.sign({ method: "POST", url: tokenUrl, token: "", iat: yield* nowSec }),
    );
    expect(renewedBundled.status).toBe(200);
    const renewedTicket = (renewedBundled.body as { websocket_ticket?: { ticket: string } })
      .websocket_ticket!.ticket;
    expect(
      (yield* upgradeWith(
        renewedTicket,
        "rpc",
        key.sign({ method: "GET", url: wsUrl, token: renewedTicket, iat: yield* nowSec }),
      )).sessionId,
    ).toBe(verified.sessionId);

    // Bundled tickets stop working on session revocation and expire on the 5-minute ticket TTL.
    const pairingB = yield* serverAuth.createPairingLink();
    const revocableReply = yield* postToken(
      {
        grant_type: AuthTokenExchangeGrantType,
        subject_token: pairingB.credential,
        subject_token_type: AuthEnvironmentBootstrapTokenType,
        requested_token_type: AuthAccessTokenType,
        websocket_ticket_use: "rpc",
      },
      key.sign({ method: "POST", url: tokenUrl, token: "", iat: yield* nowSec }),
    );
    expect(revocableReply.status).toBe(200);
    const revocableTicket = (revocableReply.body as { websocket_ticket?: { ticket: string } })
      .websocket_ticket!.ticket;
    const revocableSession = yield* upgradeWith(
      revocableTicket,
      "rpc",
      key.sign({ method: "GET", url: wsUrl, token: revocableTicket, iat: yield* nowSec }),
    );
    yield* serverAuth.revokeSession(revocableSession.sessionId);
    const revokedError = yield* Effect.flip(
      upgradeWith(
        revocableTicket,
        "rpc",
        key.sign({ method: "GET", url: wsUrl, token: revocableTicket, iat: yield* nowSec }),
      ),
    );
    expect(revokedError).toMatchObject({
      _tag: "ServerAuthInvalidCredentialError",
      credentialFailureReason: "session_revoked",
    });

    yield* TestClock.adjust("6 minutes");
    expect(
      (yield* Effect.flip(
        upgradeWith(
          renewedTicket,
          "rpc",
          key.sign({ method: "GET", url: wsUrl, token: renewedTicket, iat: yield* nowSec }),
        ),
      ))._tag,
    ).toBe("ServerAuthInvalidCredentialError");

    // Bootstrap exchange without websocket_ticket_use omits websocket_ticket (old/HTTP callers).
    const pairingC = yield* serverAuth.createPairingLink();
    const plainBootstrap = yield* postToken(
      {
        grant_type: AuthTokenExchangeGrantType,
        subject_token: pairingC.credential,
        subject_token_type: AuthEnvironmentBootstrapTokenType,
        requested_token_type: AuthAccessTokenType,
      },
      key.sign({ method: "POST", url: tokenUrl, token: "", iat: yield* nowSec }),
    );
    expect(plainBootstrap.status).toBe(200);
    expect(plainBootstrap.body).not.toHaveProperty("websocket_ticket");
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
