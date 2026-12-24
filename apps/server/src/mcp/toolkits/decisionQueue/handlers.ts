import type { BoundaryPolicyScope } from "@t3tools/contracts/decisionQueue";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ProviderInstanceRegistry from "../../../provider/ProviderInstanceRegistry.ts";
import * as PolicyKernelService from "../../../t4/policy/PolicyKernelService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller } from "../../threadAccess.ts";
import { DecisionQueueToolkit } from "./tools.ts";

const mapKernelError = (error: PolicyKernelService.PolicyKernelError) => {
  switch (error._tag) {
    case "PolicyBlockedError":
      return new OrchestratorMcpFailure({ code: "capability_denied", message: error.message });
    case "PolicyValidationError":
    case "DecisionPayloadHashMismatchError":
      return new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });
    case "PolicyNotFoundError":
    case "DecisionNotFoundError":
      return new OrchestratorMcpFailure({ code: "task_not_found", message: error.message });
    case "DecisionNotPendingError":
    case "DecisionNotApprovedError":
    case "DecisionAlreadyExecutedError":
      return new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });
    case "DecisionQueueStorageError":
    case "DecisionQueueDecodeError":
      return new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });
  }
};

const resolveActorLabel = Effect.fn("mcp.decisionQueue.actorLabel")(function* (
  scope: McpInvocationContext.McpInvocationScope,
) {
  if (scope.thread === undefined) return scope.client?.label ?? "agent";
  const instanceId = scope.thread.providerInstanceId;
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const instance = (yield* registry.listInstances).find(
    (candidate) => candidate.instanceId === instanceId,
  );
  return instance?.displayName ?? instanceId;
});

const resolveScopedCompanyId = Effect.fn("mcp.decisionQueue.resolveScopedCompanyId")(function* (
  requestedCompanyId: string | undefined,
  requestedScope: BoundaryPolicyScope | undefined,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread === undefined) {
    return requestedCompanyId ?? null;
  }
  const caller = yield* loadCaller();
  const threadCompanyId = caller.caller?.projectId ?? null;
  if (requestedScope === "personal") {
    return null;
  }
  if (
    requestedCompanyId !== undefined &&
    threadCompanyId !== null &&
    requestedCompanyId !== threadCompanyId
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "A thread can only query or submit decisions for its own company.",
    });
  }
  return requestedCompanyId ?? threadCompanyId;
});

export const layer = McpToolAccess.toLayer(DecisionQueueToolkit, {
  t4_policy_check: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const companyId = yield* resolveScopedCompanyId(input.companyId, input.scope);
      const effectiveScope: BoundaryPolicyScope =
        input.scope ?? (companyId === null ? "personal" : "company");
      const kernel = yield* PolicyKernelService.PolicyKernelService;
      return yield* kernel
        .evaluateAction({
          scope: effectiveScope,
          companyId: effectiveScope === "personal" ? null : companyId,
          targetKind: input.targetKind,
          targetId: input.targetId,
          operation: input.operation ?? "write",
          involvesFileSharing: input.involvesFileSharing ?? false,
        })
        .pipe(Effect.mapError(mapKernelError));
    }),
  ),

  t4_decision_request: McpToolAccess.writesWithCapability((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const companyId = yield* resolveScopedCompanyId(input.companyId, undefined);
      const actorAgent = input.actorAgent ?? (yield* resolveActorLabel(scope));
      const kernel = yield* PolicyKernelService.PolicyKernelService;
      const decision = yield* kernel
        .enqueueDecision({
          kind: input.kind,
          companyId,
          actorAgent,
          sourceThreadId: scope.thread?.threadId ?? null,
          targetKind: input.targetKind,
          targetId: input.targetId,
          targetLabel: input.targetLabel,
          summary: input.summary,
          proposedAction: input.proposedAction,
          payloadPreview: input.payloadPreview,
          ...(input.payload === undefined ? {} : { payload: input.payload }),
          ...(input.privateContent === undefined ? {} : { privateContent: input.privateContent }),
          ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
        })
        .pipe(Effect.mapError(mapKernelError));
      return {
        id: decision.id,
        status: decision.status,
        payloadHash: decision.payloadHash,
        createdAt: decision.createdAt,
      };
    }),
  ),

  t4_decision_status: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const kernel = yield* PolicyKernelService.PolicyKernelService;
      const found = yield* kernel
        .getDecision({ decisionId: input.decisionId, viewerRole: "agent" })
        .pipe(Effect.mapError(mapKernelError));
      if (Option.isNone(found)) {
        return yield* new OrchestratorMcpFailure({
          code: "task_not_found",
          message: `Decision ${input.decisionId} was not found.`,
        });
      }
      const decision = found.value;
      if (scope.thread !== undefined) {
        if (decision.sourceThreadId !== scope.thread.threadId) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "A thread can only inspect decisions that it submitted.",
          });
        }
      } else {
        const expectedActor = input.actorAgent ?? scope.client?.label;
        if (expectedActor !== undefined && decision.actorAgent !== expectedActor) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "An agent can only inspect decisions that it submitted.",
          });
        }
      }
      return decision;
    }),
  ),
});
