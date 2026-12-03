import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as Rpc from "effect/rpc/Rpc";

import { EnvironmentAuthorizationError } from "../auth.ts";
import { IsoDateTime, ThreadId, TrimmedNonEmptyString } from "../baseSchemas.ts";

/** MCP tool behind `t3 thread idle-wake`; hidden from threads. */
export const IDLE_WAKE_TOOL_NAME = "t3_thread_idle_wake";

export const IDLE_WAKE_WS_METHODS = {
  schedule: "fork.idleWake.schedule",
} as const;

export const IDLE_WAKE_PROMPT_MAX_CHARS = 4_000;
const IDLE_WAKE_GUARD_PATH_MAX_CHARS = 4_096;
const IDLE_WAKE_DEDUP_KEY_MAX_CHARS = 256;

const issue = (message: string) => new SchemaIssue.InvalidValue({ message });

// An offset is allowed; the instant is stored in UTC.
const ISO_INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-](\d{2}):(\d{2}))$/;

const daysInMonth = (year: number, month: number) =>
  month === 2
    ? year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
      ? 29
      : 28
    : [4, 6, 9, 11].includes(month)
      ? 30
      : 31;

/**
 * Parses an ISO 8601 instant with a `Z` or `±hh:mm` offset into UTC epoch milliseconds, rounding
 * any non-zero sub-millisecond fraction up so a wake never becomes eligible early.
 */
export function parseIdleWakeAtMs(value: string): number | undefined {
  const match = ISO_INSTANT.exec(value);
  if (match === null) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = match[7] ?? "";
  const zone = match[8]!;
  const offsetHour = Number(match[9] ?? 0);
  const offsetMinute = Number(match[10] ?? 0);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHour > 23 ||
    offsetMinute > 59
  ) {
    return undefined;
  }
  const wholeMs = fraction.slice(0, 3).padEnd(3, "0");
  const subFraction = fraction.slice(3);
  const baseIso = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}.${wholeMs}${zone}`;
  const baseMs = Date.parse(baseIso);
  if (!Number.isFinite(baseMs)) return undefined;
  const subMs = subFraction.length === 0 ? 0 : Number(`0.${subFraction}`);
  return baseMs + Math.ceil(subMs);
}

/** An ISO 8601 instant with a `Z` or `±hh:mm` offset. */
export const IdleWakeAt = Schema.String.check(
  Schema.makeFilter(
    (value: string) =>
      parseIdleWakeAtMs(value) !== undefined ||
      issue("wakeAt must be an ISO 8601 timestamp with a Z or ±hh:mm offset"),
    { identifier: "IdleWakeAt" },
  ),
);

// POSIX `/…`, a Windows drive `C:\…` or `C:/…`, or a UNC `\\host\…` path.
const ABSOLUTE_PATH = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/;

/** A file on the server host; the wake is dropped if it is gone when the wake is due. */
export const IdleWakeGuardPath = Schema.String.check(
  Schema.isMaxLength(IDLE_WAKE_GUARD_PATH_MAX_CHARS),
  Schema.makeFilter(
    (value: string) => !value.includes("\0") || issue("guardPath must not contain a NUL byte"),
    { identifier: "IdleWakeGuardPathNoNul" },
  ),
  Schema.makeFilter(
    (value: string) => ABSOLUTE_PATH.test(value) || issue("guardPath must be an absolute path"),
    { identifier: "IdleWakeGuardPathAbsolute" },
  ),
);

export const IdleWakeScheduleInput = Schema.Struct({
  threadId: ThreadId,
  wakeAt: IdleWakeAt,
  guardPath: Schema.optional(IdleWakeGuardPath),
  prompt: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(IDLE_WAKE_PROMPT_MAX_CHARS)),
  ),
  dedupKey: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(IDLE_WAKE_DEDUP_KEY_MAX_CHARS)),
  ),
});
export type IdleWakeScheduleInput = typeof IdleWakeScheduleInput.Type;

export const IdleWakeScheduleResult = Schema.Struct({
  wakeId: Schema.String,
  threadId: ThreadId,
  /** The pending wake's time, which coalescing may keep earlier than the one asked for. */
  wakeAt: IsoDateTime,
  /** True when the call updated a pending wake with the same `dedupKey`. */
  coalesced: Schema.Boolean,
});
export type IdleWakeScheduleResult = typeof IdleWakeScheduleResult.Type;

export class IdleWakeError extends Schema.TaggedError<IdleWakeError>()("IdleWakeError", {
  message: Schema.String,
}) {}

export const WsIdleWakeScheduleRpc = Rpc.make(IDLE_WAKE_WS_METHODS.schedule, {
  payload: IdleWakeScheduleInput,
  success: IdleWakeScheduleResult,
  error: Schema.Union([IdleWakeError, EnvironmentAuthorizationError]),
});
