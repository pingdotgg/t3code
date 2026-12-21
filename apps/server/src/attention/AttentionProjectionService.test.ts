import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as AttentionProjectionService from "./AttentionProjectionService.ts";

const layer = AttentionProjectionService.layer.pipe(Layer.provideMerge(Sqlite.layerMemory));
const encodeJsonUnknown = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJsonRecord = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const seedThread = Effect.fnUntraced(function* (input: {
  readonly threadId: string;
  readonly projectId?: string;
  readonly title: string;
  readonly rootThreadId: string;
  readonly parentThreadId?: string | null;
  readonly relationshipToParent?: string | null;
  readonly createdAt: string;
  readonly archivedAt?: string | null;
  readonly deletedAt?: string | null;
}) {
  const sql = yield* SqlClient.SqlClient;
  const payload = encodeJsonUnknown({
    id: input.threadId,
    lineage: {
      rootThreadId: input.rootThreadId,
      parentThreadId: input.parentThreadId ?? null,
      relationshipToParent: input.relationshipToParent ?? null,
    },
  });
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id,
      project_id,
      title,
      default_provider,
      runtime_mode,
      interaction_mode,
      created_at,
      updated_at,
      archived_at,
      deleted_at,
      payload_json
    ) VALUES (
      ${input.threadId},
      ${input.projectId ?? "proj:1"},
      ${input.title},
      'codex',
      'full-access',
      'default',
      ${input.createdAt},
      ${input.createdAt},
      ${input.archivedAt ?? null},
      ${input.deletedAt ?? null},
      ${payload}
    )
  `;
});

const seedRun = Effect.fnUntraced(function* (input: {
  readonly runId: string;
  readonly threadId: string;
  readonly ordinal: number;
  readonly status: string;
  readonly requestedAt: string;
  readonly completedAt?: string | null;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_runs (
      run_id,
      thread_id,
      ordinal,
      provider,
      status,
      requested_at,
      completed_at,
      payload_json
    ) VALUES (
      ${input.runId},
      ${input.threadId},
      ${input.ordinal},
      'codex',
      ${input.status},
      ${input.requestedAt},
      ${input.completedAt ?? null},
      ${encodeJsonUnknown({ id: input.runId, status: input.status })}
    )
  `;
});

describe("AttentionProjectionService", () => {
  it.effect(
    "keeps pending decisions ahead of pauses and recent failures before applying the limit",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const attention = yield* AttentionProjectionService.AttentionProjectionService;

        const rootId = "thread:root-1";
        const subagentId = "thread:subagent-leaf-failed";

        yield* seedThread({
          threadId: rootId,
          title: "Root Coordinator",
          rootThreadId: rootId,
          createdAt: "2026-11-28T10:00:00.000Z",
        });

        // Finished/idle leaf subagent thread (the exact kind ShellStream drops).
        yield* seedThread({
          threadId: subagentId,
          title: "Leaf Verification Subagent",
          rootThreadId: rootId,
          parentThreadId: rootId,
          relationshipToParent: "subagent",
          createdAt: "2026-11-28T10:01:00.000Z",
        });
        yield* seedRun({
          runId: "run:subagent-failed-1",
          threadId: subagentId,
          ordinal: 1,
          status: "failed",
          requestedAt: "2026-11-28T10:01:05.000Z",
          completedAt: "2026-11-28T10:02:00.000Z",
        });
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id,
            thread_id,
            run_id,
            node_id,
            ordinal,
            type,
            status,
            updated_at,
            payload_json
          ) VALUES (
            'item:err-1',
            ${subagentId},
            'run:subagent-failed-1',
            'node:1',
            1,
            'error',
            'failed',
            '2026-11-28T10:02:00.000Z',
            ${encodeJsonUnknown({
              type: "error",
              failure: {
                class: "provider_error",
                code: "context_length_exceeded",
                message: "Subagent exceeded context window",
              },
            })}
          )
        `;

        // Pending user_input runtime request on root thread.
        yield* sql`
          INSERT INTO orchestration_v2_projection_runtime_requests (
            runtime_request_id,
            thread_id,
            node_id,
            kind,
            status,
            created_at,
            payload_json
          ) VALUES (
            'req:user-input-1',
            ${rootId},
            'node:root-1',
            'user_input',
            'pending',
            '2026-11-28T10:03:00.000Z',
            '{}'
          )
        `;

        // Pending MCP approval tied to subagent thread (resolves rootThreadId to rootId).
        yield* sql`
          INSERT INTO mcp_approvals (
            approval_id,
            thread_id,
            agent_profile_id,
            initiator,
            tool_name,
            scope_key,
            action_hash,
            canonical_params_json,
            redacted_args_preview,
            why,
            counter_argument,
            matched_rule_id,
            status,
            created_at,
            expires_at
          ) VALUES (
            'appr:1',
            ${subagentId},
            'profile:ops',
            'delegated',
            'pull_request_merge',
            'repo:t3code',
            'hash-1',
            '{"pr":42}',
            '{"pr":42}',
            'Checks are green and ready to merge',
            'Merging writes directly to main branch',
            'rule:merge-ask',
            'pending',
            '2026-11-28T10:04:00.000Z',
            '2026-11-28T11:04:00.000Z'
          )
        `;

        // Paused stretch budget with pauseToken.
        yield* sql`
          INSERT INTO orchestration_v2_stretch_budgets (
            stretch_id,
            root_thread_id,
            initiator,
            paused_at,
            pause_reason,
            pause_token,
            created_at,
            updated_at
          ) VALUES (
            'stretch:1',
            ${rootId},
            'user',
            '2026-11-28T10:05:00.000Z',
            'Unattended run cap reached (10/10)',
            'pause-tok-cas-999',
            '2026-11-28T10:00:00.000Z',
            '2026-11-28T10:05:00.000Z'
          )
        `;

        // Auto-disabled scheduled task with last_run_error.
        yield* sql`
          INSERT INTO scheduled_tasks (
            task_id,
            title,
            prompt,
            enabled,
            schedule_json,
            project_id,
            thread_id,
            workspace_strategy_json,
            model_selection_json,
            runtime_mode,
            interaction_mode,
            created_by,
            creation_source,
            created_at,
            updated_at,
            last_run_at,
            last_run_status,
            last_run_error,
            run_count
          ) VALUES (
            'sched:1',
            'Nightly Regression Sweep',
            'Run smoke tests',
            0,
            '{"kind":"cron","expression":"0 3 * * *"}',
            'proj:1',
            ${rootId},
            '{"kind":"default"}',
            '{"provider":"codex"}',
            'full-access',
            'default',
            'user',
            'ui',
            '2026-11-28T09:00:00.000Z',
            '2026-11-28T10:06:00.000Z',
            '2026-11-28T10:06:00.000Z',
            'failed',
            '[auto-disabled] Auto-disabled after 10 consecutive failures',
            10
          )
        `;

        const limited = yield* attention.listAttentionItems({ limit: 2 });
        assert.deepStrictEqual(
          limited.map((item) => item.kind),
          ["pending_user_input", "pending_mcp_approval"],
        );
        const items = yield* attention.listAttentionItems();

        assert.strictEqual(items.length, 5);
        assert.deepStrictEqual(
          items.map((item) => item.kind),
          [
            "pending_user_input",
            "pending_mcp_approval",
            "stretch_paused",
            "schedule_auto_disabled",
            "failed_subagent",
          ],
        );

        for (const item of items) {
          assert.strictEqual(item.rootThreadId, ThreadId.make(rootId));
        }

        const stretchItem = items.find((item) => item.kind === "stretch_paused");
        assert.isDefined(stretchItem);
        const stretchPayload = decodeJsonRecord(stretchItem.actionPayloadJson ?? "{}");
        assert.strictEqual(stretchPayload.pauseToken, "pause-tok-cas-999");

        const failedSubagentItem = items.find((item) => item.kind === "failed_subagent");
        assert.isDefined(failedSubagentItem);
        assert.strictEqual(failedSubagentItem.threadId, ThreadId.make(subagentId));
        assert.strictEqual(failedSubagentItem.severity, "danger");
        assert.include(failedSubagentItem.detail, "provider_error");
        assert.include(failedSubagentItem.detail, "context_length_exceeded");
        yield* sql`UPDATE mcp_approvals SET expires_at = '1970-01-01T00:00:00.000Z'`;
        const afterExpiry = yield* attention.listAttentionItems();
        assert.isFalse(afterExpiry.some((item) => item.kind === "pending_mcp_approval"));
        const failedPayload = decodeJsonRecord(failedSubagentItem.actionPayloadJson ?? "{}");
        assert.strictEqual(failedPayload.failureClass, "provider_error");
        assert.strictEqual(failedPayload.failureCode, "context_length_exceeded");
      }).pipe(Effect.provide(layer)),
  );

  it.effect("excludes resolved, archived, deleted, non-subagent, and recovered records", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const attention = yield* AttentionProjectionService.AttentionProjectionService;

      // Root failed thread (not a subagent) -> excluded from failed_subagent.
      yield* seedThread({
        threadId: "thread:root-failed",
        title: "Root Failed",
        rootThreadId: "thread:root-failed",
        createdAt: "2026-11-28T10:00:00.000Z",
      });
      yield* seedRun({
        runId: "run:root-failed",
        threadId: "thread:root-failed",
        ordinal: 1,
        status: "failed",
        requestedAt: "2026-11-28T10:00:01.000Z",
        completedAt: "2026-11-28T10:00:10.000Z",
      });

      // Archived failed subagent -> excluded.
      yield* seedThread({
        threadId: "thread:sub-archived",
        title: "Archived Sub",
        rootThreadId: "thread:root-failed",
        parentThreadId: "thread:root-failed",
        relationshipToParent: "subagent",
        createdAt: "2026-11-28T10:00:00.000Z",
        archivedAt: "2026-11-28T10:05:00.000Z",
      });
      yield* seedRun({
        runId: "run:sub-archived",
        threadId: "thread:sub-archived",
        ordinal: 1,
        status: "failed",
        requestedAt: "2026-11-28T10:00:01.000Z",
        completedAt: "2026-11-28T10:00:10.000Z",
      });

      // Subagent whose earlier run failed but latest run completed -> excluded.
      yield* seedThread({
        threadId: "thread:sub-recovered",
        title: "Recovered Sub",
        rootThreadId: "thread:root-failed",
        parentThreadId: "thread:root-failed",
        relationshipToParent: "subagent",
        createdAt: "2026-11-28T10:00:00.000Z",
      });
      yield* seedRun({
        runId: "run:sub-recovered-1",
        threadId: "thread:sub-recovered",
        ordinal: 1,
        status: "failed",
        requestedAt: "2026-11-28T10:00:01.000Z",
        completedAt: "2026-11-28T10:00:10.000Z",
      });
      yield* seedRun({
        runId: "run:sub-recovered-2",
        threadId: "thread:sub-recovered",
        ordinal: 2,
        status: "completed",
        requestedAt: "2026-11-28T10:01:00.000Z",
        completedAt: "2026-11-28T10:01:20.000Z",
      });

      // Resolved runtime request, approved MCP approval, unpaused stretch, manually disabled task without error.
      yield* sql`
        INSERT INTO orchestration_v2_projection_runtime_requests (
          runtime_request_id, thread_id, node_id, kind, status, created_at, resolved_at, payload_json
        ) VALUES (
          'req:resolved', 'thread:root-failed', 'node:1', 'user_input', 'resolved',
          '2026-11-28T10:00:00.000Z', '2026-11-28T10:01:00.000Z', '{}'
        )
      `;
      yield* sql`
        INSERT INTO mcp_approvals (
          approval_id, thread_id, initiator, tool_name, scope_key, action_hash,
          canonical_params_json, redacted_args_preview, why, counter_argument,
          status, created_at, expires_at
        ) VALUES (
          'appr:approved', 'thread:root-failed', 'user', 'git_push', 'repo:1', 'h2',
          '{}', '{}', 'push branch', 'updates remote', 'approved',
          '2026-11-28T10:00:00.000Z', '2026-11-28T11:00:00.000Z'
        )
      `;
      yield* sql`
        INSERT INTO orchestration_v2_stretch_budgets (
          stretch_id, root_thread_id, initiator, paused_at, created_at, updated_at
        ) VALUES (
          'stretch:active', 'thread:root-failed', 'user', NULL,
          '2026-11-28T10:00:00.000Z', '2026-11-28T10:00:00.000Z'
        )
      `;
      yield* sql`
        INSERT INTO scheduled_tasks (
          task_id, title, prompt, enabled, schedule_json, project_id,
          workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
          created_by, creation_source, created_at, updated_at, last_run_status, last_run_error, run_count
        ) VALUES (
          'sched:manual-off', 'Manual Off', 'noop', 0, '{}', 'proj:1',
          '{}', '{}', 'full-access', 'default', 'user', 'ui',
          '2026-11-28T10:00:00.000Z', '2026-11-28T10:00:00.000Z', 'idle', NULL, 0
        )
      `;

      const items = yield* attention.listAttentionItems();
      assert.strictEqual(items.length, 0);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("enforces default limit (50), explicit limit, and hard max limit (100)", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const attention = yield* AttentionProjectionService.AttentionProjectionService;

      for (let i = 0; i < 115; i += 1) {
        const second = String(i % 60).padStart(2, "0");
        const minute = String(Math.floor(i / 60)).padStart(2, "0");
        const createdAt = `2026-11-28T10:${minute}:${second}.000Z`;
        yield* sql`
          INSERT INTO orchestration_v2_stretch_budgets (
            stretch_id,
            root_thread_id,
            initiator,
            paused_at,
            pause_reason,
            pause_token,
            created_at,
            updated_at
          ) VALUES (
            ${`stretch:${String(i).padStart(3, "0")}`},
            'thread:root-limit',
            'user',
            ${createdAt},
            'Budget paused',
            ${`tok-${i}`},
            ${createdAt},
            ${createdAt}
          )
        `;
      }

      const defaultItems = yield* attention.listAttentionItems();
      assert.strictEqual(defaultItems.length, 50);
      assert.strictEqual(defaultItems[0]?.id, "stretch-paused:stretch:114");

      const topThree = yield* attention.listAttentionItems({ limit: 3 });
      assert.strictEqual(topThree.length, 3);
      assert.deepStrictEqual(
        topThree.map((item) => item.id),
        ["stretch-paused:stretch:114", "stretch-paused:stretch:113", "stretch-paused:stretch:112"],
      );

      const clampedMax = yield* attention.listAttentionItems({ limit: 500 });
      assert.strictEqual(clampedMax.length, 100);
    }).pipe(Effect.provide(layer)),
  );
});
