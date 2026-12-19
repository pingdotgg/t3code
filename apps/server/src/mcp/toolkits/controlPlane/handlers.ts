import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as AgentProfileService from "../../../agentProfiles/AgentProfileService.ts";
import * as AttentionProjectionService from "../../../attention/AttentionProjectionService.ts";
import * as ThreadContinuityService from "../../../continuity/ThreadContinuityService.ts";
import * as McpApprovalService from "../../../mcpGovernance/McpApprovalService.ts";
import * as McpAuditStore from "../../../mcpGovernance/McpAuditStore.ts";
import * as AgentMemoryService from "../../../memory/AgentMemoryService.ts";
import * as ThreadSupervisorService from "../../../supervisor/ThreadSupervisorService.ts";
import * as TreeObservatoryService from "../../../usage/TreeObservatoryService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { requireOptionalService } from "../../threadAccess.ts";
import { ControlPlaneToolkit } from "./tools.ts";

const toMcpFailure = (error: { readonly _tag?: string; readonly message?: string }) =>
  new OrchestratorMcpFailure({
    code:
      error._tag === "AgentMemoryUntrustedWriteError" ||
      error._tag === "AgentMemorySecretRejectedError" ||
      error._tag === "AgentMemoryInvalidInputError" ||
      error._tag === "AgentMemoryNotFoundError"
        ? "invalid_request"
        : "orchestration_error",
    message: error.message ?? "Control plane operation failed.",
  });

export const layer = McpToolAccess.toLayer(ControlPlaneToolkit, {
  mn_tree_usage: McpToolAccess.reads((input) =>
    Effect.flatMap(TreeObservatoryService.TreeObservatoryService, (observatory) =>
      observatory.getTreeSummary(input.rootThreadId).pipe(Effect.mapError(toMcpFailure)),
    ),
  ),
  mn_agent_profiles: McpToolAccess.reads(() =>
    Effect.flatMap(AgentProfileService.AgentProfileService, (profiles) =>
      profiles.listProfiles().pipe(
        Effect.map((list) => ({
          profiles: [...list],
          providerGovernance: AgentProfileService.PROVIDER_GOVERNANCE_CAPABILITIES,
        })),
        Effect.mapError(toMcpFailure),
      ),
    ),
  ),
  mn_attention_list: McpToolAccess.reads((input) =>
    Effect.flatMap(AttentionProjectionService.AttentionProjectionService, (attention) =>
      attention
        .listAttentionItems(input.limit === undefined ? undefined : { limit: input.limit })
        .pipe(
          // Never expose human continuation pauseTokens or approval payloads over MCP.
          Effect.map((items) => ({
            items: items.map((item) => ({ ...item, actionPayloadJson: null })),
          })),
          Effect.mapError(toMcpFailure),
        ),
    ),
  ),
  mn_mcp_audit_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const audit = yield* McpAuditStore.McpAuditStore;
      // Thread callers can only inspect their own thread's audit trail.
      const effectiveThreadId = scope.thread?.threadId ?? input.threadId;
      return yield* audit
        .queryAudit({
          ...(effectiveThreadId === undefined ? {} : { threadId: effectiveThreadId }),
          ...(input.toolName === undefined ? {} : { toolName: input.toolName }),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
        })
        .pipe(
          Effect.map((records) => ({ records: [...records] })),
          Effect.mapError(toMcpFailure),
        );
    }),
  ),
  memory_find: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const memory = yield* AgentMemoryService.AgentMemoryService;
      // Derive visibility strictly from authenticated identity; unprofiled callers see shared notes only.
      const effectiveProfileId = scope.thread?.agentProfileId ?? null;
      return yield* memory
        .searchEntries({
          query: input.query,
          ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
          agentProfileId: effectiveProfileId,
          ...(input.includeRetracted === undefined
            ? {}
            : { includeRetracted: input.includeRetracted }),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
        })
        .pipe(
          Effect.map((entries) => ({ entries: [...entries] })),
          Effect.mapError(toMcpFailure),
        );
    }),
  ),
  memory_note: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const memory = yield* AgentMemoryService.AgentMemoryService;
      // MCP callers are always untrusted; server binds profile/thread provenance.
      return yield* memory
        .writeEntry({
          title: input.title,
          body: input.body,
          kind: input.kind ?? "fact",
          trust: "untrusted",
          ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
          ...(scope.thread?.agentProfileId === undefined
            ? {}
            : { agentProfileId: scope.thread.agentProfileId }),
          ...(scope.thread?.threadId === undefined
            ? {}
            : { sourceThreadId: scope.thread.threadId }),
          ...(input.shared === undefined ? {} : { sharedScope: input.shared }),
        })
        .pipe(Effect.mapError(toMcpFailure));
    }),
  ),
  memory_retract: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const memory = yield* AgentMemoryService.AgentMemoryService;
      return yield* memory
        .retractEntry(input.entryId, {
          forbidOwnerRetract: true,
          agentProfileId: scope.thread?.agentProfileId ?? null,
          sourceThreadId: scope.thread?.threadId ?? null,
        })
        .pipe(Effect.mapError(toMcpFailure));
    }),
  ),
  memory_restore: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const memory = yield* AgentMemoryService.AgentMemoryService;
      return yield* memory
        .restoreEntry(input.entryId, {
          forbidOwnerRestore: true,
          agentProfileId: scope.thread?.agentProfileId ?? null,
          sourceThreadId: scope.thread?.threadId ?? null,
        })
        .pipe(Effect.mapError(toMcpFailure));
    }),
  ),
  mn_supervisor_sweep: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      const supervisor = yield* requireOptionalService(
        ThreadSupervisorService.ThreadSupervisorService,
        "Thread supervisor",
      );
      return yield* supervisor
        .sweep({ dryRun: input.dryRun !== false })
        .pipe(Effect.mapError(toMcpFailure));
    }),
  ),
  mn_mcp_approvals_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const approvals = yield* requireOptionalService(
        McpApprovalService.McpApprovalService,
        "McpApprovalService",
      );
      return {
        approvals: [
          ...(yield* approvals
            .listPendingApprovals(input.limit)
            .pipe(Effect.mapError(toMcpFailure))),
        ],
      };
    }),
  ),
  mn_continuity_status: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const continuity = yield* requireOptionalService(
        ThreadContinuityService.ThreadContinuityService,
        "ThreadContinuityService",
      );
      // Thread callers inspect only their own continuity entry; never grant cross-thread authority.
      const effectiveThreadId = scope.thread?.threadId ?? input.threadId;
      return yield* continuity
        .getMcpStatus(effectiveThreadId === undefined ? undefined : { threadId: effectiveThreadId })
        .pipe(Effect.mapError(toMcpFailure));
    }),
  ),
});
