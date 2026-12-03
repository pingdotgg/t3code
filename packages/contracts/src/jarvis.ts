import * as Schema from "effect/Schema";

import { EnvironmentId, IsoDateTime, ScheduledTaskId, ThreadId } from "./baseSchemas.ts";

export const JARVIS_THREAD_TAG = "jarvis";
const JARVIS_DAY_TAG_PREFIX = `${JARVIS_THREAD_TAG}:`;
const JARVIS_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const JarvisDay = Schema.String.check(Schema.isPattern(JARVIS_DAY_PATTERN));
export type JarvisDay = typeof JarvisDay.Type;

export function jarvisDayTag(day: string): string {
  return `${JARVIS_DAY_TAG_PREFIX}${day}`;
}

export function isJarvisThread(thread: {
  readonly tags?: ReadonlyArray<string> | null | undefined;
}): boolean {
  return thread.tags?.includes(JARVIS_THREAD_TAG) ?? false;
}

export function jarvisDayOf(thread: {
  readonly tags?: ReadonlyArray<string> | null | undefined;
}): string | null {
  for (const tag of thread.tags ?? []) {
    if (!tag.startsWith(JARVIS_DAY_TAG_PREFIX)) continue;
    const day = tag.slice(JARVIS_DAY_TAG_PREFIX.length);
    if (JARVIS_DAY_PATTERN.test(day)) return day;
  }
  return null;
}

export const JarvisCardState = Schema.Literals([
  "proposed",
  "executing",
  "succeeded",
  "failed",
  "ambiguous",
  "refused",
  "cancelled",
  "stale",
]);
export type JarvisCardState = typeof JarvisCardState.Type;

export const JarvisCardOutcome = Schema.Struct({
  status: Schema.Literals(["succeeded", "failed", "ambiguous", "refused", "cancelled", "stale"]),
  detail: Schema.NullOr(Schema.String),
  receiptUrl: Schema.NullOr(Schema.String),
});
export type JarvisCardOutcome = typeof JarvisCardOutcome.Type;

export const JarvisCardContext = Schema.Struct({
  author: Schema.String,
  location: Schema.NullOr(Schema.String),
  at: Schema.String,
  text: Schema.String,
});
export type JarvisCardContext = typeof JarvisCardContext.Type;

export const JarvisCardOption = Schema.Struct({
  label: Schema.String,
  description: Schema.NullOr(Schema.String),
  suggested: Schema.Boolean,
});
export type JarvisCardOption = typeof JarvisCardOption.Type;

export const JarvisCard = Schema.Struct({
  id: Schema.String,
  threadId: Schema.String,
  kind: Schema.String,
  title: Schema.String,
  source: Schema.String,
  ask: Schema.String,
  context: Schema.NullOr(JarvisCardContext),
  options: Schema.Array(JarvisCardOption),
  effectText: Schema.String,
  effectHash: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  state: JarvisCardState,
  reason: Schema.NullOr(Schema.String),
  proposedAt: Schema.String,
  decidedAt: Schema.NullOr(Schema.String),
  settledAt: Schema.NullOr(Schema.String),
  expiresAt: Schema.NullOr(Schema.String),
  outcome: Schema.NullOr(JarvisCardOutcome),
});
export type JarvisCard = typeof JarvisCard.Type;

export const JarvisAvailability = Schema.Literals([
  "disabled",
  "not-installed",
  "needs-update",
  "watcher-down",
  "ready",
]);
export type JarvisAvailability = typeof JarvisAvailability.Type;

export const JarvisStatus = Schema.Struct({
  availability: JarvisAvailability,
  detail: Schema.NullOr(Schema.String),
});
export type JarvisStatus = typeof JarvisStatus.Type;

export const JarvisDayThread = Schema.Struct({ day: JarvisDay, threadId: ThreadId });
export type JarvisDayThread = typeof JarvisDayThread.Type;

export const JarvisMorning = Schema.Struct({
  taskId: ScheduledTaskId,
  enabled: Schema.Boolean,
  timeOfDay: Schema.String,
  weekdays: Schema.NullOr(Schema.Array(Schema.Int)),
  nextRunAt: Schema.NullOr(IsoDateTime),
});
export type JarvisMorning = typeof JarvisMorning.Type;

export const JarvisToday = Schema.Struct({
  environmentId: EnvironmentId,
  day: JarvisDay,
  today: Schema.NullOr(ThreadId),
  previous: Schema.Array(JarvisDayThread),
  morning: Schema.NullOr(JarvisMorning),
  status: JarvisStatus,
});
export type JarvisToday = typeof JarvisToday.Type;

export const JarvisStartTodayResult = Schema.Struct({
  threadId: ThreadId,
  created: Schema.Boolean,
});
export type JarvisStartTodayResult = typeof JarvisStartTodayResult.Type;

export const JarvisErrorReason = Schema.Literals([
  "disabled",
  "not-installed",
  "needs-update",
  "not-claude",
  "launch-failed",
]);
export type JarvisErrorReason = typeof JarvisErrorReason.Type;

const JARVIS_ERROR_MESSAGES = {
  disabled: "Jarvis is turned off in this environment's settings.",
  "not-installed": "Jarvis isn't installed where this environment expects it.",
  "needs-update": "Jarvis needs updating before RuCode can use it.",
  "not-claude": "Jarvis threads run on Claude; the morning task's model is another provider.",
  "launch-failed": "Today's Jarvis thread couldn't be started.",
} as const satisfies Record<JarvisErrorReason, string>;

export class JarvisError extends Schema.TaggedError<JarvisError>()("JarvisError", {
  reason: JarvisErrorReason,
  detail: Schema.optionalKey(Schema.String),
}) {
  override get message(): string {
    const message = JARVIS_ERROR_MESSAGES[this.reason];
    return this.reason === "launch-failed" && this.detail ? `${message} ${this.detail}` : message;
  }
}
