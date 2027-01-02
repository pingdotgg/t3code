// oxlint-disable effecttsgo/node-builtin-import -- test fixtures use real files for archive worktrees and attachments.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { EventId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  createBundle,
  deleteThreadLocalData,
  extractBundle,
  restoreThreadLocalData,
} from "./RemoteArchiveBundle.ts";

const tempDir = (prefix: string) =>
  Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix))).pipe(
    Effect.map((dir) => ({
      dir,
      cleanup: Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
    })),
  );

it.layer(SqlitePersistence.layerMemory)("RemoteArchiveBundle", (it) => {
  it.effect("moves thread rows, attachments, provider logs and its worktree into the bundle", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const workspace = yield* tempDir("t3-remote-archive-workspace-");
      const attachmentsDir = NodePath.join(workspace.dir, "attachments");
      const providerLogsDir = NodePath.join(workspace.dir, "provider-logs");
      const workDir = NodePath.join(workspace.dir, "work");
      const worktreePath = NodePath.join(workspace.dir, "worktree");
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(attachmentsDir, { recursive: true });
        await NodeFSP.mkdir(providerLogsDir, { recursive: true });
        await NodeFSP.mkdir(NodePath.join(worktreePath, "src"), { recursive: true });
        await NodeFSP.writeFile(NodePath.join(worktreePath, "src", "note.txt"), "worktree state");
        await NodeFSP.writeFile(NodePath.join(worktreePath, ".git"), "gitdir: /tmp/fake");
        await NodeFSP.writeFile(
          NodePath.join(
            attachmentsDir,
            "thread-remote-test-11111111-1111-1111-1111-111111111111.txt",
          ),
          "attachment",
        );
        await NodeFSP.writeFile(
          NodePath.join(providerLogsDir, "events.thread-remote-test.log"),
          '{"event":"provider"}\n',
        );
      });

      const threadId = ThreadId.make("thread:remote-test");
      const projectId = ProjectId.make("project:remote-test");
      const now = DateTime.makeUnsafe("2026-01-05T00:00:00.000Z");
      const nowIso = DateTime.formatIso(now);
      const thread = {
        id: threadId,
        projectId,
        title: "Remote test thread",
        archivedAt: now,
        worktreePath,
      } as unknown as OrchestrationV2AppThread;

      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, archived_at, payload_json
        ) VALUES (
          ${threadId}, ${projectId}, ${thread.title}, 'codex', 'full-access', 'default',
          ${nowIso}, ${nowIso}, ${nowIso}, ${"{}"}
        )
      `;
      yield* sql`
        INSERT INTO scheduled_tasks (
          task_id, title, prompt, enabled, schedule_json, project_id, thread_id,
          workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
          created_by, creation_source, created_at, updated_at, last_run_status, run_count
        ) VALUES (
          'task:remote-test', 'Daily', 'Prompt', 1, '{}', ${projectId}, ${threadId},
          '{}', '{}', 'full-access', 'default', 'user', 'user', ${nowIso}, ${nowIso}, 'idle', 0
        )
      `;
      yield* sql`
        INSERT INTO home_widgets (
          widget_id, title, elements_json, thread_id, created_at, updated_at
        ) VALUES ('widget:remote-test', 'Widget', '[]', ${threadId}, ${nowIso}, ${nowIso})
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_item_counts (thread_id, run_key, item_count)
        VALUES (${threadId}, '', 1)
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json
        ) VALUES (
          ${MessageId.make("message:remote-test")}, ${threadId}, 'user', 0,
          ${nowIso}, ${nowIso}, ${'{"text":"hello"}'}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${EventId.make("event:remote-test")}, 'thread', ${threadId}, 1, 'thread.archived',
          ${nowIso}, 'server', ${'{"id":"thread:remote-test"}'}, '{}', 2
        )
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${EventId.make("event:remote-other")}, 'thread', ${ThreadId.make("thread:other")}, 1,
          'thread.archived', ${nowIso}, 'server', ${'{"id":"thread:other"}'}, '{}', 2
        )
      `;

      const created = yield* createBundle({
        sql,
        thread,
        workDir,
        attachmentsDir,
        providerLogsDir,
        includeWorktree: true,
      });
      assert.equal(created.manifest.threadId, threadId);
      assert.equal(created.manifest.attachments.length, 1);
      assert.equal(created.manifest.providerLogs.length, 1);
      assert.equal(created.manifest.worktree?.included, true);
      assert.ok(created.sizeBytes > 0);
      assert.match(created.checksum, /^[0-9a-f]{64}$/);
      const bundledTables = new Set(created.data.tables.map((table) => table.name));
      assert.isFalse(bundledTables.has("scheduled_tasks"));
      assert.isFalse(bundledTables.has("home_widgets"));
      assert.isFalse(bundledTables.has("orchestration_v2_projection_turn_item_counts"));
      assert.isFalse(bundledTables.has("orchestration_v2_projection_thread_item_counts"));

      yield* deleteThreadLocalData({
        sql,
        manifest: created.manifest,
        data: created.data,
        attachmentsDir,
        providerLogsDir,
      });

      const messagesAfter = yield* sql`
        SELECT message_id FROM orchestration_v2_projection_messages WHERE thread_id = ${threadId}
      `;
      assert.equal(messagesAfter.length, 0);
      const eventsAfter = yield* sql`
        SELECT event_id FROM orchestration_events WHERE stream_id = ${threadId}
      `;
      assert.equal(eventsAfter.length, 0);
      const otherEvents = yield* sql`
        SELECT event_id FROM orchestration_events WHERE stream_id = ${"thread:other"}
      `;
      assert.equal(otherEvents.length, 1);
      const tasksAfter = yield* sql`
        SELECT task_id FROM scheduled_tasks WHERE thread_id = ${threadId}
      `;
      assert.equal(tasksAfter.length, 1);
      const widgetsAfter = yield* sql`
        SELECT widget_id FROM home_widgets WHERE thread_id = ${threadId}
      `;
      assert.equal(widgetsAfter.length, 1);
      const attachmentsAfter = yield* Effect.promise(() => NodeFSP.readdir(attachmentsDir));
      assert.deepStrictEqual(attachmentsAfter, []);
      const logsAfter = yield* Effect.promise(() => NodeFSP.readdir(providerLogsDir));
      assert.deepStrictEqual(logsAfter, []);
      assert.isFalse(
        yield* Effect.promise(() =>
          NodeFSP.stat(worktreePath).then(
            () => true,
            () => false,
          ),
        ),
      );

      const extractDir = NodePath.join(workDir, "restore");
      const extracted = yield* extractBundle({
        bundlePath: created.bundlePath,
        workDir: extractDir,
        threadId,
      });
      yield* restoreThreadLocalData({
        sql,
        extracted,
        attachmentsDir,
        providerLogsDir,
      });

      const messagesRestored = yield* sql`
        SELECT message_id FROM orchestration_v2_projection_messages WHERE thread_id = ${threadId}
      `;
      assert.equal(messagesRestored.length, 1);
      const eventsRestored = yield* sql`
        SELECT event_id FROM orchestration_events WHERE stream_id = ${threadId}
      `;
      assert.equal(eventsRestored.length, 1);
      assert.deepStrictEqual(yield* Effect.promise(() => NodeFSP.readdir(attachmentsDir)), [
        "thread-remote-test-11111111-1111-1111-1111-111111111111.txt",
      ]);
      assert.deepStrictEqual(yield* Effect.promise(() => NodeFSP.readdir(providerLogsDir)), [
        "events.thread-remote-test.log",
      ]);
      assert.equal(
        yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(worktreePath, "src", "note.txt"), "utf8"),
        ),
        "worktree state",
      );
      yield* workspace.cleanup;
      yield* Effect.promise(() =>
        NodeFSP.rm(workDir, { recursive: true, force: true }).catch(() => undefined),
      );
    }),
  );
});
