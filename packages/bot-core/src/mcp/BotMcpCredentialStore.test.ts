// @effect-diagnostics nodeBuiltinImport:off -- tests create isolated temporary state directories with deterministic filesystem fixtures.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { BotMcpCredentialStore, layer as credentialStoreLayer } from "./BotMcpCredentialStore.ts";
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
