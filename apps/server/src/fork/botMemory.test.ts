// @effect-diagnostics nodeBuiltinImport:off - the test reads the database file's own bytes.
// The owner's memory (fork/workflows/BOTS.md, "Memory"): what bots saw, kept in the workflow store under `memory/`, with
// no secret ever stored, a delete that leaves nothing behind in the database file, and no agent able to write it.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as WorkflowHandlers from "../mcp/toolkits/workflow/handlers.ts";
import { WorkflowToolkit } from "../mcp/toolkits/workflow/tools.ts";
import * as Workflows from "../workflows/Workflows.ts";
import * as BotMemory from "./botMemory.ts";

const TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";

/** A database file of its own, with the store's table, as WAL as the server's. */
const database = Effect.acquireRelease(
  Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "bot-memory-"))),
  (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
).pipe(
  Effect.map((dir) => {
    const file = NodePath.join(dir, "state.sqlite");
    // As the server opens it (persistence/Sqlite.ts): a writer and a pool of readers, each its own connection.
    return {
      file,
      layer: NodeSqliteClient.layer({ filename: file, readerWorker: true, writerWorker: true }),
    };
  }),
);

const withStore = <A, E>(use: (file: string) => Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.gen(function* () {
    const { file, layer } = yield* database;
    return yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* sql`CREATE TABLE workflow_store (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL)`;
      return yield* use(file);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped);

const item = (text: string, more: Partial<BotMemory.NewItem> = {}): BotMemory.NewItem => ({
  kind: "seen",
  bot: "docs",
  project: "/repos/app",
  run: "run-1",
  sources: ["gmail"],
  text,
  ...more,
});

it.effect(
  "a secret is redacted in place and the item marked; one that's mostly secret isn't kept",
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const written = yield* BotMemory.record([
          item(`The deploy key arrived by mail: ${TOKEN}, from ops.`),
          item(TOKEN),
          item("Lunch with Ana moved to Thursday at noon."),
        ]);
        assert.deepStrictEqual(
          { redacted: written.redacted, dropped: written.dropped },
          { redacted: 1, dropped: 1 },
        );
        const { items, total } = yield* BotMemory.list({});
        assert.strictEqual(total, 2);
        const redacted = items.find((one) => one.redacted)!;
        assert.include(redacted.text, "[redacted]");
        assert.notInclude(redacted.text, TOKEN);
        // Nothing of the secret is in what the store holds.
        const sql = yield* SqlClient.SqlClient;
        const raw = yield* sql<{
          readonly value_json: string;
        }>`SELECT value_json FROM workflow_store`;
        assert.notInclude(raw.map((row) => row.value_json).join("\n"), TOKEN);
      }),
    ),
);

it.effect("with recording off nothing is written; it's on until it's turned off", () =>
  withStore(() =>
    Effect.gen(function* () {
      assert.isTrue(yield* BotMemory.recording);
      yield* BotMemory.setRecording(false);
      const written = yield* BotMemory.record([item("Something seen.")]);
      assert.isTrue(written.skipped);
      assert.strictEqual((yield* BotMemory.list({})).total, 0);
      yield* BotMemory.setRecording(true);
      yield* BotMemory.record([item("Something seen.")]);
      assert.strictEqual((yield* BotMemory.list({})).total, 1);
    }),
  ),
);

it.effect("past the cap the oldest go; the list is newest first, filtered, and says the cap", () =>
  withStore(() =>
    Effect.gen(function* () {
      for (const [n, bot] of [
        [1, "docs"],
        [2, "docs"],
        [3, "ops"],
      ] as const) {
        yield* BotMemory.record([item(`Note ${n}`, { bot, run: `run-${n}` })], { cap: 2 });
      }
      const all = yield* BotMemory.list({});
      assert.deepStrictEqual(
        all.items.map((one) => one.text),
        ["Note 3", "Note 2"],
      );
      assert.deepInclude(all, { total: 2, cap: BotMemory.CAP });
      assert.deepStrictEqual(
        (yield* BotMemory.list({ bot: "ops" })).items.map((one) => one.text),
        ["Note 3"],
      );
      assert.deepStrictEqual(
        (yield* BotMemory.list({ text: "note 2" })).items.map((one) => one.text),
        ["Note 2"],
      );
    }),
  ),
);

it.effect(
  "an edit is scanned: one that would store a secret is refused, an ordinary one kept",
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const [key] = (yield* BotMemory.record([item("Standup is at 9.")])).keys;
        const refused = yield* Effect.flip(BotMemory.update(key!, `Standup is at 9. ${TOKEN}`));
        assert.include(refused.message, "secret");
        const { item: edited } = yield* BotMemory.update(key!, "Standup is at 9:30.");
        assert.strictEqual(edited.text, "Standup is at 9:30.");
        assert.isFalse(edited.redacted);
      }),
    ),
);

it.effect(
  "a deleted item leaves nothing in the database file, and delete-all clears every bot's memory",
  () =>
    withStore((file) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const marker = "Quarterly numbers: revenue up 41 percent, keep quiet";
        const [key] = (yield* BotMemory.record([item(marker)])).keys;
        yield* BotMemory.record([item("Kept for now.")]);
        yield* sql`INSERT INTO workflow_store VALUES ('bots/docs/memory', ${JSON.stringify({ lines: ["a bot's own note"] })}, 'now')`;
        yield* sql`INSERT INTO workflow_store VALUES ('bots/docs', ${JSON.stringify({ project: "/repos/app" })}, 'now')`;
        assert.deepStrictEqual(yield* BotMemory.remove(key!), { removed: true, walCleared: true });
        const bytes = () =>
          [file, `${file}-wal`]
            .filter((path) => NodeFS.existsSync(path))
            .map((path) => NodeFS.readFileSync(path).toString("latin1"))
            .join("");
        assert.notInclude(bytes(), marker);
        // An owner editing something out of an item: the old text goes from the file too.
        const said = "acquisition talks with Northwind";
        const [edited] = (yield* BotMemory.record([item(`Board meeting moved: ${said}.`)])).keys;
        yield* BotMemory.update(edited!, "Board meeting moved.");
        assert.notInclude(bytes(), said);
        const cleared = yield* BotMemory.removeAll();
        assert.deepStrictEqual(cleared, { items: 2, botMemories: 1, walCleared: true });
        assert.strictEqual((yield* BotMemory.list({})).total, 0);
        assert.notInclude(bytes(), "a bot's own note");
        // The bot itself stays.
        const kept = yield* sql<{
          readonly key: string;
        }>`SELECT key FROM workflow_store ORDER BY key`;
        assert.deepStrictEqual(
          kept.map((row) => row.key),
          ["bots/docs"],
        );
      }),
    ),
);

it.effect(
  "a delete says when a reader still held the log, so its old pages weren't cleared yet",
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const [held, after] = (yield* BotMemory.record([item("First."), item("Second.")])).keys;
        // A reader in the middle of a read, on a snapshot from before the delete.
        const reading = yield* Deferred.make<void>();
        const done = yield* Deferred.make<void>();
        const reader = yield* NodeSqliteClient.readOnly(
          sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`SELECT COUNT(*) FROM workflow_store`;
              yield* Deferred.succeed(reading, undefined);
              yield* Deferred.await(done);
            }),
          ),
        ).pipe(Effect.forkChild);
        yield* Deferred.await(reading);
        assert.deepStrictEqual(yield* BotMemory.remove(held!), {
          removed: true,
          walCleared: false,
        });
        yield* Deferred.succeed(done, undefined);
        yield* Fiber.join(reader);
        // Once it's done, the next one clears it.
        assert.deepStrictEqual(yield* BotMemory.remove(after!), {
          removed: true,
          walCleared: true,
        });
      }),
    ),
);

const call = (input: Record<string, unknown>, writes: Array<string>) =>
  Effect.gen(function* () {
    const toolkit = yield* WorkflowToolkit;
    return yield* toolkit.handle("t3_workflow", input as never).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((parts) => parts.at(-1)?.result),
    );
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(WorkflowHandlers.layer).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            NodeCrypto.layer,
            McpToolAccessTestkit.liveThreadsLayer,
            Layer.succeed(McpInvocationContext.McpInvocationContext, {
              environmentId: EnvironmentId.make("environment:workflow"),
              requestNamespace: "client:workflow",
              thread: undefined,
              client: { sessionId: "session-1", label: "t3 CLI", access: "full-access" },
              capabilities: new Set(["orchestration" as const]),
              issuedAt: 0,
            }),
            Layer.mock(Workflows.Workflows)({
              storeSet: (key: string) => Effect.sync(() => void writes.push(`set:${key}`)),
              storeDelete: (key: string) => Effect.sync(() => void writes.push(`del:${key}`)),
              stored: () => Effect.succeed([]),
            }),
          ),
        ),
      ),
    ),
  );

it.effect("no agent writes or erases the owner's memory through t3_workflow", () =>
  Effect.gen(function* () {
    const writes: Array<string> = [];
    for (const key of ["memory/items/2026-12-13T05:00:00.000Z-run-1-0", "memory/recording"]) {
      const set = yield* call({ action: "store_set", key, value: { text: "forged" } }, writes);
      assert.include(set as object, { code: "invalid_request" });
      const deleted = yield* call({ action: "store_delete", key }, writes);
      assert.include(deleted as object, { code: "invalid_request" });
    }
    assert.deepStrictEqual(writes, []);
  }).pipe(Effect.provide(NodeServices.layer)),
);
