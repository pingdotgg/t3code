import { describe, expect, it } from "@effect/vitest";
import { AgentProfileId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as AgentProfileService from "../agentProfiles/AgentProfileService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpApprovalExecutor from "./McpApprovalExecutor.ts";
import * as McpApprovalService from "./McpApprovalService.ts";
import * as McpAuditStore from "./McpAuditStore.ts";
import * as McpPolicyService from "./McpPolicyService.ts";

function makeExecutorLayer(
  settings?: Parameters<typeof ServerSettings.ServerSettingsService.layerTest>[0],
) {
  const settingsLayer = ServerSettings.ServerSettingsService.layerTest(settings);
  const baseLayer = Layer.mergeAll(
    SqlitePersistence.layerMemory,
    settingsLayer,
    McpPolicyService.layer,
    AgentProfileService.layer.pipe(Layer.provide(settingsLayer)),
  );
  const governanceLayer = McpApprovalExecutor.layer.pipe(
    Layer.provideMerge(McpApprovalService.layer),
    Layer.provideMerge(McpAuditStore.layer),
    Layer.provideMerge(baseLayer),
  );
  return governanceLayer;
}

describe("McpApprovalExecutor", () => {
  it.effect("replays an approved tool with exact stored params and writes executed audit", () =>
    Effect.gen(function* () {
      const approvals = yield* McpApprovalService.McpApprovalService;
      const executor = yield* McpApprovalExecutor.McpApprovalExecutor;
      const auditStore = yield* McpAuditStore.McpAuditStore;

      const observed: Array<{ payload: unknown; threadId: ThreadId | undefined }> = [];
      yield* executor.registerTool("t3_worktree_delete", (payload, scope) =>
        Effect.sync(() => {
          observed.push({ payload, threadId: scope.thread?.threadId });
          return { ok: true };
        }),
      );

      const created = yield* approvals.createApprovalRequest({
        threadId: ThreadId.make("thread-replay-1"),
        agentProfileId: null,
        initiator: "user",
        toolName: "t3_worktree_delete",
        scopeKey: "mcp:t3_worktree_delete",
        params: { path: "/tmp/wt", force: false },
        why: "Remove merged feature worktree.",
        counterArgument: "Deleting a worktree removes untracked files inside it.",
      });
      yield* approvals.decideApproval({
        approvalId: created.approvalId,
        decision: "approve",
        note: "verified clean",
      });

      const executed = yield* executor.executeApproved(created.approvalId);
      expect(executed.approval.status).toBe("executed");
      expect(executed.approval.executedAt).not.toBeNull();
      expect(executed.toolResult).toEqual({ ok: true });
      expect(observed).toEqual([
        {
          payload: { path: "/tmp/wt", force: false },
          threadId: ThreadId.make("thread-replay-1"),
        },
      ]);

      const audits = yield* auditStore.queryAudit({ toolName: "t3_worktree_delete" });
      expect(audits.some((row) => row.outcome === "executed")).toBe(true);
    }).pipe(
      Effect.provide(
        makeExecutorLayer({
          mcpPolicy: {
            mode: "enforce",
            rules: [],
          },
        }),
      ),
    ),
  );

  it.effect("refuses replay at execution when live policy now denies the tool", () =>
    Effect.gen(function* () {
      const approvals = yield* McpApprovalService.McpApprovalService;
      const executor = yield* McpApprovalExecutor.McpApprovalExecutor;
      const settings = yield* ServerSettings.ServerSettingsService;

      let calls = 0;
      yield* executor.registerTool("t3_worktree_delete", () =>
        Effect.sync(() => {
          calls += 1;
          return { ok: true };
        }),
      );

      const created = yield* approvals.createApprovalRequest({
        threadId: ThreadId.make("thread-replay-2"),
        agentProfileId: null,
        initiator: "user",
        toolName: "t3_worktree_delete",
        scopeKey: "mcp:t3_worktree_delete",
        params: { path: "/tmp/wt" },
        why: "Delete stale worktree.",
        counterArgument: "Could discard local changes.",
      });
      yield* approvals.decideApproval({
        approvalId: created.approvalId,
        decision: "approve",
      });

      // Operator tightens live policy to deny before execution completes.
      yield* settings.updateSettings({
        mcpPolicy: {
          mode: "enforce",
          rules: [
            {
              id: "deny-worktree-delete",
              toolPattern: "t3_worktree_delete",
              effect: "deny",
            },
          ],
        },
      });

      const exit = yield* executor.executeApproved(created.approvalId).pipe(Effect.result);
      expect(exit._tag).toBe("Failure");
      expect(calls).toBe(0);

      const refreshed = yield* approvals.getApproval(created.approvalId);
      expect(refreshed?.status).toBe("refused_at_execution");
    }).pipe(
      Effect.provide(
        makeExecutorLayer({
          mcpPolicy: {
            mode: "enforce",
            rules: [],
          },
        }),
      ),
    ),
  );

  it.effect("refuses replay when agent profile does not permit the tool group", () =>
    Effect.gen(function* () {
      const approvals = yield* McpApprovalService.McpApprovalService;
      const executor = yield* McpApprovalExecutor.McpApprovalExecutor;

      let calls = 0;
      yield* executor.registerTool("t3_worktree_delete", () =>
        Effect.sync(() => {
          calls += 1;
          return { ok: true };
        }),
      );

      const created = yield* approvals.createApprovalRequest({
        threadId: ThreadId.make("thread-replay-3"),
        agentProfileId: AgentProfileId.make("explorer"),
        initiator: "delegated",
        toolName: "t3_worktree_delete",
        scopeKey: "mcp:t3_worktree_delete",
        params: { path: "/tmp/wt" },
        why: "Explorer requested worktree deletion.",
        counterArgument: "Explorer is read-only and must not delete worktrees.",
      });
      yield* approvals.decideApproval({
        approvalId: created.approvalId,
        decision: "approve",
      });

      const exit = yield* executor.executeApproved(created.approvalId).pipe(Effect.result);
      expect(exit._tag).toBe("Failure");
      expect(calls).toBe(0);

      const refreshed = yield* approvals.getApproval(created.approvalId);
      expect(refreshed?.status).toBe("refused_at_execution");
    }).pipe(
      Effect.provide(
        makeExecutorLayer({
          mcpPolicy: {
            mode: "enforce",
            rules: [],
          },
        }),
      ),
    ),
  );

  it.effect("fails closed when approval references an unknown or deleted agent profile", () =>
    Effect.gen(function* () {
      const approvals = yield* McpApprovalService.McpApprovalService;
      const executor = yield* McpApprovalExecutor.McpApprovalExecutor;

      let calls = 0;
      yield* executor.registerTool("t3_worktree_delete", () =>
        Effect.sync(() => {
          calls += 1;
          return { ok: true };
        }),
      );

      const created = yield* approvals.createApprovalRequest({
        threadId: ThreadId.make("thread-replay-4"),
        agentProfileId: AgentProfileId.make("deleted-profile-id"),
        initiator: "delegated",
        toolName: "t3_worktree_delete",
        scopeKey: "mcp:t3_worktree_delete",
        params: { path: "/tmp/wt" },
        why: "Deleted profile requested worktree deletion.",
        counterArgument: "Unknown profiles must fail closed.",
      });
      yield* approvals.decideApproval({
        approvalId: created.approvalId,
        decision: "approve",
      });

      const exit = yield* executor.executeApproved(created.approvalId).pipe(Effect.result);
      expect(exit._tag).toBe("Failure");
      expect(calls).toBe(0);

      const refreshed = yield* approvals.getApproval(created.approvalId);
      expect(refreshed?.status).toBe("refused_at_execution");
    }).pipe(
      Effect.provide(
        makeExecutorLayer({
          mcpPolicy: {
            mode: "enforce",
            rules: [],
          },
        }),
      ),
    ),
  );

  it.effect(
    "treats CallToolResult with isError=true as replay failure and records failed audit",
    () =>
      Effect.gen(function* () {
        const approvals = yield* McpApprovalService.McpApprovalService;
        const executor = yield* McpApprovalExecutor.McpApprovalExecutor;
        const auditStore = yield* McpAuditStore.McpAuditStore;

        yield* executor.registerTool("t3_worktree_delete", () =>
          Effect.succeed({
            isError: true,
            content: [{ type: "text", text: "parent_not_active" }],
          }),
        );

        const created = yield* approvals.createApprovalRequest({
          threadId: ThreadId.make("thread-replay-5"),
          agentProfileId: null,
          initiator: "user",
          toolName: "t3_worktree_delete",
          scopeKey: "mcp:t3_worktree_delete",
          params: { path: "/tmp/wt" },
          why: "Remove worktree.",
          counterArgument: "Worktree removal deletes local files.",
        });
        yield* approvals.decideApproval({
          approvalId: created.approvalId,
          decision: "approve",
        });

        const exit = yield* executor.executeApproved(created.approvalId).pipe(Effect.result);
        expect(exit._tag).toBe("Failure");

        const audits = yield* auditStore.queryAudit({ toolName: "t3_worktree_delete" });
        expect(
          audits.some((row) => row.outcome === "failed" && row.reason === "parent_not_active"),
        ).toBe(true);
      }).pipe(
        Effect.provide(
          makeExecutorLayer({
            mcpPolicy: {
              mode: "enforce",
              rules: [],
            },
          }),
        ),
      ),
  );

  it.effect("refuses replay for approvals without a bound thread (outside client)", () =>
    Effect.gen(function* () {
      const approvals = yield* McpApprovalService.McpApprovalService;
      const executor = yield* McpApprovalExecutor.McpApprovalExecutor;

      let calls = 0;
      yield* executor.registerTool("t3_worktree_delete", () =>
        Effect.sync(() => {
          calls += 1;
          return { ok: true };
        }),
      );

      const created = yield* approvals.createApprovalRequest({
        threadId: null,
        agentProfileId: null,
        initiator: "outside_client",
        toolName: "t3_worktree_delete",
        scopeKey: "mcp:t3_worktree_delete",
        params: { path: "/tmp/wt" },
        why: "Outside client asked to remove worktree.",
        counterArgument: "Outside client approvals lack a bound thread context.",
      });
      yield* approvals.decideApproval({
        approvalId: created.approvalId,
        decision: "approve",
      });

      const exit = yield* executor.executeApproved(created.approvalId).pipe(Effect.result);
      expect(exit._tag).toBe("Failure");
      expect(calls).toBe(0);

      const refreshed = yield* approvals.getApproval(created.approvalId);
      expect(refreshed?.status).toBe("refused_at_execution");
    }).pipe(
      Effect.provide(
        makeExecutorLayer({
          mcpPolicy: {
            mode: "enforce",
            rules: [],
          },
        }),
      ),
    ),
  );
});
