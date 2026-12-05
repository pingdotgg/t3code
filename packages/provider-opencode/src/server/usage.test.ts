import type * as NodeWorkerThreads from "node:worker_threads";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

import {
  openCodeForkContinuationSessionId,
  openCodeForkMessages,
  openCodeForkSchema,
  openCodeForkSessions,
  openCodeForkSourceAssistantId,
  openCodeForkSourceSessionId,
} from "./usage.fixture.ts";
import {
  awaitOpenCodeUsageCachePersisted,
  openCodeUsageReader,
  readOpenCodeUsage,
} from "./usage.ts";

const readerWorkers = vi.hoisted(() => ({ started: 0, enabled: false }));

// Statement spies only see the main thread, so reader workers fail to start unless a test enables them.
vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeWorkerThreads>();
  class ReaderWorker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      super(
        ...((readerWorkers.enabled
          ? args
          : [
              "throw new Error('reader workers disabled');",
              { eval: true },
            ]) as ConstructorParameters<typeof actual.Worker>),
      );
      readerWorkers.started++;
    }
  }
  return { ...actual, Worker: ReaderWorker };
});

const openDatabase = (filename: string) =>
  Layer.build(NodeSqliteClient.layer({ filename })).pipe(
    Effect.map(Context.get(SqlClient.SqlClient)),
  );

const recordedForkDatabase = Effect.fn(function* (
  sessions: ReadonlyArray<{
    readonly id: string;
    readonly project_id: string;
    readonly fork_session_id: string | null;
    readonly fork_boundary: string | null;
    readonly slug: string;
    readonly directory: string;
    readonly version: string;
    readonly time_created: number;
    readonly time_updated: number;
  }>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-fork-test-" });
  const db = yield* openDatabase(path.join(dir, "opencode.db"));
  for (const statement of openCodeForkSchema) yield* db.unsafe(statement);
  for (const session of sessions) {
    yield* db.unsafe(
      "INSERT INTO session_v2 (id, project_id, fork_session_id, fork_boundary, slug, directory, version, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        session.id,
        session.project_id,
        session.fork_session_id,
        session.fork_boundary,
        session.slug,
        session.directory,
        session.version,
        session.time_created,
        session.time_updated,
      ],
    );
  }
  for (const message of openCodeForkMessages) {
    yield* db.unsafe(
      "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [
        message.id,
        message.session_id,
        message.type,
        message.seq,
        message.time_created,
        message.time_updated,
        message.data,
      ],
    );
  }
  return { dir, db };
});

describe("readOpenCodeUsage", () => {
  it.effect("bounds raw history allocations while counting every eligible message once", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-large-test-" });
      const db = yield* openDatabase(path.join(dir, "opencode.db"));
      yield* db.unsafe("PRAGMA journal_mode = WAL");
      yield* db.unsafe(
        "CREATE TABLE message (id TEXT, session_id TEXT, data TEXT, time_created INTEGER)",
      );
      const sinceMs = 1780000000000;
      const message = {
        role: "assistant",
        modelID: "claude-sonnet-4-5",
        time: { created: sinceMs },
        tokens: { input: 100, output: 20 },
        body: "x".repeat(256 * 1024),
      };
      const data = JSON.stringify(message);
      const insert = (rowId: number, id: string, payload: string, created = sinceMs) =>
        db.unsafe(
          "INSERT INTO message (rowid, id, session_id, data, time_created) VALUES (?, ?, ?, ?, ?)",
          [rowId, id, "session-1", payload, created],
        );
      for (let index = 0; index < 130; index++) {
        yield* insert(index * 2 - 10, `msg-${index}`, data);
      }
      yield* insert(300, "old", data, sinceMs - 1);
      yield* insert(301, "user", JSON.stringify({ ...message, role: "user" }));
      for (let index = 0; index < 32; index++) {
        yield* insert(
          400 + index,
          `user-${index}`,
          JSON.stringify({
            role: "user",
            summary: { diffs: [{ patch: "x".repeat(1024 * 1024) }] },
          }),
        );
      }
      yield* insert(302, "invalid", "{invalid");
      yield* insert(303, "msg-0", data);

      const writer = yield* Effect.acquireRelease(
        Effect.sync(() => new NodeSqlite.DatabaseSync(path.join(dir, "opencode.db"))),
        (database) => Effect.sync(() => database.close()),
      );
      let changed = false;
      let largestRawResult = 0;
      const originalAll = NodeSqlite.StatementSync.prototype.all;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.spyOn(NodeSqlite.StatementSync.prototype, "all").mockImplementation(function (
            this: NodeSqlite.StatementSync,
            ...params
          ) {
            const rows = originalAll.apply(this, params);
            const rawSize = rows.reduce(
              (size, row) => size + (typeof row.data === "string" ? row.data.length : 0),
              0,
            );
            largestRawResult = Math.max(largestRawResult, rawSize);
            if (!changed && rawSize > 0) {
              changed = true;
              writer
                .prepare("UPDATE message SET data = ? WHERE id = ?")
                .run(JSON.stringify({ ...message, tokens: { input: 900, output: 20 } }), "msg-129");
            }
            return rows;
          }),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      const result = yield* readOpenCodeUsage(dir, sinceMs);
      assert.isFalse(result.error);
      const records = result.files.flatMap((file) => file.records);
      assert.deepStrictEqual(
        records.map((record) => record.dedupeKey),
        Array.from({ length: 130 }, (_, index) => `opencode:msg-${index}`),
      );
      assert.strictEqual(
        records.reduce((total, record) => total + record.totals.uncachedInputTokens, 0),
        13000,
      );
      assert.strictEqual(
        (yield* readOpenCodeUsage(dir, sinceMs)).files
          .flatMap((file) => file.records)
          .find((record) => record.dedupeKey === "opencode:msg-129")?.totals.uncachedInputTokens,
        900,
      );
      assert.isAbove(largestRawResult, 0);
      assert.isBelow(largestRawResult, 64 * 1024);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reads statements in proportion to the window despite sparse, unordered rowids", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-window-" });
      const db = yield* openDatabase(path.join(dir, "opencode.db"));
      yield* db.unsafe(
        "CREATE TABLE message (id TEXT, session_id TEXT, data TEXT, time_created INTEGER)",
      );
      yield* db.unsafe("CREATE INDEX message_time ON message(time_created)");
      const sinceMs = 1780000000000;
      const data = JSON.stringify({ modelID: "m", tokens: { input: 1 } });
      yield* db.unsafe(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
        INSERT INTO message SELECT 'old-' || i, 's', ?, ? FROM n`,
        [data, sinceMs - 1],
      );
      for (const [rowid, id] of [
        [-10, "a"],
        [10000, "b"],
        [20000, "c"],
      ] as const) {
        yield* db.unsafe(
          "INSERT INTO message(rowid, id, session_id, data, time_created) VALUES (?, ?, 's', ?, ?)",
          [rowid, id, data, sinceMs],
        );
      }
      let statements = 0;
      let bodyReads = 0;
      const originalAll = NodeSqlite.StatementSync.prototype.all;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.spyOn(NodeSqlite.StatementSync.prototype, "all").mockImplementation(function (
            this: NodeSqlite.StatementSync,
            ...params
          ) {
            statements++;
            if (this.sourceSQL.includes("data ->")) bodyReads++;
            return originalAll.apply(this, params);
          }),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      const result = yield* readOpenCodeUsage(dir, sinceMs);
      assert.isFalse(result.error);
      assert.deepStrictEqual(
        result.files.flatMap((file) => file.records).map((record) => record.dedupeKey),
        ["opencode:a", "opencode:b", "opencode:c"],
      );
      assert.isBelow(statements, 10);

      bodyReads = 0;
      const repeated = yield* readOpenCodeUsage(dir, sinceMs);
      assert.deepStrictEqual(
        repeated.files.flatMap((file) => file.records).map((record) => record.dedupeKey),
        ["opencode:a", "opencode:b", "opencode:c"],
      );
      // An unchanged database must not have its message bodies read and parsed again.
      assert.strictEqual(bodyReads, 0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("does not reuse rows from a replaced or restored database file", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-replaced-" });
      const write = (name: string, input: number) =>
        Effect.scoped(
          Effect.gen(function* () {
            const db = yield* openDatabase(path.join(dir, name));
            yield* db.unsafe("PRAGMA journal_mode = WAL");
            yield* db.unsafe(
              "CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)",
            );
            yield* db.unsafe(
              "INSERT INTO message(rowid, id, session_id, time_created, time_updated, data) VALUES (1, 'a', 's', 1, 1, ?)",
              [JSON.stringify({ modelID: "m", tokens: { input } })],
            );
          }),
        );
      const input = Effect.map(
        readOpenCodeUsage(dir, 0),
        (result) => result.files[0]?.records[0]?.totals.uncachedInputTokens,
      );
      yield* write("opencode.db", 100);
      assert.strictEqual(yield* input, 100);
      yield* write("replacement.db", 900);
      yield* fileSystem.rename(path.join(dir, "replacement.db"), path.join(dir, "opencode.db"));
      assert.strictEqual(yield* input, 900);
      // A backup restored in place keeps the inode and birth time, like `cp -p`.
      yield* write("backup.db", 500);
      yield* fileSystem.copyFile(path.join(dir, "backup.db"), path.join(dir, "opencode.db"));
      yield* fileSystem.utimes(path.join(dir, "opencode.db"), 0, 0);
      assert.strictEqual(yield* input, 500);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("counts migrated OpenCode messages once and sees subsequent WAL writes", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-test-" });
      const db = yield* openDatabase(path.join(dir, "opencode.db"));
      yield* db.unsafe("PRAGMA journal_mode = WAL");
      yield* db.unsafe("PRAGMA wal_autocheckpoint = 0");
      yield* db.unsafe("CREATE TABLE message (id TEXT, session_id TEXT, data TEXT)");
      const message = {
        id: "msg-1",
        sessionID: "session-1",
        role: "assistant",
        modelID: "claude-sonnet-4-5",
        time: { created: 1780000000000 },
        cost: 0.25,
        tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 30, write: 10 } },
      };
      const insert = (id: string, sessionId: string, data: string) =>
        db.unsafe("INSERT INTO message VALUES (?, ?, ?)", [id, sessionId, data]);
      yield* insert(message.id, message.sessionID, JSON.stringify(message));
      const legacy = path.join(dir, "storage", "message", message.sessionID);
      yield* fileSystem.makeDirectory(legacy, { recursive: true });
      yield* fileSystem.writeFileString(path.join(legacy, "msg-1.json"), JSON.stringify(message));
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          readerWorkers.enabled = true;
          readerWorkers.started = 0;
        }),
        () => Effect.sync(() => (readerWorkers.enabled = false)),
      );
      let mainThreadBodyReads = 0;
      const originalAll = NodeSqlite.StatementSync.prototype.all;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.spyOn(NodeSqlite.StatementSync.prototype, "all").mockImplementation(function (
            this: NodeSqlite.StatementSync,
            ...params
          ) {
            if (this.sourceSQL.includes("data ->")) mainThreadBodyReads++;
            return originalAll.apply(this, params);
          }),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      const first = yield* readOpenCodeUsage(dir, 0);
      assert.isFalse(first.error);
      const records = first.files.flatMap((file) => file.records);
      assert.strictEqual(records.length, 1);
      assert.deepStrictEqual(records[0]?.totals, {
        uncachedInputTokens: 100,
        cachedInputTokens: 30,
        cacheCreationTokens: 10,
        outputTokens: 25,
        reasoningTokens: 5,
      });
      assert.strictEqual(records[0]?.reportedCostUsd, 0.25);
      yield* insert(
        "msg-2",
        message.sessionID,
        JSON.stringify({ ...message, id: "msg-2", time: { created: 1780000001000 } }),
      );
      const next = yield* readOpenCodeUsage(dir, 1780000001000);
      assert.isFalse(next.error);
      assert.deepStrictEqual(
        next.files.flatMap((file) => file.records).map((record) => record.dedupeKey),
        ["opencode:msg-2"],
      );
      assert.isAbove(Number((yield* fileSystem.stat(path.join(dir, "opencode.db-wal"))).size), 0);
      // A large database must not be read on the server's event loop.
      assert.isAbove(readerWorkers.started, 0);
      assert.strictEqual(mainThreadBodyReads, 0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("counts an OpenCode reply once across the sessions forked from it", () =>
    Effect.gen(function* () {
      const { dir, db } = yield* recordedForkDatabase(openCodeForkSessions);
      // A reply sent after the second fork is a new provider request.
      yield* db.unsafe(
        "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [
          "msg_continuationassistant00001",
          openCodeForkContinuationSessionId,
          "assistant",
          8,
          1792620090000,
          1792620090500,
          JSON.stringify({
            time: { created: 1792620090000, completed: 1792620090500 },
            agent: "build",
            model: { id: "claude-sonnet-4-5", providerID: "anthropic" },
            content: [{ type: "text", text: "continued" }],
            finish: "stop",
            cost: 0.02,
            tokens: { input: 50, output: 10, reasoning: 0, cache: { read: 1500, write: 0 } },
          }),
        ],
      );

      const result = yield* readOpenCodeUsage(dir, 0);
      assert.isFalse(result.error);
      const records = result.files.flatMap((file) => file.records);
      assert.deepStrictEqual(
        records.map((record) => [record.dedupeKey, record.sessionId]),
        [
          [`opencode:${openCodeForkSourceAssistantId}`, openCodeForkSourceSessionId],
          ["opencode:msg_continuationassistant00001", openCodeForkContinuationSessionId],
        ],
      );
      assert.deepStrictEqual(records[0]?.totals, {
        uncachedInputTokens: 1000,
        cachedInputTokens: 300,
        cacheCreationTokens: 0,
        outputTokens: 200,
        reasoningTokens: 0,
      });
      assert.strictEqual(records[0]?.reportedCostUsd, 0.01);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("counts each OpenCode fork's own replies after its boundary", () =>
    Effect.gen(function* () {
      const [source, fork] = openCodeForkSessions;
      const sibling = { ...fork, id: "ses_siblingfork00000000000000", slug: "quiet-river" };
      const { dir, db } = yield* recordedForkDatabase([...openCodeForkSessions, sibling]);
      const insert = (id: string, sessionId: string, seq: number, created: number, data: string) =>
        db.unsafe(
          "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, 'assistant', ?, ?, ?, ?)",
          [id, sessionId, seq, created, created, data],
        );
      const copied = openCodeForkMessages.find(
        (message) => message.id === openCodeForkSourceAssistantId,
      )!;
      yield* insert("msg_siblingcopy_2", sibling.id, copied.seq, copied.time_created, copied.data);
      // Sibling forks send identical replies at the same seq and millisecond.
      const created = 1792620090000;
      const reply = JSON.stringify({ ...JSON.parse(copied.data), time: { created } });
      yield* insert("msg_forkreply000000000000003", fork.id, 3, created, reply);
      yield* insert("msg_siblingreply0000000000003", sibling.id, 3, created, reply);

      const records = (yield* readOpenCodeUsage(dir, 0)).files.flatMap((file) => file.records);
      assert.deepStrictEqual(
        records.map((record) => record.sessionId),
        [source.id, fork.id, sibling.id],
      );

      // Deleting the source leaves the first fork holding the only copy.
      yield* db.unsafe("DELETE FROM session_message WHERE session_id = ?", [source.id]);
      yield* db.unsafe("DELETE FROM session_v2 WHERE id = ?", [source.id]);
      const remaining = (yield* readOpenCodeUsage(dir, 0)).files.flatMap((file) => file.records);
      assert.includeMembers(
        remaining.map((record) => record.dedupeKey),
        ["opencode:msg_1607ab38e001GxURO0NU4GY4Az_2", "opencode:msg_forkreply000000000000003"],
      );
      assert.notInclude(
        remaining.map((record) => record.dedupeKey),
        "opencode:msg_1607b8a6d001MA7a5GgmyUywMf_2",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("counts OpenCode 2 compaction requests alongside assistant replies", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-test-" });
      const db = yield* openDatabase(path.join(dir, "opencode.db"));
      yield* db.unsafe(
        "CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT)",
      );
      const created = 1780000000000;
      const model = { id: "big-pickle", providerID: "opencode" };
      const insert = (seq: number, id: string, type: string, data: object) =>
        db.unsafe("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)", [
          id,
          "session-1",
          type,
          seq,
          created + seq,
          JSON.stringify({ time: { created: created + seq }, ...data }),
        ]);
      yield* insert(1, "user-1", "user", { text: "hello" });
      yield* insert(2, "assistant-1", "assistant", {
        agent: "build",
        model,
        content: [],
        cost: 0.02,
        tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
      });
      yield* insert(3, "compaction-1", "compaction", {
        status: "completed",
        reason: "auto",
        model,
        summary: "Summary",
        recent: "",
        cost: 0.5,
        tokens: { input: 40_000, output: 1_500, reasoning: 0, cache: { read: 0, write: 0 } },
      });
      yield* insert(4, "compaction-2", "compaction", {
        status: "running",
        reason: "manual",
        summary: "",
        recent: "",
      });

      const result = yield* readOpenCodeUsage(dir, 0);
      assert.isFalse(result.error);
      const records = result.files.flatMap((file) => file.records);
      assert.deepStrictEqual(
        records.map((record) => [record.dedupeKey, record.model, record.reportedCostUsd]),
        [
          ["opencode:assistant-1", "big-pickle", 0.02],
          ["opencode:compaction-1", "big-pickle", 0.5],
        ],
      );
      assert.deepStrictEqual(records[1]?.totals, {
        uncachedInputTokens: 40_000,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 1_500,
        reasoningTokens: 0,
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "projects both SQLite formats without changing malformed or optional field handling",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-formats-" });
        const db = yield* openDatabase(path.join(dir, "opencode.db"));
        const sinceMs = 1780000000000;
        const message = { model: { id: "m" }, tokens: { input: 10 }, time: { created: sinceMs } };
        const cases = [
          ["assistant", JSON.stringify({ ...message, role: "assistant", cost: 0.25 }), true],
          ["absent-role", JSON.stringify(message), true],
          ["null-role", JSON.stringify({ ...message, role: null }), false],
          ["user", JSON.stringify({ ...message, role: "user" }), false],
          ["malformed", "{broken", false],
          ["json5", "{role:'assistant'}", false],
          ["null", null, false],
          ["blob", new Uint8Array(Buffer.from(JSON.stringify(message))), false],
          ["fallback", JSON.stringify({ modelID: "fallback-model", tokens: { output: 5 } }), true],
        ] as const;
        for (const table of ["message", "session_message"]) {
          yield* db.unsafe(
            `CREATE TABLE ${table} (id TEXT, session_id TEXT, data, type TEXT, time_created INTEGER)`,
          );
          for (const [id, data] of cases) {
            yield* db.unsafe(`INSERT INTO ${table} VALUES (?, 's', ?, 'assistant', ?)`, [
              `${table}-${id}`,
              data,
              sinceMs,
            ]);
          }
          yield* db.unsafe(`INSERT INTO ${table} VALUES (?, 's', ?, 'user', ?)`, [
            `${table}-type-user`,
            JSON.stringify(message),
            sinceMs,
          ]);
        }
        const result = yield* readOpenCodeUsage(dir, sinceMs);
        assert.isFalse(result.error);
        const records = result.files.flatMap((file) => file.records);
        assert.deepStrictEqual(
          records.map((record) => record.dedupeKey),
          [
            ...cases.filter(([, , valid]) => valid).map(([id]) => `opencode:message-${id}`),
            "opencode:message-type-user",
            ...cases.filter(([, , valid]) => valid).map(([id]) => `opencode:session_message-${id}`),
          ],
        );
        assert.strictEqual(records[0]?.reportedCostUsd, 0.25);
        assert.strictEqual(records[2]?.model, "fallback-model");
        assert.strictEqual(records[2]?.timestampMs, sinceMs);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reads only legacy OpenCode messages written since the window opened", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-test-" });
      const sinceMs = 1780000000000;
      const legacy = path.join(dir, "storage", "message", "session-1");
      yield* fileSystem.makeDirectory(legacy, { recursive: true });
      const write = Effect.fn(function* (id: string, mtimeMs: number) {
        const file = path.join(legacy, `${id}.json`);
        yield* fileSystem.writeFileString(
          file,
          JSON.stringify({
            id,
            sessionID: "session-1",
            role: "assistant",
            modelID: "claude-sonnet-4-5",
            time: { created: sinceMs + 1000 },
            tokens: { input: 100, output: 20 },
          }),
        );
        yield* fileSystem.utimes(file, mtimeMs / 1000, mtimeMs / 1000);
        return file;
      });
      yield* write("msg-old", sinceMs - 60_000);

      const stale = yield* readOpenCodeUsage(dir, sinceMs);
      assert.deepStrictEqual(stale, { files: [], missing: false, error: false });

      const recent = yield* write("msg-new", sinceMs + 60_000);
      const result = yield* readOpenCodeUsage(dir, sinceMs);
      assert.isFalse(result.missing);
      assert.isFalse(result.error);
      assert.deepStrictEqual(
        result.files.map((file) => file.path),
        [recent],
      );
      assert.deepStrictEqual(
        result.files.flatMap((file) => file.records).map((record) => record.dedupeKey),
        ["opencode:msg-new"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keys OpenCode Go to opencode_go rates and keeps free gateway models at zero", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-test-" });
      const base = {
        sessionID: "session-1",
        role: "assistant",
        time: { created: 1780000000000 },
        cost: 0,
        tokens: { input: 100, output: 20 },
      };
      const db = yield* openDatabase(path.join(dir, "opencode.db"));
      yield* db.unsafe("CREATE TABLE message (id TEXT, session_id TEXT, data TEXT)");
      yield* db.unsafe("INSERT INTO message VALUES ('msg-top', 'session-1', ?)", [
        JSON.stringify({ ...base, providerID: "opencode-go", modelID: "deepseek-v4.1-flash" }),
      ]);
      const legacy = path.join(dir, "storage", "message", "session-1");
      yield* fileSystem.makeDirectory(legacy, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(legacy, "msg-nested.json"),
        JSON.stringify({ ...base, model: { providerID: "opencode-go", id: "glm-5.3" } }),
      );
      yield* fileSystem.writeFileString(
        path.join(legacy, "msg-free.json"),
        JSON.stringify({ ...base, providerID: "opencode", modelID: "deepseek-v4.1-flash-free" }),
      );
      const result = yield* readOpenCodeUsage(dir, 0);
      assert.deepStrictEqual(
        result.files
          .flatMap((file) => file.records)
          .map(({ model, rateModel, reportedCostUsd }) => ({ model, rateModel, reportedCostUsd }))
          .sort((a, b) => a.model.localeCompare(b.model)),
        [
          {
            model: "deepseek-v4.1-flash",
            rateModel: "opencode_go/deepseek-v4.1-flash",
            reportedCostUsd: null,
          },
          { model: "deepseek-v4.1-flash-free", rateModel: undefined, reportedCostUsd: 0 },
          { model: "glm-5.3", rateModel: "opencode_go/glm-5.3", reportedCostUsd: null },
        ],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("never follows symlinks in the legacy OpenCode store", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-test-" });
      const outside = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-test-" });
      const sinceMs = 1780000000000;
      const store = path.join(dir, "storage", "message");
      const session = path.join(store, "session-1");
      yield* fileSystem.makeDirectory(session, { recursive: true });
      const write = Effect.fn(function* (directory: string, id: string, mtimeMs: number) {
        const file = path.join(directory, `${id}.json`);
        yield* fileSystem.writeFileString(
          file,
          JSON.stringify({
            id,
            sessionID: "session-1",
            role: "assistant",
            modelID: "claude-sonnet-4-5",
            time: { created: sinceMs + 1000 },
            tokens: { input: 100, output: 20 },
          }),
        );
        yield* fileSystem.utimes(file, mtimeMs / 1000, mtimeMs / 1000);
        return file;
      });
      const target = yield* write(outside, "msg-linked", sinceMs + 60_000);
      const stale = yield* write(outside, "msg-stale", sinceMs - 60_000);
      yield* fileSystem.symlink(target, path.join(session, "msg-linked.json"));
      yield* fileSystem.symlink(stale, path.join(session, "msg-stale.json"));
      yield* fileSystem.symlink(outside, path.join(store, "session-linked"));
      yield* fileSystem.symlink(store, path.join(session, "cycle"));
      yield* fileSystem.symlink(path.join(outside, "gone.json"), path.join(session, "gone.json"));
      yield* fileSystem.symlink(path.join(session, "loop.json"), path.join(session, "loop.json"));

      const linksOnly = yield* readOpenCodeUsage(dir, sinceMs);
      assert.deepStrictEqual(linksOnly, { files: [], missing: true, error: false });

      const real = yield* write(session, "msg-real", sinceMs + 60_000);
      const result = yield* readOpenCodeUsage(dir, sinceMs);
      assert.isFalse(result.missing);
      assert.isFalse(result.error);
      assert.deepStrictEqual(
        result.files.map((file) => file.path),
        [real],
      );
      assert.deepStrictEqual(
        result.files.flatMap((file) => file.records).map((record) => record.dedupeKey),
        ["opencode:msg-real"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
import * as NodeSqlite from "node:sqlite";

describe("openCodeUsageReader", () => {
  it.effect("scans canonical instance roots once, including XDG and home defaults", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temp = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-instances-test-" });
      const home = yield* fileSystem.realPath(temp);
      const defaultRoot = path.join(home, ".local", "share", "opencode");
      const instanceRoot = path.join(home, "instance");
      const dataHome = path.join(home, "xdg");
      const xdgRoot = path.join(dataHome, "opencode");
      const alias = path.join(home, "default-alias");
      for (const root of [defaultRoot, instanceRoot, xdgRoot]) {
        yield* fileSystem.makeDirectory(root, { recursive: true });
      }
      yield* fileSystem.symlink(defaultRoot, alias);
      const instances = [
        { id: "opencode", environment: {}, configured: false },
        {
          id: "opencode-list",
          environment: { OPENCODE_DATA_DIR: ` ${instanceRoot}, ${alias}, ${defaultRoot}, , ` },
          configured: true,
        },
        {
          id: "opencode-xdg",
          environment: { XDG_DATA_HOME: dataHome },
          configured: true,
        },
      ];
      if (openCodeUsageReader.kind !== "scan") throw new Error("Expected an OpenCode scan reader");
      const sources = yield* openCodeUsageReader
        .scan({
          instances: instances.map(({ id, environment, configured }) => ({
            instanceId: ProviderInstanceId.make(id),
            config: undefined,
            environment,
            configured,
          })),
          settings: DEFAULT_SERVER_SETTINGS,
          windowStartMs: 0,
          retentionCutoffMs: 0,
          awaitRefresh: true,
        })
        .pipe(
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provideService(HostProcess.HomeDirectory, home),
        );
      assert.deepStrictEqual(
        sources.map((source) => source.dir).sort(),
        [defaultRoot, instanceRoot, xdgRoot].sort(),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("persists OpenCode snapshots to stateDir and skips reopening unchanged databases", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "opencode-cache-root-" });
      const stateDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "opencode-cache-state-",
      });
      const dbPath = path.join(dir, "opencode.db");
      const db = new NodeSqlite.DatabaseSync(dbPath);
      try {
        db.exec(
          "CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)",
        );
        db.prepare(
          "INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)",
        ).run(
          "msg-cache-1",
          "ses-cache-1",
          1780000000000,
          1780000000000,
          JSON.stringify({
            id: "msg-cache-1",
            sessionID: "ses-cache-1",
            role: "assistant",
            modelID: "claude-sonnet-4-5",
            providerID: "anthropic",
            cost: 0.12,
            time: { created: 1780000000000 },
            tokens: { input: 200, output: 40, reasoning: 0, cache: { read: 10, write: 0 } },
          }),
        );
      } finally {
        db.close();
      }
      if (openCodeUsageReader.kind !== "scan") throw new Error("Expected an OpenCode scan reader");
      const scanInput = {
        instances: [
          {
            instanceId: ProviderInstanceId.make("opencode"),
            config: undefined,
            environment: { OPENCODE_DATA_DIR: dir },
            configured: true,
          },
        ],
        settings: DEFAULT_SERVER_SETTINGS,
        windowStartMs: 0,
        retentionCutoffMs: 0,
        awaitRefresh: true,
        stateDir,
      };
      const first = yield* openCodeUsageReader
        .scan(scanInput)
        .pipe(
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provideService(HostProcess.HomeDirectory, dir),
        );
      assert.strictEqual(first[0]?.files?.[0]?.records.length, 1);

      // Untouched DB short-circuits via snapshot cache without executing SQL queries.
      let sqlStatements = 0;
      const originalPrepare = NodeSqlite.DatabaseSync.prototype.prepare;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.spyOn(NodeSqlite.DatabaseSync.prototype, "prepare").mockImplementation(function (
            this: NodeSqlite.DatabaseSync,
            sql: string,
          ) {
            sqlStatements += 1;
            return originalPrepare.call(this, sql);
          }),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      const second = yield* openCodeUsageReader
        .scan({ ...scanInput, maxStaleMs: 60_000 })
        .pipe(
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provideService(HostProcess.HomeDirectory, dir),
        );
      assert.strictEqual(second[0]?.files?.[0]?.records.length, 1);
      assert.strictEqual(sqlStatements, 0);

      const provisional = yield* openCodeUsageReader
        .scan({ ...scanInput, fromMemory: true })
        .pipe(
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provideService(HostProcess.HomeDirectory, dir),
        );
      assert.strictEqual(provisional[0]?.refreshing, true);
      assert.strictEqual(provisional[0]?.files?.[0]?.records.length, 1);

      // Disk cache file is written into stateDir so a cold restart can reuse it.
      yield* awaitOpenCodeUsageCachePersisted(stateDir);
      const persisted = yield* fileSystem.readFileString(
        path.join(stateDir, "usage-opencode-cache-v1.json"),
      );
      assert.include(persisted, "msg-cache-1");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("does not answer from a cached root after a scan of it fails", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "opencode-failed-root-" });
      const dbPath = path.join(dir, "opencode.db");
      const db = new NodeSqlite.DatabaseSync(dbPath);
      try {
        db.exec(
          "CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)",
        );
        db.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run(
          "msg-1",
          "ses-1",
          1780000000000,
          1780000000000,
          JSON.stringify({ modelID: "m", tokens: { input: 30, output: 10 } }),
        );
      } finally {
        db.close();
      }
      if (openCodeUsageReader.kind !== "scan") throw new Error("Expected an OpenCode scan reader");
      const reader = openCodeUsageReader;
      const scan = (maxStaleMs?: number) =>
        reader
          .scan({
            instances: [
              {
                instanceId: ProviderInstanceId.make("opencode"),
                config: undefined,
                environment: { OPENCODE_DATA_DIR: dir },
                configured: true,
              },
            ],
            settings: DEFAULT_SERVER_SETTINGS,
            windowStartMs: 0,
            retentionCutoffMs: 0,
            awaitRefresh: true,
            ...(maxStaleMs === undefined ? {} : { maxStaleMs }),
          })
          .pipe(
            Effect.provideService(HostProcess.Environment, {}),
            Effect.provideService(HostProcess.HomeDirectory, dir),
          );
      assert.strictEqual((yield* scan())[0]?.status, "ok");

      yield* fileSystem.writeFileString(dbPath, "not a database".repeat(1000));
      assert.strictEqual((yield* scan())[0]?.status, "partial");
      assert.strictEqual((yield* scan(60_000))[0]?.status, "partial");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "excludes nested subdirectory databases from fromMemory reads and drops deleted databases on narrower windows",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const parentDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "opencode-nested-root-",
        });
        const nestedDir = path.join(parentDir, "private");
        yield* fileSystem.makeDirectory(nestedDir, { recursive: true });

        const createDb = (dbPath: string, messageId: string, createdMs: number) => {
          const db = new NodeSqlite.DatabaseSync(dbPath);
          try {
            db.exec(
              "CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)",
            );
            db.prepare(
              "INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)",
            ).run(
              messageId,
              `ses-${messageId}`,
              createdMs,
              createdMs,
              JSON.stringify({
                id: messageId,
                sessionID: `ses-${messageId}`,
                role: "assistant",
                modelID: "claude-sonnet-4-5",
                providerID: "anthropic",
                time: { created: createdMs },
                tokens: { input: 50, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
              }),
            );
          } finally {
            db.close();
          }
        };

        const primaryDb = path.join(parentDir, "opencode.db");
        const secondaryDb = path.join(parentDir, "opencode-extra.db");
        const nestedDb = path.join(nestedDir, "opencode.db");
        createDb(nestedDb, "msg-nested-private", 1780000200000);

        if (openCodeUsageReader.kind !== "scan")
          throw new Error("Expected an OpenCode scan reader");
        const scanReader = openCodeUsageReader;
        const runScan = (dir: string, options?: { windowStartMs?: number; fromMemory?: boolean }) =>
          scanReader
            .scan({
              instances: [
                {
                  instanceId: ProviderInstanceId.make("opencode"),
                  config: undefined,
                  environment: { OPENCODE_DATA_DIR: dir },
                  configured: true,
                },
              ],
              settings: DEFAULT_SERVER_SETTINGS,
              windowStartMs: options?.windowStartMs ?? 0,
              retentionCutoffMs: 0,
              awaitRefresh: true,
              ...(options?.fromMemory === undefined ? {} : { fromMemory: options.fromMemory }),
            })
            .pipe(
              Effect.provideService(HostProcess.Environment, {}),
              Effect.provideService(HostProcess.HomeDirectory, parentDir),
            );

        // Populate dbSnapshotCache with the nested database while parentDir has no DBs yet.
        const nestedScan = yield* runScan(nestedDir);
        assert.deepStrictEqual(
          nestedScan
            .flatMap((source) => source.files ?? [])
            .flatMap((f) => f.records)
            .map((r) => r.dedupeKey),
          ["opencode:msg-nested-private"],
        );

        // A fromMemory read for parentDir must NOT pick up the nested subdirectory's cached DB.
        const parentFromMemoryBeforeScan = yield* runScan(parentDir, { fromMemory: true });
        assert.deepStrictEqual(
          parentFromMemoryBeforeScan
            .flatMap((source) => source.files ?? [])
            .flatMap((f) => f.records)
            .map((r) => r.dedupeKey),
          [],
        );

        // Now add direct DBs under parentDir and run a full scan to populate rootScanCache.
        createDb(primaryDb, "msg-primary", 1780000000000);
        createDb(secondaryDb, "msg-secondary", 1780000100000);
        const fullParent = yield* runScan(parentDir, { windowStartMs: 0 });
        assert.deepStrictEqual(
          fullParent
            .flatMap((source) => source.files ?? [])
            .flatMap((f) => f.records)
            .map((r) => r.dedupeKey),
          ["opencode:msg-primary", "opencode:msg-secondary"],
        );

        // Delete opencode-extra.db, then scan with a NARROWER window: rootScanCache must drop
        // the deleted DB instead of keeping previousRoot.files under keepWider.
        yield* fileSystem.remove(secondaryDb);
        const narrowerAfterDelete = yield* runScan(parentDir, { windowStartMs: 1779999999000 });
        assert.deepStrictEqual(
          narrowerAfterDelete
            .flatMap((source) => source.files ?? [])
            .flatMap((f) => f.records)
            .map((r) => r.dedupeKey),
          ["opencode:msg-primary"],
        );
        // Subsequent fromMemory read must also see only opencode.db.
        const fromMemoryAfterDelete = yield* runScan(parentDir, {
          windowStartMs: 1779999999000,
          fromMemory: true,
        });
        assert.deepStrictEqual(
          fromMemoryAfterDelete
            .flatMap((source) => source.files ?? [])
            .flatMap((f) => f.records)
            .map((r) => r.dedupeKey),
          ["opencode:msg-primary"],
        );

        // Deleting the last DB and scanning leaves an authoritative empty root; fromMemory must
        // stay empty and never resurrect deleted usage from stale dbSnapshotCache entries.
        yield* fileSystem.remove(primaryDb);
        const emptyScan = yield* runScan(parentDir, { windowStartMs: 0 });
        assert.deepStrictEqual(
          emptyScan
            .flatMap((source) => source.files ?? [])
            .flatMap((f) => f.records)
            .map((r) => r.dedupeKey),
          [],
        );
        const fromMemoryAfterAllDeleted = yield* runScan(parentDir, {
          windowStartMs: 0,
          fromMemory: true,
        });
        assert.strictEqual(fromMemoryAfterAllDeleted[0]?.refreshing, true);
        assert.deepStrictEqual(
          fromMemoryAfterAllDeleted
            .flatMap((source) => source.files ?? [])
            .flatMap((f) => f.records)
            .map((r) => r.dedupeKey),
          [],
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
