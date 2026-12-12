import * as Schema from "effect/Schema";
import { IsoDateTime, NonNegativeInt, ThreadId } from "./baseSchemas.ts";

export const GOAL_COMPLETE_SENTINEL = "<!-- GOAL_COMPLETE -->";
export const GOAL_CANCELLED_SENTINEL = "<!-- GOAL_CANCELLED -->";
export const GOAL_WATCHDOG_SINGLE_IDLE_MS = 20 * 1000;
export const GOAL_WATCHDOG_SWARM_IDLE_MS = 60 * 1000;
export const GOAL_WATCHDOG_STALL_BACKOFF_MS = [
  30 * 1000,
  60 * 1000,
  2 * 60 * 1000,
  3 * 60 * 1000,
  5 * 60 * 1000,
] as const;
export const GOAL_WATCHDOG_MAX_CONSECUTIVE_STALLS = 6;

export const GoalWatchdogStatus = Schema.Literals(["active", "completed", "cancelled", "stalled"]);
export type GoalWatchdogStatus = typeof GoalWatchdogStatus.Type;

export const GoalWatchdogEventKind = Schema.Literals([
  "enabled",
  "disabled",
  "wake",
  "stop",
  "backoff",
  "skip",
]);
export type GoalWatchdogEventKind = typeof GoalWatchdogEventKind.Type;

export const GoalWatchdogThreadState = Schema.Struct({
  threadId: ThreadId,
  enabled: Schema.Boolean,
  status: GoalWatchdogStatus,
  continuationCount: NonNegativeInt,
  consecutiveStalls: NonNegativeInt,
  lastStallReason: Schema.NullOr(Schema.String),
  enabledAt: Schema.NullOr(IsoDateTime),
  lastCheckedAt: Schema.NullOr(IsoDateTime),
  lastWokenAt: Schema.NullOr(IsoDateTime),
  idleSince: Schema.NullOr(IsoDateTime),
  updatedAt: IsoDateTime,
});
export type GoalWatchdogThreadState = typeof GoalWatchdogThreadState.Type;

export const GoalWatchdogSnapshot = Schema.Struct({
  threads: Schema.Array(GoalWatchdogThreadState),
});
export type GoalWatchdogSnapshot = typeof GoalWatchdogSnapshot.Type;

export const GoalWatchdogGetInput = Schema.Struct({
  threadId: ThreadId,
});
export type GoalWatchdogGetInput = typeof GoalWatchdogGetInput.Type;

export const GoalWatchdogGetResult = Schema.Struct({
  state: Schema.NullOr(GoalWatchdogThreadState),
});
export type GoalWatchdogGetResult = typeof GoalWatchdogGetResult.Type;

export const GoalWatchdogSetInput = Schema.Struct({
  threadId: ThreadId,
  enabled: Schema.Boolean,
});
export type GoalWatchdogSetInput = typeof GoalWatchdogSetInput.Type;

export const GoalWatchdogSetResult = Schema.Struct({
  state: GoalWatchdogThreadState,
});
export type GoalWatchdogSetResult = typeof GoalWatchdogSetResult.Type;

export class GoalWatchdogError extends Schema.TaggedError<GoalWatchdogError>()(
  "GoalWatchdogError",
  {
    operation: Schema.Literals(["get", "set", "subscribe"]),
    threadId: Schema.optional(ThreadId),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Goal watchdog ${this.operation} failed.`;
  }
}

export function detectGoalSentinel(text: string): "complete" | "cancelled" | null {
  const completeIndex = text.lastIndexOf(GOAL_COMPLETE_SENTINEL);
  const cancelledIndex = text.lastIndexOf(GOAL_CANCELLED_SENTINEL);
  if (completeIndex === -1 && cancelledIndex === -1) return null;
  return completeIndex >= cancelledIndex ? "complete" : "cancelled";
}
