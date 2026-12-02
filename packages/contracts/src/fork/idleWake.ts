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
export const IDLE_WAKE_GUARD_PATH_MAX_CHARS = 4_096;
export const IDLE_WAKE_DEDUP_KEY_MAX_CHARS = 256;

const issue = (message: string) => new SchemaIssue.InvalidValue({ message });

// An offset is allowed; the instant is stored in UTC.
const ISO_INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/;

const daysInMonth = (year: number, month: number) =>
  month === 2
    ? year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
      ? 29
      : 28
    : [4, 6, 9, 11].includes(month)
      ? 30
      : 31;

// Date.parse rolls an impossible field such as Feb 30 or 24:00 into the next one, so each is checked.
const isIsoInstant = (value: string) => {
  const match = ISO_INSTANT.exec(value);
  if (match === null) return false;
  const [year, month, day, hour, minute, second, offsetHour, offsetMinute] = match
    .slice(1)
    .map((part) => Number(part ?? 0));
  return (
    month! >= 1 &&
    month! <= 12 &&
    day! >= 1 &&
    day! <= daysInMonth(year!, month!) &&
    hour! <= 23 &&
    minute! <= 59 &&
    second! <= 59 &&
    offsetHour! <= 23 &&
    offsetMinute! <= 59 &&
    Number.isFinite(Date.parse(value))
  );
};

/** An ISO 8601 instant with a `Z` or `±hh:mm` offset. */
export const IdleWakeAt = Schema.String.check(
  Schema.makeFilter(
    (value: string) =>
      isIsoInstant(value) ||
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
