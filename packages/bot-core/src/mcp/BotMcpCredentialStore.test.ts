// @effect-diagnostics nodeBuiltinImport:off -- tests create isolated temporary state directories with deterministic filesystem fixtures.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  BotMcpCredentialStore,
  credentialAuthKind,
  layer as credentialStoreLayer,
  sanitizeBearerToken,
  sanitizeStaticHeaders,
} from "./BotMcpCredentialStore.ts";
import { ensureBotMcpSchema } from "./schema.ts";

const tempStateDir = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-bot-mcp-test-"));
const testLayer = NodeSqliteClient.layer({ filename: ":memory:" });
const credentialLayer = credentialStoreLayer({ stateDir: tempStateDir() }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

it.layer(Layer.mergeAll(testLayer, credentialLayer))("BotMcpCredentialStore", (it) => {
  it.effect("writes credentials atomically with owner-only permissions", () =>
    Effect.gen(function* () {
      const store = yield* BotMcpCredentialStore;
      yield* store.set("connection-1", {
        accessToken: "access",
        refreshToken: "refresh",
        expiresAtMs: 123,
        tokenEndpoint: "https://issuer.example.com/token",
        clientId: "client",
        clientSecret: "secret",
        resource: "https://service.example.com/mcp",
      });
      const stored = yield* store.get("connection-1");
      assert.strictEqual(stored?.accessToken, "access");
      assert.strictEqual(NodeFS.statSync(store.filePath).mode & 0o777, 0o600);
      const fileSystem = yield* FileSystem.FileSystem;
      const raw = yield* fileSystem.readFileString(store.filePath);
      assert.isTrue(raw.includes("access"));
      yield* store.delete("connection-1");
      assert.strictEqual(yield* store.get("connection-1"), null);
    }),
  );

  it.effect("stores static credentials with owner-only permissions", () =>
    Effect.gen(function* () {
      const store = yield* BotMcpCredentialStore;
      yield* store.setStatic("connection-static", {
        bearerToken: "static-token",
        headers: { "x-api-key": "header-value" },
      });
      const stored = yield* store.get("connection-static");
      assert.strictEqual(stored?.accessToken, "static-token");
      assert.strictEqual(stored?.authKind, "static");
      assert.isNull(stored?.refreshToken);
      assert.isNull(stored?.expiresAtMs);
      assert.deepStrictEqual(stored?.staticHeaders, { "x-api-key": "header-value" });
      assert.strictEqual(stored === null ? null : credentialAuthKind(stored), "static");
      assert.strictEqual(NodeFS.statSync(store.filePath).mode & 0o777, 0o600);
      const fileSystem = yield* FileSystem.FileSystem;
      const raw = yield* fileSystem.readFileString(store.filePath);
      assert.isTrue(raw.includes("static-token"));
      assert.isTrue(raw.includes("header-value"));
    }),
  );

  it.effect("treats a legacy entry without authKind as oauth", () =>
    Effect.gen(function* () {
      const store = yield* BotMcpCredentialStore;
      yield* store.set("connection-legacy", {
        accessToken: "legacy-access",
        refreshToken: "legacy-refresh",
        expiresAtMs: null,
        tokenEndpoint: "https://issuer.example.com/token",
        clientId: "client",
        clientSecret: null,
        resource: null,
      });
      const stored = yield* store.get("connection-legacy");
      assert.strictEqual(stored === null ? null : credentialAuthKind(stored), "oauth");
      assert.isUndefined(stored?.authKind);
    }),
  );

  it.effect("single-flights concurrent users of one connection lock", () =>
    Effect.gen(function* () {
      const store = yield* BotMcpCredentialStore;
      let active = 0;
      let maxActive = 0;
      let calls = 0;
      const work = Effect.suspend(() => {
        calls += 1;
        active += 1;
        maxActive = Math.max(maxActive, active);
        return Effect.yieldNow.pipe(
          Effect.andThen(
            Effect.sync(() => {
              active -= 1;
              return calls;
            }),
          ),
        );
      });
      yield* Effect.all(
        [store.withConnectionLock("same", work), store.withConnectionLock("same", work)],
        { concurrency: 2 },
      );
      assert.strictEqual(maxActive, 1);
    }),
  );
});

it.layer(testLayer)("ensureBotMcpSchema", (it) => {
  it.effect("creates the bot MCP tables idempotently", () =>
    Effect.gen(function* () {
      yield* ensureBotMcpSchema();
      yield* ensureBotMcpSchema();
    }),
  );
});

describe("static auth sanitizers", () => {
  it("lowercases header names and keeps ordinary values", () => {
    const sanitized = sanitizeStaticHeaders({ "X-Api-Key": "value", Authorization: "Bearer t" });
    assert.isTrue(Result.isSuccess(sanitized));
    if (Result.isSuccess(sanitized)) {
      assert.deepStrictEqual(sanitized.success, {
        "x-api-key": "value",
        authorization: "Bearer t",
      });
    }
  });

  it("rejects reserved, malformed, and line-breaking headers", () => {
    for (const headers of [
      { host: "evil.example.com" },
      { "content-length": "10" },
      { "content-type": "text/plain" },
      { accept: "*/*" },
      { "mcp-protocol-version": "2025-06-18" },
      { "mcp-session-id": "forged" },
      { "transfer-encoding": "chunked" },
      { connection: "keep-alive" },
      { "x-trace": "value\r\nX-Injected: 1" },
      { "x-trace": "value\nX-Injected: 1" },
      { "bad name": "value" },
      { " x-api-key": "value" },
      { "": "value" },
    ]) {
      assert.isTrue(Result.isFailure(sanitizeStaticHeaders(headers)), JSON.stringify(headers));
    }
  });

  it("rejects empty and line-breaking bearer tokens", () => {
    assert.isTrue(Result.isFailure(sanitizeBearerToken("   ")));
    assert.isTrue(Result.isFailure(sanitizeBearerToken("token\r\nX-Injected: 1")));
    const token = sanitizeBearerToken("  token-value  ");
    assert.isTrue(Result.isSuccess(token));
    if (Result.isSuccess(token)) assert.strictEqual(token.success, "token-value");
  });
});
