import * as Schema from "effect/Schema";

const RFC_3339 =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|([+-])(\d{2}):(\d{2}))$/;

/**
 * Milliseconds since the epoch for an RFC 3339 timestamp, or undefined when it is not one.
 * `Date.parse` alone rolls 30 February over to March, so the calendar fields are checked back.
 */
export function rfc3339Millis(value: string): number | undefined {
  const match = RFC_3339.exec(value);
  if (match === null) return undefined;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const offsetHour = Number(match[8] ?? 0);
  const offsetMinute = Number(match[9] ?? 0);
  if (hour > 23 || minute > 59 || second > 60 || offsetHour > 23 || offsetMinute > 59) {
    return undefined;
  }
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (daysInMonth === undefined || day < 1 || day > daysInMonth) return undefined;
  const millis = Date.parse(value);
  return Number.isNaN(millis) ? undefined : millis;
}

const Rfc3339Timestamp = Schema.String.check(
  Schema.makeFilter((value: string) => rfc3339Millis(value) !== undefined, {
    title: "RFC 3339 timestamp",
  }),
);

const recordFields = {
  v: Schema.Literal(1),
  account: Schema.String,
  id: Schema.String,
  operator: Schema.String,
  reason: Schema.String,
  closed_at: Rfc3339Timestamp,
  expires_at: Rfc3339Timestamp,
  renewed_at: Schema.optionalKey(Rfc3339Timestamp),
};

/** The fence file as dispatch writes it. Keys beside these are ignored. */
export const LaunchFenceRecord = Schema.Struct({
  ...recordFields,
  token_sha256: Schema.String,
});
export type LaunchFenceRecord = typeof LaunchFenceRecord.Type;

/** What the server may show: the record without its secret digest. */
export const LaunchFenceHold = Schema.Struct({
  state: Schema.Literals(["closed", "stale", "unreadable"]),
  record: Schema.optionalKey(Schema.Struct(recordFields)),
  reason: Schema.optionalKey(Schema.String),
});
export type LaunchFenceHold = typeof LaunchFenceHold.Type;

const holdDetail = (hold: LaunchFenceHold) =>
  hold.state === "stale"
    ? " The fence has expired but has not been released."
    : hold.state === "unreadable"
      ? ` The fence record cannot be read${hold.reason === undefined ? "" : ` (${hold.reason})`}.`
      : "";

export class LaunchFenceHeldError extends Schema.TaggedError<LaunchFenceHeldError>()(
  "LaunchFenceHeldError",
  { hold: LaunchFenceHold },
) {
  override get message(): string {
    return `This account is paused for an update. Try again after the update finishes.${holdDetail(this.hold)}`;
  }
}

export class LaunchFenceUpdateNotAuthorizedError extends Schema.TaggedError<LaunchFenceUpdateNotAuthorizedError>()(
  "LaunchFenceUpdateNotAuthorizedError",
  {
    cause: Schema.Literals(["open", "stale", "unreadable"]),
    hold: Schema.optionalKey(LaunchFenceHold),
  },
) {
  override get message(): string {
    const why =
      this.cause === "open"
        ? "no fence is held"
        : this.cause === "stale"
          ? "the fence has expired"
          : `the fence record cannot be read${this.hold?.reason === undefined ? "" : ` (${this.hold.reason})`}`;
    return `This update needs a valid launch fence, but ${why}. Take or renew the fence with dp fence, then try again.`;
  }
}
