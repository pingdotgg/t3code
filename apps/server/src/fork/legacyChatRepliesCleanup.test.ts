import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettingsModule from "../serverSettings.ts";

it.effect("decodes a legacy settings.json with removed threadDisplayModes keys cleanly", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ServerConfig.ServerConfig;
      yield* fs.makeDirectory(config.stateDir, { recursive: true });
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({
          responseStreamingMode: "paragraph",
          threadDisplayModes: { t1: "chat-replies" },
          newThreadDisplayMode: "chat-replies",
        }),
      );

      const settings = yield* Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        yield* service.start;
        return yield* service.getSettings;
      }).pipe(
        Effect.provide(
          ServerSettingsModule.layer.pipe(
            Layer.provide(ServerSecretStore.layer),
            Layer.provide(ManagedPolicy.layerTest()),
            Layer.provide(Layer.fresh(SqlitePersistence.layerMemory)),
          ),
        ),
      );

      assert.equal(settings.responseStreamingMode, "paragraph");
    }),
  ).pipe(
    Effect.provide(
      Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "t3-legacy-settings-" })).pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect(
  "drops the retired fork_display_mode_told table on startup without touching user data",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-legacy-sqlite-" });
        const dbPath = path.join(tempDir, "state.sqlite");

        yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerFromPath(dbPath)));
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`CREATE TABLE fork_display_mode_told (thread_id TEXT PRIMARY KEY, mode_id TEXT NOT NULL)`;
          yield* sql`INSERT INTO fork_display_mode_told (thread_id, mode_id) VALUES ('t1', 'chat-replies')`;
          yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode,
            interaction_mode, created_at, updated_at, payload_json
          ) VALUES (
            't1', 'p1', 'Legacy thread', 'claudeAgent', 'full-access',
            'default', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', '{"id":"t1"}'
          )
        `;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const legacyTables = yield* sql`
          SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'fork_display_mode_told'
        `;
          assert.deepEqual(legacyTables, []);
          const threads = yield* sql<{ readonly thread_id: string }>`
          SELECT thread_id FROM orchestration_v2_projection_threads WHERE thread_id = 't1'
        `;
          assert.deepEqual(threads, [{ thread_id: "t1" }]);
        }).pipe(Effect.provide(SqlitePersistence.layerFromPath(dbPath)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
