import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { AcpRegistrySettings } from "../settings.ts";
import { isDevinAcpConfig, readDevinUsage, resolveDevinDataDir } from "./devinUsage.ts";

const openDatabase = (filename: string) =>
  Layer.build(NodeSqliteClient.layer({ filename })).pipe(
    Effect.map(Context.get(SqlClient.SqlClient)),
  );

const decodeSettings = Schema.decodeSync(AcpRegistrySettings);

const message = (input: {
  readonly requestId?: string;
  readonly generationModel?: string;
  readonly createdAt?: string;
  readonly numTokens?: number;
  readonly metrics?: Record<string, unknown>;
}) =>
  JSON.stringify({
    role: "assistant",
    metadata: {
      ...(input.requestId === undefined ? {} : { request_id: input.requestId }),
      ...(input.generationModel === undefined ? {} : { generation_model: input.generationModel }),
      ...(input.createdAt === undefined ? {} : { created_at: input.createdAt }),
      ...(input.numTokens === undefined ? {} : { num_tokens: input.numTokens }),
      metrics: input.metrics ?? {},
    },
  });

const insertMessage = (
  db: SqlClient.SqlClient,
  input: {
    readonly rowId: number;
    readonly sessionId: string;
    readonly createdAt: number;
    readonly chatMessage: string;
  },
) =>
  db.unsafe("INSERT INTO message_nodes VALUES (?, ?, ?, ?)", [
    input.rowId,
    input.sessionId,
    input.createdAt,
    input.chatMessage,
  ]);

describe("readDevinUsage", () => {
  it.effect("reads token metrics once per request and resolves model and timestamp metadata", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "devin-usage-test-" });
      const dbPath = path.join(dir, "sessions.db");
      const db = yield* openDatabase(dbPath);
      yield* db.unsafe("CREATE TABLE sessions (id TEXT PRIMARY KEY, model TEXT)");
      yield* db.unsafe(
        "CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY, session_id TEXT, created_at REAL, chat_message TEXT)",
      );
      yield* db.unsafe("INSERT INTO sessions VALUES (?, ?)", ["session-1", "fusion-prod"]);
      yield* db.unsafe("INSERT INTO sessions VALUES (?, ?)", ["session-2", null]);
      const createdAt = 1_780_000_000;
      const metrics = {
        input_tokens: 100,
        cache_read_tokens: 30,
        cache_creation_tokens: 10,
        output_tokens: 7,
      };
      const first = message({
        requestId: "request-1",
        generationModel: "devin-sonnet",
        createdAt: "2026-08-01T10:00:00.000Z",
        numTokens: 9,
        metrics,
      });
      yield* insertMessage(db, {
        rowId: 1,
        sessionId: "session-1",
        createdAt,
        chatMessage: first,
      });
      // Devin writes one message_nodes row per content block; the request metrics repeat unchanged.
      yield* insertMessage(db, {
        rowId: 2,
        sessionId: "session-1",
        createdAt,
        chatMessage: first,
      });
      yield* insertMessage(db, {
        rowId: 3,
        sessionId: "session-1",
        createdAt: createdAt + 1,
        chatMessage: message({
          requestId: "request-2",
          generationModel: "adaptive",
          createdAt: "2026-08-01T10:00:01.000Z",
          metrics,
        }),
      });
      yield* insertMessage(db, {
        rowId: 4,
        sessionId: "session-1",
        createdAt: createdAt + 2,
        chatMessage: message({
          requestId: "request-absent-generation",
          createdAt: "2026-08-01T10:00:02.000Z",
          metrics,
        }),
      });
      yield* insertMessage(db, {
        rowId: 5,
        sessionId: "session-2",
        createdAt: createdAt + 3,
        chatMessage: message({
          createdAt: "2026-08-01T10:00:03.000Z",
          metrics: { ...metrics, request_id: "request-3" },
        }),
      });
      yield* insertMessage(db, {
        rowId: 6,
        sessionId: "session-2",
        createdAt: createdAt + 3,
        chatMessage: JSON.stringify({ role: "user", metadata: { metrics } }),
      });

      const result = yield* readDevinUsage(dbPath, 0);
      assert.isFalse(result.error);
      assert.isFalse(result.missing);
      assert.strictEqual(result.records.length, 4);
      assert.deepStrictEqual(
        result.records.map((record) => [record.dedupeKey, record.model, record.sessionId]),
        [
          ["devin:request:request-1", "devin-sonnet", "session-1"],
          ["devin:request:request-2", "fusion-prod", "session-1"],
          ["devin:request:request-absent-generation", "fusion-prod", "session-1"],
          ["devin:request:request-3", "unknown", "session-2"],
        ],
      );
      assert.deepStrictEqual(result.records[0]?.totals, {
        uncachedInputTokens: 100,
        cachedInputTokens: 30,
        cacheCreationTokens: 10,
        outputTokens: 7,
        reasoningTokens: 0,
      });
      assert.strictEqual(result.records[0]?.timestampMs, Date.parse("2026-08-01T10:00:00.000Z"));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("falls back to message node timestamps and numeric output token counts", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "devin-usage-test-" });
      const dbPath = path.join(dir, "sessions.db");
      const db = yield* openDatabase(dbPath);
      yield* db.unsafe("CREATE TABLE sessions (id TEXT PRIMARY KEY, model TEXT)");
      yield* db.unsafe(
        "CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY, session_id TEXT, created_at REAL, chat_message TEXT)",
      );
      yield* db.unsafe("INSERT INTO sessions VALUES (?, ?)", ["session-1", "fusion-prod"]);
      yield* insertMessage(db, {
        rowId: 1,
        sessionId: "session-1",
        createdAt: 1_780_000_000.25,
        chatMessage: message({
          numTokens: 11,
          metrics: { input_tokens: 3, cache_read_tokens: 0, cache_creation_tokens: 0 },
        }),
      });

      const result = yield* readDevinUsage(dbPath, 0);
      assert.strictEqual(result.records.length, 1);
      assert.strictEqual(result.records[0]?.timestampMs, 1_780_000_000_250);
      assert.strictEqual(result.records[0]?.totals.outputTokens, 11);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reports a missing database separately from an unreadable or invalid one", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "devin-usage-test-" });
      const missing = yield* readDevinUsage(path.join(dir, "sessions.db"), 0);
      assert.deepStrictEqual(missing, { records: [], missing: true, error: false });

      const invalidPath = path.join(dir, "invalid.db");
      yield* fileSystem.writeFileString(invalidPath, "not sqlite");
      const invalid = yield* readDevinUsage(invalidPath, 0);
      assert.deepStrictEqual(invalid, { records: [], missing: false, error: true });

      const noTablesPath = path.join(dir, "empty.db");
      yield* openDatabase(noTablesPath);
      const noTables = yield* readDevinUsage(noTablesPath, 0);
      assert.deepStrictEqual(noTables, { records: [], missing: false, error: true });
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("resolveDevinDataDir", () => {
  it.effect("honors XDG_DATA_HOME and APPDATA overrides", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "devin-usage-path-test-" });
      const home = path.join(dir, "home");
      const xdg = path.join(dir, "xdg");
      const appData = path.join(dir, "AppData", "Roaming");
      const linux = yield* resolveDevinDataDir({ XDG_DATA_HOME: ` ${xdg} ` }).pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.Platform, "linux"),
      );
      assert.strictEqual(linux, path.resolve(path.join(xdg, "devin", "cli")));
      const windows = yield* resolveDevinDataDir({ APPDATA: ` ${appData} ` }).pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.Platform, "win32"),
      );
      assert.strictEqual(windows, path.resolve(path.join(appData, "devin", "cli")));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("isDevinAcpConfig", () => {
  it("matches registry Devin case-insensitively and rejects local or other agents", () => {
    assert.isTrue(isDevinAcpConfig(decodeSettings({ source: "registry", agentId: "DeViN" })));
    assert.isFalse(isDevinAcpConfig(decodeSettings({ source: "local", agentId: "devin" })));
    assert.isFalse(isDevinAcpConfig(decodeSettings({ source: "registry", agentId: "goose" })));
    assert.isFalse(isDevinAcpConfig(undefined));
  });
});
