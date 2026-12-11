import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthTokenExchangeGrantType,
  AuthEnvironmentBootstrapTokenType,
  AuthAccessTokenType,
  AuthAccessTokenResult,
  EnvironmentHttpApi,
  TAILSCALE_PAIRING_PREFIX,
} from "@t3tools/contracts";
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
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpRouter from "effect/http/HttpRouter";

import * as DirectEndpoints from "../environment/DirectEndpoints.ts";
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
);
const makeRoutes = (config: typeof layerConfig) =>
  HttpApiBuilder.layer(AuthTestApi).pipe(
    Layer.provide(AuthHttp.layer),
    Layer.provide(AuthHttp.layerAuthenticatedAuth),
    Layer.provide(
      Layer.mock(DirectEndpoints.DirectEndpoints)({
        canPairOverServe: () => Effect.succeed(false),
      }),
    ),
    Layer.provideMerge(layerEnvironmentAuth),
    Layer.provide(config),
    Layer.provideMerge(
      HttpPlatform.layer.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        Layer.provideMerge(Etag.layerWeak),
      ),
    ),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const layerRoutes = makeRoutes(layerConfig);

const decodeAccess = Schema.decodeUnknownEffect(AuthAccessTokenResult);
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
    const unusedSecretStore = ServerSecretStore.ServerSecretStore.of({
      get: () => Effect.succeedNone,
      set: () => Effect.void,
      create: () => Effect.void,
      getOrCreateRandom: () => Effect.die("Not used by these routes."),
      remove: () => Effect.void,
    });
    const requestContext = Context.make(SecureRandom.SecureRandom, random).pipe(
      Context.add(ServerSecretStore.ServerSecretStore, unusedSecretStore),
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

          const staleRoute = await environmentA.handler(
            postJson(
              "/api/auth/pairing-token",
              { tailscaleUrl: "https://old.example.ts.net/", scopes: ["orchestration:read"] },
              { cookie: devCookieHeader },
            ),
            requestContext,
          );
          expect(staleRoute.status).toBe(403);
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
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

// The web handler runs on its own runtime, so proofs need wall-clock time.
it.live("checks token-endpoint DPoP proofs without writing replay state", () =>
  Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom;
    const written: Array<string> = [];
    const recordingSecretStore = ServerSecretStore.ServerSecretStore.of({
      get: () => Effect.succeedNone,
      set: () => Effect.void,
      create: (name) => Effect.sync(() => void written.push(name)),
      getOrCreateRandom: () => Effect.die("Not used by these routes."),
      remove: () => Effect.void,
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
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("reports expired and revoked sessions on 401 without revealing unverified tokens", () =>
  Effect.gen(function* () {
    const services = yield* Layer.build(
      HttpRouter.serve(layerRoutes, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.provideMerge(layerEnvironmentAuth),
        Layer.provide(layerConfig),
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

it.live("a Tailscale approval is local, key-bound, revocable and good for one exchange", () =>
  Effect.gen(function* () {
    const seed = "test-desktop-bootstrap";
    const config = Layer.effect(
      ServerConfig.ServerConfig,
      ServerConfig.ServerConfig.pipe(
        Effect.map((base) => ({ ...base, mode: "desktop" as const, desktopBootstrapToken: seed })),
      ),
    ).pipe(Layer.provide(layerConfig));
    const context = Context.make(SecureRandom.SecureRandom, yield* SecureRandom.SecureRandom).pipe(
      Context.add(
        ServerSecretStore.ServerSecretStore,
        ServerSecretStore.ServerSecretStore.of({
          get: () => Effect.succeedNone,
          set: () => Effect.void,
          create: () => Effect.die("Unexpected proof write"),
          getOrCreateRandom: () => Effect.die("Unexpected key generation"),
          remove: () => Effect.void,
        }),
      ),
    );
    const api = yield* Effect.acquireRelease(
      Effect.sync(() => HttpRouter.toWebHandler(makeRoutes(config), { disableLogger: true })),
      (api) => Effect.promise(() => api.dispose()),
    );
    const local = makeDpopKey();
    const peer = makeDpopKey();
    const other = makeDpopKey();
    const host = "laptop.home.ts.net";
    const origin = "https://" + host;
    const headers = { host, "x-forwarded-proto": "https" };
    const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1000);
    const pairId = other.thumbprint;
    const attempt = "3c41999c-db72-425b-9d45-e13fecf138d2";
    const peerAttempt = "b1e58f43-ed4a-4a0c-99a8-366c6971f55f";
    const request = (request: Request) => api.handler(request, context);
    const exchange = (token: string, key?: typeof peer) =>
      request(
        new Request("http://127.0.0.1/oauth/token", {
          method: "POST",
          headers: {
            ...headers,
            ...(key
              ? { dpop: key.sign({ method: "POST", url: origin + "/oauth/token", token: "", iat }) }
              : {}),
          },
          body: new URLSearchParams({
            grant_type: AuthTokenExchangeGrantType,
            subject_token: token,
            subject_token_type: AuthEnvironmentBootstrapTokenType,
            requested_token_type: AuthAccessTokenType,
          }),
        }),
      );
    const token = yield* decodeAccess(
      yield* Effect.promise(async () => (await exchange(seed)).json()),
    );
    yield* Effect.promise(async () => {
      const path = "/api/auth/tailscale/pairing";
      const control = (payload: object) =>
        request(
          postJson(
            path,
            { pairId, attempt, ...payload },
            { authorization: "Bearer " + token.access_token },
          ),
        );
      const start = { action: "start", thumbprint: local.thumbprint, tailscaleUrl: origin + "/" };
      const approve = {
        action: "approve",
        peer: { thumbprint: peer.thumbprint, attempt: peerAttempt },
        label: "studio",
      };
      const checkPath = "/.well-known/t3/environment";
      const check = (key: typeof peer) =>
        request(
          postJson(
            checkPath,
            { pairId, attempt: peerAttempt },
            {
              ...headers,
              dpop: key.sign({ method: "POST", url: origin + checkPath, token: pairId, iat }),
            },
          ),
        ).then((response) => response.json());
      const ref = TAILSCALE_PAIRING_PREFIX + attempt;
      expect((await request(postJson(path, { pairId, attempt, ...start }))).status).toBe(401);
      expect(await (await control(start)).json()).toBe(true);
      expect(await check(peer)).toEqual({ attempt, thumbprint: local.thumbprint, approved: false });
      expect((await exchange(ref, peer)).status).toBe(401);
      expect(await (await control(approve)).json()).toBe(true);
      expect(await check(other)).toBeNull();
      expect(await check(peer)).toEqual({ attempt, thumbprint: local.thumbprint, approved: true });
      expect((await exchange(ref)).status).toBe(401);
      expect((await exchange(ref, other)).status).toBe(401);
      expect((await exchange(ref, peer)).status).toBe(200);
      expect((await exchange(ref, peer)).status).toBe(401);
      expect(await (await control({ ...start, attempt: peerAttempt })).json()).toBe(true);
      expect(
        await (
          await control({
            ...approve,
            attempt: peerAttempt,
            peer: { thumbprint: peer.thumbprint, attempt },
          })
        ).json(),
      ).toBe(true);
      await control({ action: "cancel", attempt: peerAttempt });
      expect((await exchange(TAILSCALE_PAIRING_PREFIX + peerAttempt, peer)).status).toBe(401);

      // A scanned invitation is only a challenge. Even another phone with the QR
      // cannot swap its own key in for the one the desktop is comparing.
      const phone = { action: "phone", tailscaleUrl: origin + "/" };
      const approvePhone = { action: "approve-phone", peer: approve.peer };
      const claim = (key: typeof peer) =>
        request(
          postJson(
            checkPath,
            { pairId, attempt: peerAttempt, phone: true },
            {
              ...headers,
              dpop: key.sign({
                method: "POST",
                url: origin + checkPath,
                token: pairId + "." + peerAttempt,
                iat,
              }),
            },
          ),
        ).then((response) => response.json());
      expect(await (await control(phone)).json()).toBe(true);
      expect(await (await control(approvePhone)).json()).toBe(false);
      expect(await claim(peer)).toEqual({ ...approve.peer, approved: false });
      expect(await claim(other)).toBeNull();
      expect(await (await control({ action: "phone-status" })).json()).toEqual(approve.peer);
      expect(
        await (
          await control({
            ...approvePhone,
            peer: { ...approve.peer, thumbprint: other.thumbprint },
          })
        ).json(),
      ).toBe(false);
      expect(await (await control(approve)).json()).toBe(false);
      expect((await exchange(ref, peer)).status).toBe(401);
      expect(await (await control(approvePhone)).json()).toBe(true);
      expect(await claim(peer)).toEqual({ thumbprint: peer.thumbprint, attempt, approved: true });
      expect((await exchange(ref, other)).status).toBe(401);
      expect((await exchange(ref, peer)).status).toBe(200);
      expect((await exchange(ref, peer)).status).toBe(401);
    });
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
