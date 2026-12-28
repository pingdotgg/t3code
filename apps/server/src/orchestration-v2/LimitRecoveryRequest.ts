import type { CommandId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2LimitRecovery } from "@t3tools/contracts/orchestrationV2";

export const LIMIT_RECOVERY_ARM_ID_PREFIX = "limit-arm:";
export const LIMIT_RECOVERY_RETRY_ARM_ID_PREFIX = "command:fixture:usage-limit-recovery:retry-arm:";
export const LIMIT_RECOVERY_RECONCILE_ID_PREFIX = "command:runtime-reconcile:";
export const LIMIT_RECOVERY_RESUME_ID_PREFIX = "limit-resume:";

export function limitRecoveryRequestedBy(
  recovery: Pick<OrchestrationV2LimitRecovery, "requestedBy" | "requestId">,
): "scheduler" | "explicit" {
  if (recovery.requestedBy !== undefined) return recovery.requestedBy;
  const { requestId = "" } = recovery;
  // Legacy requests without an ID were eligible. Scheduler arms always carried an ID.
  // A legacy internal rekey without recorded intent must not opt a workflow into recovery.
  return requestId.startsWith(LIMIT_RECOVERY_ARM_ID_PREFIX) ||
    requestId.startsWith(LIMIT_RECOVERY_RETRY_ARM_ID_PREFIX) ||
    requestId.startsWith(LIMIT_RECOVERY_RECONCILE_ID_PREFIX) ||
    requestId.startsWith(LIMIT_RECOVERY_RESUME_ID_PREFIX)
    ? "scheduler"
    : "explicit";
}

export function rekeyLimitRecoveryRequest(
  recovery: OrchestrationV2LimitRecovery,
  requestId: CommandId,
  workflowStep: boolean | undefined,
): OrchestrationV2LimitRecovery {
  return {
    ...recovery,
    ...(workflowStep === true ? { requestedBy: limitRecoveryRequestedBy(recovery) } : {}),
    requestId,
  };
}
