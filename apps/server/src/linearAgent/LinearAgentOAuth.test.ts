import { assert, describe, it } from "@effect/vitest";
import type { LinearAgentInstall } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as LinearAgentOAuth from "./LinearAgentOAuth.ts";
import * as LinearAgentStore from "./LinearAgentStore.ts";
import { fakeApi, fakeHttp, memorySecrets, memoryStore, fakePublicAccess } from "./testKit.ts";

const ORG = "org-1";
const NOW = "2026-10-01T10:00:00.000Z";
const install: LinearAgentInstall = {
  organizationId: ORG,
  organizationName: "Acme",
  urlKey: "acme",
  appUserId: "app-user",
  appUserName: "J4",
  scopes: [],
  status: "connected",
  installedAt: NOW,
  updatedAt: NOW,
} as LinearAgentInstall;

const tokenResponse = (suffix: string) =>
  Response.json({
    access_token: `access-${suffix}`,
    refresh_token: `refresh-${suffix}`,
    expires_in: 3600,
  });

const harness = (answer: Parameters<typeof fakeHttp>[0], publicAccess = fakePublicAccess()) => {
  const http = fakeHttp(answer);
  const layer = LinearAgentOAuth.layer.pipe(
    Layer.provideMerge(memoryStore),
    Layer.provideMerge(memorySecrets),
    Layer.provide(http.layer),
    Layer.provide(fakeApi()),
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-linear-agent-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provide(publicAccess.layer),
  );
  return { layer, seen: http.seen };
};

/** A connected workspace whose access token has expired, and an app's credentials. */
const connect = Effect.gen(function* () {
  const oauth = yield* LinearAgentOAuth.LinearAgentOAuth;
  const store = yield* LinearAgentStore.LinearAgentStore;
  yield* store.setConfig("client_id", "client-1");
  yield* oauth.writeSecret(LinearAgentOAuth.CLIENT_SECRET, "client-secret");
  yield* store.upsertInstall(install);
  yield* oauth.writeSecret(
    `linear-agent-tokens-${ORG}`,
    `{"accessToken":"access-0","refreshToken":"refresh-0","expiresAt":-1}`,
  );
  return { oauth, store };
});

const storedTokens = (secrets: ServerSecretStore.ServerSecretStore["Service"]) =>
  secrets
    .get(`linear-agent-tokens-${ORG}`)
    .pipe(Effect.map((raw) => Option.map(raw, (bytes) => new TextDecoder().decode(bytes))));

describe("LinearAgentOAuth refresh", () => {
  it.effect("refreshes once for concurrent callers and persists before use", () => {
    const { layer, seen } = harness(() => tokenResponse("1"));
    return Effect.gen(function* () {
      const { oauth } = yield* connect;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const used = yield* Effect.all(
        Array.from({ length: 5 }, () =>
          oauth.withAccessToken(ORG, (token) =>
            storedTokens(secrets).pipe(
              Effect.map((stored) => ({
                token,
                persisted: Option.getOrThrow(stored).includes("refresh-1"),
              })),
            ),
          ),
        ),
        { concurrency: "unbounded" },
      );
      assert.deepStrictEqual(
        used.map((entry) => entry.token),
        Array.from({ length: 5 }, () => "access-1"),
      );
      assert.isTrue(used.every((entry) => entry.persisted));
      assert.strictEqual(seen.filter((request) => request.path === "/oauth/token").length, 1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("retries a lost response with the same refresh token", () => {
    const { layer, seen } = harness((_request, index) =>
      index === 0 ? new Response(null, { status: 503 }) : tokenResponse("1"),
    );
    return Effect.gen(function* () {
      const { oauth } = yield* connect;
      const fiber = yield* Effect.forkChild(
        oauth.withAccessToken(ORG, (token) => Effect.succeed(token)),
      );
      yield* TestClock.adjust("2 seconds");
      assert.strictEqual(yield* Fiber.join(fiber), "access-1");
      assert.deepStrictEqual(
        seen.map((request) => request.form.get("refresh_token")),
        ["refresh-0", "refresh-0"],
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("marks the workspace needs-reconnect on invalid_grant", () => {
    const { layer } = harness(() => Response.json({ error: "invalid_grant" }, { status: 400 }));
    return Effect.gen(function* () {
      const { oauth, store } = yield* connect;
      const failure = yield* oauth
        .withAccessToken(ORG, (token) => Effect.succeed(token))
        .pipe(Effect.flip);
      assert.strictEqual(failure._tag, "LinearAgentError");
      assert.strictEqual((yield* store.getInstall(ORG))?.status, "needs-reconnect");
    }).pipe(Effect.provide(layer));
  });

  it.effect("revoke tells Linear and deletes the tokens", () => {
    const { layer, seen } = harness(() => new Response(null, { status: 200 }));
    return Effect.gen(function* () {
      const { oauth } = yield* connect;
      assert.isTrue(yield* oauth.revoke(ORG));
      assert.deepStrictEqual(
        seen.map((request) => request.form.get("token")),
        ["refresh-0", "access-0"],
      );
      assert.isFalse(yield* oauth.hasTokens(ORG));
    }).pipe(Effect.provide(layer));
  });

  it.effect("lists the loopback callback once when the public address is the loopback one", () => {
    const config = ServerConfig.layerTest(process.cwd(), { prefix: "t3-linear-agent-" }).pipe(
      Layer.provide(NodeServices.layer),
    );
    return Effect.gen(function* () {
      const { port } = yield* ServerConfig.ServerConfig;
      const callback = `http://localhost:${port}/api/linear-agent/oauth/callback`;
      const publicAccess = fakePublicAccess(`http://localhost:${port}`);
      const urls = yield* Effect.gen(function* () {
        const oauth = yield* LinearAgentOAuth.LinearAgentOAuth;
        return yield* oauth.callbackUrls;
      }).pipe(Effect.provide(harness(() => new Response(null), publicAccess).layer));
      assert.deepStrictEqual(urls, [callback]);
    }).pipe(Effect.provide(config));
  });
});
