import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as P from "effect/Predicate";
import * as Schema from "effect/Schema";

const RESET_HEADERS = new Set(["x-quota-reset", "x-ratelimit-reset", "retry-after"]);
const RESET_FIELDS = ["reset_at", "resets_at", "retry_after_s"];
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

// Providers send seconds to wait, Unix seconds or milliseconds, or a date. OpenCode may run in a
// different time zone, so a date needs an explicit offset or UTC.
const resetMs = (value: unknown, failedAtMs: number): number => {
  const text = typeof value === "string" ? value.trim() : value;
  if (typeof text === "string" && /(?:Z|GMT|UTC|[+-]\d\d:?\d\d)$/iu.test(text)) {
    return Date.parse(text);
  }
  const amount = typeof text === "string" && text !== "" ? Number(text) : text;
  if (typeof amount !== "number") return Number.NaN;
  if (amount >= 1e12) return amount;
  return amount >= 1e9 ? amount * 1000 : failedAtMs + amount * 1000;
};

/** The earliest reset after the failure that a usage-limit error names, as an ISO timestamp. */
export const usageLimitResetAt = (
  error: {
    readonly message?: string | undefined;
    readonly headers?: Readonly<Record<string, string>> | undefined;
    readonly body?: string | undefined;
  },
  failedAtMs: number,
): string | null => {
  const body = Option.getOrUndefined(decodeJson(error.body));
  const values: Array<unknown> = [
    /\bresets at\s+(\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d))(?:\s*\([^)]*\))?\.?\s*$/iu.exec(
      error.message ?? "",
    )?.[1],
    ...Object.entries(error.headers ?? {}).flatMap(([name, value]) =>
      RESET_HEADERS.has(name.toLowerCase()) ? [value] : [],
    ),
    ...[body, P.hasProperty(body, "error") ? body.error : undefined].flatMap((source) =>
      RESET_FIELDS.map((field) => (P.hasProperty(source, field) ? source[field] : undefined)),
    ),
  ];
  const resets = values
    .map((value) => resetMs(value, failedAtMs))
    .filter((reset) => reset > failedAtMs);
  return DateTime.make(Math.min(...resets)).pipe(Option.map(DateTime.formatIso), Option.getOrNull);
};
