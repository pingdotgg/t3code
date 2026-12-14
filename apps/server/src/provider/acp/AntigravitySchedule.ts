import * as Cron from "effect/Cron";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

/** Why a native `schedule` call could not be read. A closed set: analytics may carry it. */
export type AntigravityScheduleDrift =
  | "unparsed_arguments"
  | "unknown_fields"
  | "ambiguous_timing"
  | "unparsed_cron"
  | "missing_created_at";

/**
 * What one native tool call means for a prompt that may wait on it. Only a `ValidTimer` gets a
 * deadline; an `UnparsedSchedule` is a schedule whose arguments this build cannot read.
 */
export type AntigravityScheduleClassification =
  | { readonly _tag: "NotSchedule" }
  | { readonly _tag: "DaemonSchedule" }
  | { readonly _tag: "OutOfBoundsSchedule" }
  | {
      readonly _tag: "UnparsedSchedule";
      readonly drift: AntigravityScheduleDrift;
      /** Argument key names, capped and redacted, for local logs only. */
      readonly keys: ReadonlyArray<string>;
    }
  | { readonly _tag: "ValidTimer"; readonly deadlineMs: number };

const NOT_SCHEDULE: AntigravityScheduleClassification = { _tag: "NotSchedule" };
const DAEMON: AntigravityScheduleClassification = { _tag: "DaemonSchedule" };
const OUT_OF_BOUNDS: AntigravityScheduleClassification = { _tag: "OutOfBoundsSchedule" };

// Longer timers than this get no stall exemption: real ones ran 1 to 25 minutes, and the
// model, or text it read, picks the duration.
const MAX_TIMER_SECONDS = 2 * 60 * 60;
const MAX_TIMER_MS = MAX_TIMER_SECONDS * 1_000;
// Non-exact crons are jittered to avoid load spikes; allow 10% of the period, capped at 5m.
const CRON_JITTER_RATIO = 0.1;
const MAX_CRON_JITTER_MS = 5 * 60 * 1_000;
/** How long a schedule this build cannot read may stay silent: past the longest real timer seen. */
export const UNPARSED_SCHEDULE_GRACE_MS = 25 * 60 * 1_000;

// agy titles its own `schedule` call "Run schedule", "Running schedule" or "Run schedule?".
const SCHEDULE_TITLE = /^(?:run(?:ning)?\s+)?schedule\??$/i;
const MAX_REPORTED_KEYS = 8;
const REPORTABLE_KEY = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;

const ScheduleArgs = Schema.Struct({
  DurationSeconds: Schema.optional(Schema.NullOr(Schema.Finite)),
  CronExpression: Schema.optional(Schema.NullOr(Schema.String)),
  ExactTiming: Schema.optional(Schema.NullOr(Schema.Boolean)),
});
const decodeScheduleArgs = Schema.decodeUnknownOption(ScheduleArgs);

/** Key names only, never values: a key that could carry text of the user's is masked. */
function reportedKeys(args: Readonly<Record<string, unknown>>): ReadonlyArray<string> {
  return Object.keys(args)
    .slice(0, MAX_REPORTED_KEYS)
    .map((key) => (REPORTABLE_KEY.test(key) ? key : "<redacted>"));
}

const isNativeKind = (kind: string | null | undefined, expected: string) =>
  kind === undefined || kind === null || kind === expected;

/**
 * Names the native tool a call runs, reading the most specific evidence first: T3's own `_meta`
 * tag, the native step name, the arguments' shape, then the title agy shows. MCP tools that share
 * the name are not native, and a daemon command is never a schedule.
 */
export function identifyAntigravityScheduleCall(call: {
  readonly kind?: string | null | undefined;
  readonly title?: string | null | undefined;
  readonly name?: string | undefined;
  readonly meta?: unknown;
  readonly rawInput?: unknown;
}): "schedule" | "daemon" | undefined {
  const meta = Predicate.isObject(call.meta) ? call.meta : undefined;
  if (meta?.is_mcp_tool_call === true) return undefined;
  const input = Predicate.isObject(call.rawInput) ? call.rawInput : undefined;
  if (input?.IsDaemon === true) return isNativeKind(call.kind, "execute") ? "daemon" : undefined;
  if (!isNativeKind(call.kind, "other")) return undefined;
  const tagged = Predicate.isObject(meta?.antigravity) ? meta.antigravity.tool : undefined;
  if (typeof tagged === "string") return tagged === "schedule" ? "schedule" : undefined;
  if (call.name !== undefined) return call.name === "schedule" ? "schedule" : undefined;
  if (
    input !== undefined &&
    (typeof input.DurationSeconds === "number" || typeof input.CronExpression === "string")
  ) {
    return "schedule";
  }
  return typeof call.title === "string" && SCHEDULE_TITLE.test(call.title.trim())
    ? "schedule"
    : undefined;
}

type CronNext = number | "out_of_bounds" | "unparsed";

function cronNextDeadlineMs(expression: string, exactTiming: boolean, anchorMs: number): CronNext {
  if (expression.split(/\s+/).length !== 5) return "unparsed";
  const parsed = Cron.parse(expression, DateTime.zoneMakeLocal());
  if (Result.isFailure(parsed)) return "unparsed";
  const cron = parsed.success;
  let nextDate: Date;
  try {
    nextDate = Cron.next(cron, anchorMs);
  } catch {
    // A cron that never fires, such as 31 February.
    return "out_of_bounds";
  }
  const nextFireMs = nextDate.getTime();
  if (!Number.isFinite(nextFireMs) || nextFireMs <= anchorMs) return "unparsed";
  if (nextFireMs - anchorMs > MAX_TIMER_MS) return "out_of_bounds";
  if (exactTiming) return nextFireMs;
  let jitterMs = 0;
  try {
    const periodMs = Cron.next(cron, nextDate).getTime() - nextFireMs;
    if (Number.isFinite(periodMs) && periodMs > 0) {
      jitterMs = Math.min(Math.round(periodMs * CRON_JITTER_RATIO), MAX_CRON_JITTER_MS);
    }
  } catch {
    jitterMs = 0;
  }
  return Math.min(nextFireMs + jitterMs, anchorMs + MAX_TIMER_MS);
}

/**
 * Reads a native `schedule` call's arguments. A recurring cron anchors to
 * `max(createdAtMs, referenceTimeMs)`, the prompt's last progress, so an unfired cron stays due
 * at a fixed time and still stalls; a one-shot timer anchors to its creation only.
 */
export function classifyAntigravityScheduleArgs(
  args: unknown,
  createdAtMs: number | undefined,
  referenceTimeMs: number | undefined,
): AntigravityScheduleClassification {
  if (!Predicate.isObject(args) || Array.isArray(args)) {
    return { _tag: "UnparsedSchedule", drift: "unparsed_arguments", keys: [] };
  }
  const keys = reportedKeys(args);
  const decoded = Option.getOrUndefined(decodeScheduleArgs(args));
  if (decoded === undefined) return { _tag: "UnparsedSchedule", drift: "unparsed_arguments", keys };
  const cron = decoded.CronExpression?.trim() ?? "";
  const duration = decoded.DurationSeconds ?? undefined;
  const unanchored = { _tag: "UnparsedSchedule", drift: "missing_created_at", keys } as const;
  if (cron.length === 0) {
    if (duration === undefined) {
      const named = "DurationSeconds" in args || "CronExpression" in args;
      return {
        _tag: "UnparsedSchedule",
        drift: named ? "ambiguous_timing" : "unknown_fields",
        keys,
      };
    }
    if (duration <= 0 || duration > MAX_TIMER_SECONDS) return OUT_OF_BOUNDS;
    if (createdAtMs === undefined) return unanchored;
    return { _tag: "ValidTimer", deadlineMs: createdAtMs + duration * 1_000 };
  }
  // proto3 fills the field it did not set with its zero value.
  if (duration !== undefined && duration !== 0) {
    return { _tag: "UnparsedSchedule", drift: "ambiguous_timing", keys };
  }
  if (createdAtMs === undefined) return unanchored;
  const anchorMs =
    referenceTimeMs !== undefined && Number.isFinite(referenceTimeMs)
      ? Math.max(createdAtMs, referenceTimeMs)
      : createdAtMs;
  const next = cronNextDeadlineMs(cron, decoded.ExactTiming === true, anchorMs);
  if (next === "out_of_bounds") return OUT_OF_BOUNDS;
  if (next === "unparsed") return { _tag: "UnparsedSchedule", drift: "unparsed_cron", keys };
  return { _tag: "ValidTimer", deadlineMs: next };
}

/** Classifies a native tool call by name and arguments, as the session log stores it. */
export function classifyAntigravityToolCall(
  call: { readonly name: string | undefined; readonly args: unknown },
  createdAtMs: number | undefined,
  referenceTimeMs: number | undefined,
): AntigravityScheduleClassification {
  const tool = identifyAntigravityScheduleCall({ name: call.name, rawInput: call.args });
  if (tool === undefined) return NOT_SCHEDULE;
  if (tool === "daemon") return DAEMON;
  return classifyAntigravityScheduleArgs(call.args, createdAtMs, referenceTimeMs);
}
