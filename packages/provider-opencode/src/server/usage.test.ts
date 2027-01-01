import type * as NodeWorkerThreads from "node:worker_threads";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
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

const readerWorkers = vi.hoisted(() => ({ started: 0, enabled: false, mainReadOnlyOpens: 0 }));

vi.mock("node:sqlite", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeSqlite>();
  class DatabaseSync extends actual.DatabaseSync {
    constructor(...args: ConstructorParameters<typeof actual.DatabaseSync>) {
      if (args[1]?.readOnly) readerWorkers.mainReadOnlyOpens++;
      super(...args);
    }
  }
  return { ...actual, DatabaseSync };
});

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
          readerWorkers.mainReadOnlyOpens = 0;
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
      assert.strictEqual(readerWorkers.mainReadOnlyOpens, 0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "trusts zero cost from OpenCode gateway models that are free without a -free suffix",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "usage-reader-free-test-",
        });
        const db = yield* openDatabase(path.join(dir, "opencode.db"));
        yield* db.unsafe("CREATE TABLE message (id TEXT, session_id TEXT, data TEXT)");
        const models = [
          ["msg-pickle", "opencode", "big-pickle"],
          ["msg-beam", "opencode-go", "beam-contributor"],
          ["msg-paid", "opencode-go", "deepseek-v4.1-flash"],
        ] as const;
        for (const [id, providerID, modelID] of models) {
          yield* db.unsafe("INSERT INTO message VALUES (?, ?, ?)", [
            id,
            "session-1",
            JSON.stringify({
              id,
              sessionID: "session-1",
              role: "assistant",
              providerID,
              modelID,
              time: { created: 1780000000000 },
              cost: 0,
              tokens: { input: 5007, output: 12, reasoning: 15, cache: { read: 4096, write: 0 } },
            }),
          ]);
        }
        const result = yield* readOpenCodeUsage(dir, 0);
        assert.isFalse(result.error);
        const costs = Object.fromEntries(
          result.files
            .flatMap((file) => file.records)
            .map((record) => [record.model, record.reportedCostUsd]),
        );
        assert.deepStrictEqual(costs, {
          "big-pickle": 0,
          "beam-contributor": 0,
          "deepseek-v4.1-flash": null,
        });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps reported spend on messages that recorded no tokens", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-cost-only-" });
      const db = yield* openDatabase(path.join(dir, "opencode.db"));
      yield* db.unsafe("CREATE TABLE message (id TEXT, session_id TEXT, data TEXT)");
      for (const [id, cost] of [
        ["msg-paid", 0.4],
        ["msg-empty", 0],
      ] as const) {
        yield* db.unsafe("INSERT INTO message VALUES (?, ?, ?)", [
          id,
          "session-1",
          JSON.stringify({
            id,
            sessionID: "session-1",
            role: "assistant",
            modelID: "claude-sonnet-4-5",
            time: { created: 1780000000000 },
            cost,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          }),
        ]);
      }
      const result = yield* readOpenCodeUsage(dir, 0);
      assert.isFalse(result.error);
      assert.deepStrictEqual(
        result.files
          .flatMap((file) => file.records)
          .map((record) => [record.dedupeKey, record.reportedCostUsd]),
        [["opencode:msg-paid", 0.4]],
      );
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

  it.effect("counts an OpenCode 1 reply once across forks and keeps replies sent after them", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-fork1-test-" });
      const db = yield* openDatabase(path.join(dir, "opencode.db"));
      // The columns OpenCode 1.19.6 gives a fork: no origin, only when each row was created.
      yield* db.unsafe("CREATE TABLE session (id TEXT PRIMARY KEY, time_created INTEGER NOT NULL)");
      yield* db.unsafe(
        "CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)",
      );
      const start = 1780000000000;
      const session = (id: string, created: number) =>
        db.unsafe("INSERT INTO session VALUES (?, ?)", [id, created]);
      const reply = (id: string, sessionId: string, created: number) =>
        db.unsafe("INSERT INTO message VALUES (?, ?, ?, ?, ?)", [
          id,
          sessionId,
          created,
          created + 500,
          JSON.stringify({
            role: "assistant",
            providerID: "anthropic",
            modelID: "claude-sonnet-4-5",
            time: { created, completed: created + 500 },
            cost: 0.25,
            tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 0, write: 0 } },
          }),
        ]);
      const counted = (sinceMs: number) =>
        readOpenCodeUsage(dir, sinceMs).pipe(
          Effect.map((result) =>
            result.files.flatMap((file) => file.records).map((record) => record.dedupeKey),
          ),
        );
      yield* session("source", start);
      yield* reply("msg-source", "source", start + 100);
      // Two forks of the first turn continue in parallel with replies alike in every counted field.
      for (const fork of ["fork-a", "fork-b"]) {
        yield* session(fork, start + 900);
        yield* reply(`msg-${fork}-copy`, fork, start + 100);
        yield* reply(`msg-${fork}-new`, fork, start + 1200);
      }
      assert.deepStrictEqual(yield* counted(start + 900), [
        "opencode:msg-fork-a-new",
        "opencode:msg-fork-b-new",
      ]);
      assert.deepStrictEqual(yield* counted(0), [
        "opencode:msg-source",
        "opencode:msg-fork-a-new",
        "opencode:msg-fork-b-new",
      ]);

      // A fork of a fork arrives while the earlier rows are answered from the row cache.
      yield* session("fork-c", start + 2000);
      yield* reply("msg-fork-c-copy-1", "fork-c", start + 100);
      yield* reply("msg-fork-c-copy-2", "fork-c", start + 1200);
      assert.deepStrictEqual(yield* counted(0), [
        "opencode:msg-source",
        "opencode:msg-fork-a-new",
        "opencode:msg-fork-b-new",
      ]);

      // Deleting the source session must not lose the request it paid for.
      yield* db.unsafe("DELETE FROM message WHERE session_id = 'source'");
      assert.deepStrictEqual(yield* counted(0), [
        "opencode:msg-fork-a-copy",
        "opencode:msg-fork-a-new",
        "opencode:msg-fork-b-new",
      ]);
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

  it.effect("gives NVIDIA-provider models a rate model LiteLLM prices", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-test-" });
      const db = yield* openDatabase(path.join(dir, "opencode.db"));
      yield* db.unsafe(
        "CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT)",
      );
      const created = 1780000000000;
      const models = [
        "z-ai/glm-5.3-flash",
        "minimaxai/minimax-m3.1-flash",
        "moonshotai/kimi-k3.1-pro",
      ];
      for (const [seq, id] of models.entries()) {
        yield* db.unsafe("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)", [
          `assistant-${seq}`,
          "session-1",
          "assistant",
          seq,
          created + seq,
          JSON.stringify({
            time: { created: created + seq },
            agent: "build",
            model: { id, providerID: "nvidia", variant: "default" },
            content: [],
            finish: "stop",
            cost: 0,
            tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
          }),
        ]);
      }

      const result = yield* readOpenCodeUsage(dir, 0);
      // LiteLLM's nvidia_nim entries carry no prices and bare names are ambiguous across resellers.
      assert.deepStrictEqual(
        result.files.flatMap((file) => file.records).map((record) => record.rateModel),
        ["zai/glm-5.3-flash", "minimax/minimax-m3.1-flash", "moonshot/kimi-k3.1-pro"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rereads only new OpenCode 2 messages after a WAL checkpoint", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-test-" });
      const db = yield* openDatabase(path.join(dir, "opencode.db"));
      yield* db.unsafe("PRAGMA journal_mode = WAL");
      yield* db.unsafe("PRAGMA wal_autocheckpoint = 0");
      yield* db.unsafe(
        "CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT)",
      );
      const created = 1780000000000;
      const insert = (seq: number) =>
        db.unsafe("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)", [
          `assistant-${seq}`,
          "session-1",
          "assistant",
          seq,
          created + seq,
          created + seq,
          JSON.stringify({
            time: { created: created + seq },
            model: { id: "big-pickle", providerID: "opencode" },
            content: [],
            cost: 0.01,
            tokens: { input: 10, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
          }),
        ]);
      for (let seq = 1; seq <= 5; seq++) yield* insert(seq);
      assert.strictEqual((yield* readOpenCodeUsage(dir, 0)).files[0]?.records.length, 5);

      yield* insert(6);
      yield* db.unsafe("PRAGMA wal_checkpoint(TRUNCATE)");
      let bodiesRead = 0;
      const originalAll = NodeSqlite.StatementSync.prototype.all;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.spyOn(NodeSqlite.StatementSync.prototype, "all").mockImplementation(function (
            this: NodeSqlite.StatementSync,
            ...params
          ) {
            if (this.sourceSQL.includes("data ->")) bodiesRead += params.length;
            return originalAll.apply(this, params);
          }),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      assert.strictEqual((yield* readOpenCodeUsage(dir, 0)).files[0]?.records.length, 6);
      assert.strictEqual(bodiesRead, 1);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("forgets the cached rows of a database only once its root is seen without it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-evict-" });
      const root = path.join(dir, "root");
      const nested = path.join(root, "nested");
      yield* fileSystem.makeDirectory(nested, { recursive: true });
      const created = 1780000000000;
      const createDb = (dbPath: string, id: string, extraSchema = "") => {
        const db = new NodeSqlite.DatabaseSync(dbPath);
        try {
          db.exec(
            `CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);${extraSchema}`,
          );
          db.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run(
            id,
            "session-1",
            created,
            created,
            JSON.stringify({ modelID: "m", tokens: { input: 30, output: 10 } }),
          );
        } finally {
          db.close();
        }
      };
      let bodyFetches = 0;
      const originalPrepare = NodeSqlite.DatabaseSync.prototype.prepare;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.spyOn(NodeSqlite.DatabaseSync.prototype, "prepare").mockImplementation(function (
            this: NodeSqlite.DatabaseSync,
            sql: string,
          ) {
            if (sql.includes("WHERE rowid IN (")) bodyFetches++;
            return originalPrepare.call(this, sql);
          }),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      // Every scan widens the window, so a kept snapshot cannot answer and only cached rows can
      // avoid a body fetch.
      let sinceMs = created;
      const scan = Effect.fnUntraced(function* (target: string) {
        bodyFetches = 0;
        const result = yield* readOpenCodeUsage(target, --sinceMs, 0);
        const ids = result.files.flatMap((file) => file.records).map((record) => record.dedupeKey);
        return { error: result.error, ids, bodyFetches };
      });

      const extra = path.join(root, "opencode-extra.db");
      const away = path.join(dir, "away.db");
      createDb(extra, "msg-extra");
      createDb(path.join(nested, "opencode.db"), "msg-nested");
      const extraRead = { error: false, ids: ["opencode:msg-extra"], bodyFetches: 1 };
      const nestedRead = { error: false, ids: ["opencode:msg-nested"], bodyFetches: 1 };
      assert.deepStrictEqual(yield* scan(root), extraRead);
      assert.deepStrictEqual(yield* scan(nested), nestedRead);

      // An unreadable root says nothing about which databases are gone.
      const unreadable = yield* scan(root).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          readDirectory: () =>
            Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "readDirectory",
              }),
            ),
        }),
      );
      assert.deepStrictEqual(unreadable, { error: true, ids: [], bodyFetches: 0 });
      assert.deepStrictEqual(yield* scan(root), { ...extraRead, bodyFetches: 0 });

      // A rename keeps the file's identity, so rows left behind would still match on its return.
      yield* fileSystem.rename(extra, away);
      assert.deepStrictEqual(yield* scan(root), { error: false, ids: [], bodyFetches: 0 });
      yield* fileSystem.rename(away, extra);
      assert.deepStrictEqual(yield* scan(root), extraRead);
      assert.deepStrictEqual(yield* scan(nested), { ...nestedRead, bodyFetches: 0 });

      // A root spelled with a trailing separator evicts the same way.
      const slashRoot = `${root}${path.sep}`;
      assert.deepStrictEqual(yield* scan(slashRoot), { ...extraRead, bodyFetches: 0 });
      yield* fileSystem.rename(extra, away);
      assert.deepStrictEqual(yield* scan(slashRoot), { error: false, ids: [], bodyFetches: 0 });
      yield* fileSystem.rename(away, extra);
      assert.deepStrictEqual(yield* scan(slashRoot), extraRead);

      // A scan that fails on its second table has cached the first without saving a snapshot.
      const broken = path.join(root, "opencode-broken.db");
      createDb(broken, "msg-broken", "CREATE TABLE session_message (id TEXT);");
      const brokenRead = { error: true, ids: ["opencode:msg-broken", "opencode:msg-extra"] };
      assert.deepStrictEqual(yield* scan(root), { ...brokenRead, bodyFetches: 1 });
      assert.deepStrictEqual(yield* scan(root), { ...brokenRead, bodyFetches: 0 });
      yield* fileSystem.rename(broken, away);
      assert.deepStrictEqual(yield* scan(root), { ...extraRead, bodyFetches: 0 });
      yield* fileSystem.rename(away, broken);
      assert.deepStrictEqual(yield* scan(root), { ...brokenRead, bodyFetches: 1 });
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

  it.effect("reparses free gateway models that an older cache saved as unpriced", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "opencode-v1-root-" });
      const stateDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "opencode-v1-state-" });
      const db = new NodeSqlite.DatabaseSync(path.join(dir, "opencode.db"));
      try {
        db.exec(
          "CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)",
        );
        db.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run(
          "msg-pickle",
          "ses-pickle",
          1780000000000,
          1780000000000,
          JSON.stringify({
            id: "msg-pickle",
            sessionID: "ses-pickle",
            role: "assistant",
            modelID: "big-pickle",
            providerID: "opencode",
            cost: 0,
            time: { created: 1780000000000 },
            tokens: { input: 5007, output: 12, reasoning: 15, cache: { read: 4096, write: 0 } },
          }),
        );
      } finally {
        db.close();
      }
      const scanWithFreshModule = Effect.fn(function* (maxStaleMs?: number) {
        vi.resetModules();
        const usage = yield* Effect.promise(() => import("./usage.ts"));
        if (usage.openCodeUsageReader.kind !== "scan") throw new Error("Expected a scan reader");
        const sources = yield* usage.openCodeUsageReader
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
            stateDir,
            ...(maxStaleMs === undefined ? {} : { maxStaleMs }),
          })
          .pipe(
            Effect.provideService(HostProcess.Environment, {}),
            Effect.provideService(HostProcess.HomeDirectory, dir),
          );
        yield* usage.awaitOpenCodeUsageCachePersisted(stateDir);
        return sources[0]?.files?.[0]?.records ?? [];
      });

      yield* scanWithFreshModule();
      // Rewrite the saved snapshot the way a server before the fix stored it: version 2, no cost.
      const [cacheName] = yield* fileSystem.readDirectory(stateDir);
      const cachePath = path.join(stateDir, cacheName!);
      const cache = JSON.parse(yield* fileSystem.readFileString(cachePath)) as {
        version: number;
        databases: Record<string, { r: unknown[][] }>;
      };
      cache.version = 2;
      for (const snapshot of Object.values(cache.databases)) {
        for (const row of snapshot.r) row[9] = null;
      }
      yield* fileSystem.remove(cachePath);
      yield* fileSystem.writeFileString(
        path.join(stateDir, "usage-opencode-cache-v1.json"),
        JSON.stringify(cache),
      );

      const records = yield* scanWithFreshModule(60_000);
      assert.deepStrictEqual(
        records.map((record) => [record.model, record.reportedCostUsd]),
        [["big-pickle", 0]],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rescans a database whose saved snapshot counted an OpenCode 1 fork copy", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "opencode-fork1-root-" });
      const stateDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "opencode-fork1-state-",
      });
      const db = new NodeSqlite.DatabaseSync(path.join(dir, "opencode.db"));
      try {
        db.exec("CREATE TABLE session (id TEXT PRIMARY KEY, time_created INTEGER NOT NULL)");
        db.exec(
          "CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)",
        );
        const insertSession = db.prepare("INSERT INTO session VALUES (?, ?)");
        const insertReply = db.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)");
        for (const [id, sessionId, sessionCreated] of [
          ["msg-source", "source", 1780000000000],
          ["msg-copy", "fork", 1780000000900],
        ] as const) {
          insertSession.run(sessionId, sessionCreated);
          insertReply.run(
            id,
            sessionId,
            1780000000100,
            1780000000600,
            JSON.stringify({
              role: "assistant",
              providerID: "anthropic",
              modelID: "claude-sonnet-4-5",
              time: { created: 1780000000100, completed: 1780000000600 },
              cost: 0.25,
              tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 0, write: 0 } },
            }),
          );
        }
      } finally {
        db.close();
      }
      const scanWithFreshModule = Effect.fn(function* () {
        vi.resetModules();
        const usage = yield* Effect.promise(() => import("./usage.ts"));
        if (usage.openCodeUsageReader.kind !== "scan") throw new Error("Expected a scan reader");
        const sources = yield* usage.openCodeUsageReader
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
            stateDir,
          })
          .pipe(
            Effect.provideService(HostProcess.Environment, {}),
            Effect.provideService(HostProcess.HomeDirectory, dir),
          );
        yield* usage.awaitOpenCodeUsageCachePersisted(stateDir);
        return (sources[0]?.files?.[0]?.records ?? []).map((record) => record.dedupeKey);
      });

      assert.deepStrictEqual(yield* scanWithFreshModule(), ["opencode:msg-source"]);
      // Rewrite the saved snapshot the way a server before the fix stored it: version 4, both ids.
      const cachePath = path.join(stateDir, "usage-opencode-cache-v1.json");
      const cache = JSON.parse(yield* fileSystem.readFileString(cachePath)) as {
        version: number;
        databases: Record<string, { r: unknown[][] }>;
      };
      cache.version = 4;
      for (const snapshot of Object.values(cache.databases)) {
        snapshot.r.push(snapshot.r[0]!.with(10, "opencode:msg-copy"));
      }
      yield* fileSystem.writeFileString(cachePath, JSON.stringify(cache));

      assert.deepStrictEqual(yield* scanWithFreshModule(), ["opencode:msg-source"]);
      assert.strictEqual(
        (JSON.parse(yield* fileSystem.readFileString(cachePath)) as { version: number }).version,
        5,
      );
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
