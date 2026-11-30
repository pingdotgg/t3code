import {
  DEFAULT_AGENT_SAFETY_CONFIG,
  type AgentSafetyConfig,
  type ScheduledTaskSchedule,
} from "@t3tools/contracts";

export type RoutineGuardViolation =
  | {
      readonly code: "agent_interval_below_floor";
      readonly minIntervalMs: number;
      readonly requestedMs: number;
    }
  | {
      readonly code: "max_enabled_reached";
      readonly maxEnabled: number;
      readonly currentEnabled: number;
    };

/**
 * Enforces OpenBot / agentes.chat routine creation guards:
 * - Agent-created interval schedules must respect a 15-minute minimum floor.
 * - Enabled scheduled tasks cannot exceed `scheduledTaskMaxEnabled` (default 20).
 */
export function validateRoutineCreationGuard(input: {
  readonly createdBy: "user" | "agent" | "system";
  readonly schedule:
    | { readonly type: "interval"; readonly everyMs: number }
    | { readonly type: Exclude<ScheduledTaskSchedule["type"], "interval"> };
  readonly enabled: boolean;
  readonly currentEnabledCount: number;
  readonly isEnablingExisting?: boolean;
  readonly safety?: Pick<
    AgentSafetyConfig,
    "scheduledTaskAgentMinIntervalMs" | "scheduledTaskMaxEnabled"
  >;
}): RoutineGuardViolation | null {
  const safety = input.safety ?? DEFAULT_AGENT_SAFETY_CONFIG;
  if (
    input.createdBy === "agent" &&
    input.schedule.type === "interval" &&
    input.schedule.everyMs < safety.scheduledTaskAgentMinIntervalMs
  ) {
    return {
      code: "agent_interval_below_floor",
      minIntervalMs: safety.scheduledTaskAgentMinIntervalMs,
      requestedMs: input.schedule.everyMs,
    };
  }
  const addsEnabled = input.enabled && input.isEnablingExisting !== false;
  if (addsEnabled && input.currentEnabledCount >= safety.scheduledTaskMaxEnabled) {
    return {
      code: "max_enabled_reached",
      maxEnabled: safety.scheduledTaskMaxEnabled,
      currentEnabled: input.currentEnabledCount,
    };
  }
  return null;
}

/**
 * Computes consecutive failure fatigue and auto-disable decision (default 10 consecutive failures).
 */
export function evaluateRoutineFailureFatigue(input: {
  readonly priorConsecutiveFailures: number;
  readonly status: "succeeded" | "failed";
  readonly failureLimit?: number;
}): {
  readonly nextConsecutiveFailures: number;
  readonly shouldAutoDisable: boolean;
  readonly disabledReason: string | null;
} {
  if (input.status === "succeeded") {
    return { nextConsecutiveFailures: 0, shouldAutoDisable: false, disabledReason: null };
  }
  const limit = input.failureLimit ?? DEFAULT_AGENT_SAFETY_CONFIG.scheduledTaskFailureLimit;
  const next = input.priorConsecutiveFailures + 1;
  if (next >= limit) {
    return {
      nextConsecutiveFailures: next,
      shouldAutoDisable: true,
      disabledReason: `[auto-disabled] Auto-disabled after ${next} consecutive failures (limit: ${limit}).`,
    };
  }
  return { nextConsecutiveFailures: next, shouldAutoDisable: false, disabledReason: null };
}
