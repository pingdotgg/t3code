// @effect-diagnostics nodeBuiltinImport:off -- A loopback fixture verifies the gateway HTTP boundary.
import * as ConfigProvider from "effect/ConfigProvider";
import * as NodeHttp from "node:http";
import * as PluginInference from "./PluginInference.ts";

import {
  AuthEnvironmentMaintainScope,
  AuthFilesystemReadScope,
  AuthProvidersManageScope,
  AuthTerminalOperateScope,
  PLUGIN_MANIFEST_FILENAME,
  ProjectId,
  RunId,
  ThreadId,
  type PluginCollectionMutation,
  type PluginManifest,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as PluginCatalog from "./PluginCatalog.ts";
import migratePluginComposerDrafts from "../persistence/Migrations/122_PluginComposerDrafts.ts";
import migratePluginDocuments from "../persistence/Migrations/121_PluginDocuments.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

const maintainScopes = [AuthEnvironmentMaintainScope] as const;
const localScopes = [...maintainScopes, AuthFilesystemReadScope] as const;
const providerScopes = [
  AuthEnvironmentMaintainScope,
  AuthProvidersManageScope,
  AuthTerminalOperateScope,
] as const;

const manifest: PluginManifest = {
  apiVersion: 1,
  id: "sample",
  name: "Sample",
  version: "1.0.0",
};

it.effect("persists copied manifests per environment and streams lifecycle updates", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const environmentA = yield* fs.makeTempDirectoryScoped();
    const environmentB = yield* fs.makeTempDirectoryScoped();
    const source = yield* fs.makeTempDirectoryScoped();
    const sourceManifest = path.join(source, PLUGIN_MANIFEST_FILENAME);
    yield* fs.writeFileString(sourceManifest, JSON.stringify(manifest));

    const catalogLayer = PluginCatalog.layer.pipe(
      Layer.provide(ServerConfig.layerTest(source, environmentA)),
    );
    yield* Effect.gen(function* () {
      const plugins = yield* PluginCatalog.PluginCatalog;
      const subscribed = yield* Deferred.make<void>();
      const consumer = yield* plugins.changes.pipe(
        Stream.tap(() => Deferred.succeed(subscribed, undefined)),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* Deferred.await(subscribed);
      const initialEnabled = yield* plugins.listEnabled;
      const install = yield* plugins.install({ source: "local", directory: source }, localScopes);
      assert.deepEqual(install.installed, [{ manifest, enabled: false, source: "local" }]);
      assert.strictEqual(yield* plugins.listEnabled, initialEnabled);
      assert.deepEqual(
        (yield* Fiber.join(consumer)).map(({ installed }) =>
          installed.map(({ manifest }) => manifest.id),
        ),
        [[], ["sample"]],
      );
      yield* fs.writeFileString(sourceManifest, JSON.stringify({ ...manifest, name: "Edited" }));
      yield* plugins.setEnabled({ id: "sample", enabled: true }, maintainScopes);
    }).pipe(Effect.provide(catalogLayer));

    yield* Effect.gen(function* () {
      const plugins = yield* PluginCatalog.PluginCatalog;
      assert.deepEqual((yield* plugins.list).installed, []);
    }).pipe(
      Effect.provide(
        PluginCatalog.layer.pipe(Layer.provide(ServerConfig.layerTest(source, environmentB))),
      ),
    );

    yield* Effect.gen(function* () {
      const plugins = yield* PluginCatalog.PluginCatalog;
      assert.deepEqual(yield* plugins.listEnabled, [manifest]);
      assert.deepEqual((yield* plugins.remove({ id: "sample" }, maintainScopes)).installed, []);
    }).pipe(Effect.provide(Layer.fresh(catalogLayer)));
  }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("rejects unsupported manifests and gates provider install and enable", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const source = yield* fs.makeTempDirectoryScoped();
    const sourceManifest = path.join(source, PLUGIN_MANIFEST_FILENAME);

    yield* Effect.gen(function* () {
      const plugins = yield* PluginCatalog.PluginCatalog;
      const local = { source: "local", directory: source } as const;
      assert.include(yield* plugins.install(local, maintainScopes).pipe(Effect.flip), {
        requiredPermission: AuthFilesystemReadScope,
      });
      yield* fs.writeFileString(
        sourceManifest,
        JSON.stringify({
          ...manifest,
          contributes: {
            providers: [{ id: "example", name: "Example", command: "example", env: {} }],
          },
        }),
      );
      assert.include(
        yield* plugins
          .install(local, [...providerScopes, AuthFilesystemReadScope])
          .pipe(Effect.flip),
        {
          reason: "manifest-invalid",
        },
      );
      yield* fs.writeFileString(sourceManifest, " ".repeat(16 * 1024 + 1));
      assert.include(
        yield* plugins
          .install(local, [...providerScopes, AuthFilesystemReadScope])
          .pipe(Effect.flip),
        {
          reason: "manifest-too-large",
        },
      );

      const input = { source: "catalog", id: "oh-my-pi" } as const;
      assert.include(yield* plugins.install(input, []).pipe(Effect.flip), {
        requiredPermission: AuthEnvironmentMaintainScope,
      });
      assert.include(yield* plugins.install(input, maintainScopes).pipe(Effect.flip), {
        requiredPermission: AuthProvidersManageScope,
      });
      assert.include(yield* plugins.install(input, providerScopes.slice(0, 2)).pipe(Effect.flip), {
        requiredPermission: AuthTerminalOperateScope,
      });
      yield* plugins.install(input, providerScopes);
      assert.include(
        yield* plugins
          .setEnabled({ id: input.id, enabled: true }, maintainScopes)
          .pipe(Effect.flip),
        { requiredPermission: AuthProvidersManageScope },
      );
      assert.deepEqual(yield* plugins.listEnabled, []);
      yield* plugins.setEnabled({ id: input.id, enabled: true }, providerScopes);
      assert.deepEqual(
        (yield* plugins.listEnabled).map(({ id }) => id),
        [input.id],
      );
      yield* plugins.setEnabled({ id: input.id, enabled: false }, maintainScopes);
      assert.deepEqual(yield* plugins.listEnabled, []);
    }).pipe(
      Effect.provide(
        PluginCatalog.layer.pipe(
          Layer.provide(ServerConfig.layerTest(source, { prefix: "t3-plugin-test-" })),
        ),
      ),
    );
  }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "streams project documents, isolates private entries, and rejects stale edits and disabled writes",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const source = yield* fs.makeTempDirectoryScoped();
      const environment = yield* fs.makeTempDirectoryScoped();
      const projectId = ProjectId.make("project-a");
      const documentId = "23c8e2c2-39f2-46dd-9c9c-b47146180290";
      const target = {
        pluginId: manifest.id,
        collectionId: "tasks",
        scope: { kind: "project", projectId },
      } as const;
      const fields = [{ id: "title", label: "Title", kind: "text", required: true }] as const;
      yield* fs.writeFileString(
        path.join(source, PLUGIN_MANIFEST_FILENAME),
        JSON.stringify({
          ...manifest,
          contributes: {
            collections: [
              { id: "tasks", name: "Tasks", scope: "project", visibility: "workspace", fields },
              {
                id: "results",
                name: "Results",
                scope: "project",
                visibility: "session",
                source: "project-results",
                fields,
              },
              {
                id: "check-ins",
                name: "Check-ins",
                scope: "project",
                visibility: "workspace",
                source: "project-viewers",
                editPolicy: "creator",
                fields,
              },
              {
                id: "briefings",
                name: "Briefings",
                scope: "project",
                visibility: "session",
                fields,
              },
            ],
          },
        } satisfies PluginManifest),
      );

      const layers = Layer.merge(
        PluginCatalog.layer.pipe(Layer.provide(ServerConfig.layerTest(source, environment))),
        NodeSqliteClient.layer({ filename: ":memory:" }),
      );
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, deleted_at TEXT)`;
        yield* sql`INSERT INTO projection_projects VALUES (${projectId}, NULL)`;
        yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT, deleted_at TEXT)`;
        yield* sql`CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, run_id TEXT PRIMARY KEY, ordinal INTEGER, status TEXT, completed_at TEXT)`;
        yield* sql`CREATE TABLE orchestration_v2_projection_turn_items (run_id TEXT, ordinal INTEGER, type TEXT, payload_json TEXT, turn_item_id TEXT, thread_id TEXT, status TEXT, updated_at TEXT)`;
        yield* migratePluginDocuments;
        const plugins = yield* PluginCatalog.PluginCatalog;
        yield* plugins.install({ source: "local", directory: source }, localScopes);
        yield* plugins.setEnabled({ id: manifest.id, enabled: true }, maintainScopes);
        const save = {
          ...target,
          command: {
            kind: "save",
            revision: null,
            id: documentId,
            values: { title: "Write tests" },
          },
        } satisfies PluginCollectionMutation;

        const first = yield* plugins
          .collectionSubscribe(target, "session-b")
          .pipe(Stream.take(1), Stream.runCollect);
        assert.deepEqual(first, [{ documents: [] }]);
        const subscribed = yield* Deferred.make<void>();
        const observer = yield* plugins.collectionSubscribe(target, "session-b").pipe(
          Stream.tap(() => Deferred.succeed(subscribed, undefined)),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* Deferred.await(subscribed);
        yield* plugins.collectionMutate(save, "session-a");
        const snapshots = yield* Fiber.join(observer);
        assert.deepEqual(
          snapshots.map(({ documents }) => documents.map(({ revision }) => revision)),
          [[], [1]],
        );
        yield* plugins.collectionMutate(save, "session-a");

        const edited = {
          ...save,
          command: {
            ...save.command,
            kind: "save",
            revision: 1,
            values: { title: "Review tests" },
          },
        } as const;
        const racing = yield* Effect.all(
          [
            plugins.collectionMutate(edited, "session-a").pipe(Effect.result),
            plugins.collectionMutate(edited, "session-b").pipe(Effect.result),
          ],
          { concurrency: 2 },
        );
        assert.deepEqual(racing.map(({ _tag }) => _tag).sort(), ["Failure", "Success"]);

        const privateTarget = { ...target, collectionId: "briefings" };
        yield* plugins.collectionMutate({ ...save, ...privateTarget }, "session-a");
        const privateEntries = yield* plugins
          .collectionSubscribe(privateTarget, "session-b")
          .pipe(Stream.take(1), Stream.runCollect);
        assert.deepEqual(privateEntries, [{ documents: [] }]);
        const ownEntries = yield* plugins
          .collectionSubscribe(privateTarget, "session-a")
          .pipe(Stream.take(1), Stream.runCollect);
        assert.strictEqual(ownEntries[0]?.documents[0]?.id, documentId);

        assert.include(
          yield* plugins
            .collectionMutate(
              { ...save, scope: { kind: "project", projectId: ProjectId.make("missing") } },
              "session-a",
            )
            .pipe(Effect.flip),
          { reason: "scope" },
        );
        assert.include(
          yield* plugins
            .collectionMutate(
              {
                ...save,
                command: {
                  ...save.command,
                  kind: "save",
                  revision: null,
                  values: { rogue: "value" },
                },
              },
              "session-a",
            )
            .pipe(Effect.flip),
          { reason: "invalid-values" },
        );
        const runId = RunId.make("completed-1");
        const threadId = ThreadId.make("thread");
        const stamped = "2026-12-01T00:00:00.000Z";
        const inbox = { ...target, collectionId: "results" };
        yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES (${threadId}, ${projectId}, 'Review', NULL)`;
        yield* sql`INSERT INTO orchestration_v2_projection_runs VALUES (${threadId}, ${runId}, 1, 'completed', ${stamped})`;
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items VALUES (${runId}, 1, 'assistant_message', '{"text":"Ready to review"}', 'message-1', ${threadId}, 'completed', ${stamped})`;
        const archive = {
          ...inbox,
          command: { kind: "inbox-status", threadId, runId, status: "Archived" },
        } as const;
        yield* plugins.collectionMutate(archive, "session-a");
        const [archived, unread] = yield* Effect.all([
          plugins.collectionRead(inbox, "session-a"),
          plugins.collectionRead(inbox, "session-b"),
        ]);
        assert.include(archived.inbox?.[0], { status: "Archived", summary: "Ready to review" });
        assert.include(unread.inbox?.[0], { status: "Unread", runId });
        const secondRun = RunId.make("completed-2");
        yield* sql`INSERT INTO orchestration_v2_projection_runs VALUES (${threadId}, ${secondRun}, 2, 'completed', ${stamped})`;
        const latest = yield* plugins.collectionRead(inbox, "session-a");
        assert.lengthOf(latest.inbox ?? [], 1);
        assert.include(latest.inbox?.[0], { status: "Unread", runId: secondRun });
        assert.include(yield* plugins.collectionMutate(archive, "session-a").pipe(Effect.flip), {
          reason: "conflict",
        });

        const checkIns = { ...target, collectionId: "check-ins" };
        yield* plugins.collectionMutate(
          { ...save, ...checkIns },
          "session-a",
          false,
          Effect.succeed("Alice"),
        );
        const teammate = yield* plugins.collectionRead(checkIns, "session-b");
        assert.include(teammate.documents[0], { author: "Alice", editable: false });
        assert.include(
          yield* plugins
            .collectionMutate({ ...edited, ...checkIns }, "session-b")
            .pipe(Effect.flip),
          { reason: "conflict" },
        );
        assert.include(
          yield* plugins.collectionRead(privateTarget, "session-a", true).pipe(Effect.flip),
          { reason: "unavailable" },
        );
        yield* plugins.install({ source: "catalog", id: "task-goal-tools" }, maintainScopes);
        yield* plugins.setEnabled({ id: "task-goal-tools", enabled: true }, maintainScopes);
        const goalTarget = {
          pluginId: "task-goal-tools",
          collectionId: "entries",
          scope: { kind: "thread", threadId },
        } as const;
        yield* plugins.collectionMutate(
          {
            ...save,
            ...goalTarget,
            command: {
              kind: "save",
              id: documentId,
              revision: null,
              values: { title: "Verify collection", status: "Active", criteria: "Tests pass" },
            },
          },
          "",
          true,
        );
        const goals = yield* plugins.collectionRead(goalTarget, "", true);
        assert.strictEqual(goals.documents[0]?.values.status, "Active");
        assert.strictEqual(goals.definition?.agentWritable, true);

        yield* plugins.install({ source: "catalog", id: "agent-qa-evidence" }, maintainScopes);
        yield* plugins.setEnabled({ id: "agent-qa-evidence", enabled: true }, maintainScopes);
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items VALUES
          (${runId}, 2, 'command_execution', '{"input":"pnpm test","exitCode":1,"output":"Tests: 1 failed, 3 passed"}', 'test-item', ${threadId}, 'completed', ${stamped}),
          (${runId}, 3, 'command_execution', '{"input":"git status","exitCode":0}', 'non-test-item', ${threadId}, 'completed', ${stamped})`;
        const evidence = yield* plugins.collectionRead(
          { ...goalTarget, pluginId: "agent-qa-evidence" },
          "session-a",
        );
        assert.deepEqual(
          evidence.qa?.map(({ itemId, outcome }) => ({ itemId, outcome })),
          [{ itemId: "test-item", outcome: "failed" }],
        );

        const viewing = yield* Deferred.make<void>();
        const options = {
          actorLabel: Effect.succeed("Alice"),
          finishedRuns: Effect.succeed(Stream.empty),
        };
        const alice = yield* plugins.collectionSubscribe(checkIns, "session-a", options).pipe(
          Stream.tap(() => Deferred.succeed(viewing, undefined)),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* Deferred.await(viewing);
        const bob = () =>
          plugins
            .collectionSubscribe(checkIns, "session-b", {
              ...options,
              actorLabel: Effect.succeed("Bob"),
            })
            .pipe(Stream.take(1), Stream.runCollect);
        assert.deepEqual((yield* bob())[0]?.viewers, ["Alice", "Bob"]);
        yield* Fiber.interrupt(alice);
        assert.deepEqual((yield* bob())[0]?.viewers, ["Bob"]);

        const open = yield* Deferred.make<void>();
        const live = yield* plugins.collectionSubscribe(target, "session-a").pipe(
          Stream.tap(() => Deferred.succeed(open, undefined)),
          Stream.runDrain,
          Effect.flip,
          Effect.forkScoped,
        );
        yield* Deferred.await(open);
        yield* plugins.setEnabled({ id: manifest.id, enabled: false }, maintainScopes);
        assert.include(yield* Fiber.join(live), { reason: "unavailable" });
        assert.include(yield* plugins.collectionMutate(save, "session-a").pipe(Effect.flip), {
          reason: "unavailable",
        });
        yield* plugins.setEnabled({ id: manifest.id, enabled: true }, maintainScopes);
        const restored = yield* plugins
          .collectionSubscribe(target, "session-a")
          .pipe(Stream.take(1), Stream.runCollect);
        assert.strictEqual(restored[0]?.documents[0]?.revision, 2);
      }).pipe(Effect.provide(layers));
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("copies local automation code and checks terminal scope before install and enable", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const source = yield* fs.makeTempDirectoryScoped();
    const environment = yield* fs.makeTempDirectoryScoped();
    yield* fs.writeFileString(
      path.join(source, PLUGIN_MANIFEST_FILENAME),
      JSON.stringify({
        ...manifest,
        contributes: {
          automation: [{ id: "worker", trigger: "milestones", entrypoint: "worker.mjs" }],
        },
      }),
    );
    const entrypoint = path.join(source, "worker.mjs");
    const contents = "export const worker = true;";
    yield* fs.writeFileString(entrypoint, contents);

    yield* Effect.gen(function* () {
      const plugins = yield* PluginCatalog.PluginCatalog;
      const local = { source: "local", directory: source } as const;
      const terminalScopes = [...localScopes, AuthTerminalOperateScope];
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const stored = path.join(stateDir, "plugin-automation", manifest.id, "worker.mjs");

      assert.include(yield* plugins.install(local, localScopes).pipe(Effect.flip), {
        requiredPermission: AuthTerminalOperateScope,
      });
      assert.isFalse(yield* fs.exists(stored));
      yield* plugins.install(local, terminalScopes);
      yield* fs.writeFileString(entrypoint, "changed after installation");
      assert.strictEqual(yield* fs.readFileString(stored), contents);
      assert.include(
        yield* plugins
          .setEnabled({ id: manifest.id, enabled: true }, maintainScopes)
          .pipe(Effect.flip),
        { requiredPermission: AuthTerminalOperateScope },
      );
      yield* plugins.setEnabled({ id: manifest.id, enabled: true }, terminalScopes);
      yield* plugins.remove({ id: manifest.id }, maintainScopes);
      assert.isFalse(yield* fs.exists(stored));
    }).pipe(
      Effect.provide(
        PluginCatalog.layer.pipe(Layer.provideMerge(ServerConfig.layerTest(source, environment))),
      ),
    );
  }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "syncs private drafts across enrolled devices and preserves the winner on stale writes",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const layers = Layer.merge(
        PluginCatalog.layer.pipe(Layer.provide(ServerConfig.layerTest(directory, directory))),
        NodeSqliteClient.layer({ filename: ":memory:" }),
      );
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const projectId = ProjectId.make("project");
        const threadId = ThreadId.make("thread");
        yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT, deleted_at TEXT)`;
        yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES (${threadId}, ${projectId}, NULL)`;
        yield* migratePluginComposerDrafts;

        const plugins = yield* PluginCatalog.PluginCatalog;
        const id = "composer-draft-sync";
        const scope = { key: "0889c584-f98e-4b14-b349-aa3aea3ccd54", projectId, threadId };
        const initial = { ...scope, revision: 0, text: "private draft" };
        const web = "browser-session-cookie";
        const mobile = "dpop-access-token";
        assert.include(yield* plugins.draftSync.save(initial, web).pipe(Effect.flip), {
          reason: "unavailable",
        });
        yield* plugins.install({ id, source: "catalog" }, maintainScopes);
        yield* plugins.setEnabled({ id, enabled: true }, maintainScopes);
        assert.include(
          yield* plugins.draftSync.save(initial, "bearer-access-token").pipe(Effect.flip),
          { reason: "unavailable" },
        );
        const ready = yield* Deferred.make<void>();
        const observer = yield* plugins.draftSync.subscribe(scope, mobile).pipe(
          Stream.tap(() => Deferred.succeed(ready, undefined)),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* Deferred.await(ready);
        const saved = yield* plugins.draftSync.save(initial, web);
        assert.deepEqual(saved, { revision: 1, text: "private draft" });
        assert.deepEqual(yield* Fiber.join(observer), [{ revision: 0, text: "" }, saved]);
        assert.deepEqual(
          yield* plugins.draftSync.save({ ...initial, text: "older edit" }, mobile),
          saved,
        );

        const differentOwner = yield* plugins.draftSync
          .subscribe(
            {
              ...scope,
              key: "83af1353-7974-482f-a992-89ad07afedd5",
            },
            mobile,
          )
          .pipe(Stream.take(1), Stream.runCollect);
        assert.deepEqual(differentOwner, [{ revision: 0, text: "" }]);
        assert.include(
          yield* plugins.draftSync
            .save({ ...initial, projectId: ProjectId.make("other") }, web)
            .pipe(Effect.flip),
          { reason: "thread" },
        );
        assert.deepEqual(
          yield* plugins.draftSync.save({ ...scope, revision: saved.revision, text: "" }, mobile),
          { revision: 2, text: "" },
        );
        yield* plugins.setEnabled({ id, enabled: false }, maintainScopes);
        assert.include(
          yield* plugins.draftSync
            .subscribe(scope, mobile)
            .pipe(Stream.take(1), Stream.runCollect, Effect.flip),
          { reason: "unavailable" },
        );
      }).pipe(Effect.provide(layers));
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("reads an enabled inference package and stops contacting it after disable", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const state = yield* fs.makeTempDirectoryScoped();
    const requests: string[] = [];
    const gateway = yield* Effect.acquireRelease(
      Effect.promise(async () => {
        const server = NodeHttp.createServer((request, response) => {
          requests.push(request.url ?? "");
          assert.equal(request.headers.authorization, "Bearer test-inference-token");
          response.setHeader("content-type", "application/json");
          response.end(
            JSON.stringify(
              request.url === "/model/v1/models"
                ? { data: [{ id: "local-model" }] }
                : {
                    servers: [{ id: "model", name: "Workstation", active: 1, queued: 2 }],
                    compute: [{ id: "model", cache: { reporting: true, cachedTokens: 42 } }],
                  },
            ),
          );
        });
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", () => {
            server.off("error", reject);
            resolve();
          });
        });
        return server;
      }),
      (server) =>
        Effect.sync(() => {
          server.close();
          server.closeAllConnections();
        }),
    );
    const address = gateway.address();
    if (!address || typeof address === "string") throw new Error("Missing gateway address");
    yield* Effect.gen(function* () {
      const catalog = yield* PluginCatalog.PluginCatalog;
      const pluginId = "local-inference";
      const read = PluginInference.read({ pluginId, endpointId: "gateway" });
      yield* catalog.install({ source: "catalog", id: pluginId }, providerScopes);
      yield* catalog.setEnabled({ id: pluginId, enabled: true }, providerScopes);
      assert.deepEqual(yield* read, {
        models: ["local-model"],
        servers: [{ id: "model", name: "Workstation", active: 1, queued: 2, cachedTokens: 42 }],
      });
      yield* catalog.setEnabled({ id: pluginId, enabled: false }, providerScopes);
      assert.equal((yield* Effect.flip(read)).reason, "disabled");
      assert.deepEqual(requests.sort(), ["/model/v1/models", "/status"]);
    }).pipe(
      Effect.provide(
        PluginCatalog.layer.pipe(
          Layer.provide(ServerConfig.layerTest(state, state)),
          Layer.provideMerge(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  T3_LOCAL_INFERENCE_URL: `http://127.0.0.1:${address.port}/model/v1`,
                  T3_LOCAL_INFERENCE_TOKEN: "test-inference-token",
                },
              }),
            ),
          ),
        ),
      ),
    );
  }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);
