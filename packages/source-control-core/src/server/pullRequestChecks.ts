import type {
  PullRequestCheck,
  PullRequestCheckStatus,
  PullRequestChecksState,
} from "@t3tools/contracts/pullRequest";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

const zonedDateTimePattern =
  /^(?:\d{4}|[+-]\d{6})-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?|24:00(?::00(?:\.0+)?)?)(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i;

// Parse whole seconds separately so sub-millisecond fractions keep their precision.
function timestampParts(value: string) {
  if (!zonedDateTimePattern.test(value)) return { time: Number.NaN, fraction: "" };
  const fraction = /\.(\d+)(?=Z$|[+-]\d{2}:\d{2}$)/i.exec(value);
  // Date can normalize impossible days. Check the calendar date before applying the offset.
  const datePart = value.split(/[Tt]/, 1)[0] ?? "";
  const date = DateTime.make(`${datePart}T00:00:00Z`);
  const parts = Option.isSome(date) ? DateTime.toPartsUtc(date.value) : null;
  const validDate =
    parts !== null &&
    parts.month === Number(datePart.slice(-5, -3)) &&
    parts.day === Number(datePart.slice(-2));
  return {
    time: validDate ? Date.parse(fraction ? value.replace(fraction[0], "") : value) : Number.NaN,
    fraction: fraction?.[1] ?? "",
  };
}

type TimestampParts = ReturnType<typeof timestampParts>;

function cachedTimestampParts(cache: Map<string, TimestampParts>, value: string) {
  let parts = cache.get(value);
  if (parts === undefined) {
    parts = timestampParts(value);
    cache.set(value, parts);
  }
  return parts;
}

function isAtLeastAsNew(
  cache: Map<string, TimestampParts>,
  candidate: string | null,
  kept: string | null,
): boolean {
  if (candidate === null) return kept === null;
  if (kept === null) return true;
  const candidateParts = cachedTimestampParts(cache, candidate);
  const keptParts = cachedTimestampParts(cache, kept);
  if (Number.isNaN(candidateParts.time) || Number.isNaN(keptParts.time)) return candidate >= kept;
  if (candidateParts.time !== keptParts.time) return candidateParts.time > keptParts.time;
  const precision = Math.max(candidateParts.fraction.length, keptParts.fraction.length);
  return (
    candidateParts.fraction.padEnd(precision, "0") >= keptParts.fraction.padEnd(precision, "0")
  );
}

export function rollupCheckStatuses(
  statuses: ReadonlyArray<PullRequestCheckStatus>,
): PullRequestChecksState | null {
  if (statuses.length === 0) return null;
  if (statuses.includes("failure") || statuses.includes("cancelled")) return "failing";
  if (statuses.includes("pending") || statuses.includes("action-required")) return "pending";
  return statuses.includes("success") ? "passing" : null;
}

/** Whether the unfinished checks have all yet to start: none runs and none needs a person. */
export function checksOnlyWait(
  checks: ReadonlyArray<Pick<PullRequestCheck, "status" | "waiting">>,
): boolean {
  return (
    checks.some((check) => check.status === "pending" && check.waiting === true) &&
    checks.every(
      (check) =>
        check.status !== "action-required" &&
        (check.status !== "pending" || check.waiting === true),
    )
  );
}

export function sortChecks<Check extends PullRequestCheck>(
  checks: ReadonlyArray<Check>,
): ReadonlyArray<Check> {
  return checks.toSorted(
    (a, b) =>
      Number(b.status === "failure" || b.status === "cancelled") -
      Number(a.status === "failure" || a.status === "cancelled"),
  );
}

/**
 * Rollups repeat checks during reruns or overlapping runs, and checks carry no ids.
 * Identify checks by workflow plus name because different workflows may share job names.
 */
export function dedupeChecks<Check extends PullRequestCheck>(
  entries: ReadonlyArray<{
    readonly check: Check;
    readonly workflowName: string | null;
    readonly at: string | null;
    // Hosts with one-second timestamps can date a final and an earlier status alike.
    readonly sequence?: number;
  }>,
): ReadonlyArray<Check> {
  const newestByCheck = new Map<string, (typeof entries)[number]>();
  const timestampCache = new Map<string, TimestampParts>();
  for (const entry of entries) {
    const key = JSON.stringify([entry.workflowName ?? "", entry.check.name]);
    const kept = newestByCheck.get(key);
    if (kept !== undefined) {
      if (!isAtLeastAsNew(timestampCache, entry.at, kept.at)) continue;
      if (
        entry.sequence !== undefined &&
        kept.sequence !== undefined &&
        entry.sequence < kept.sequence &&
        isAtLeastAsNew(timestampCache, kept.at, entry.at)
      )
        continue;
    }
    newestByCheck.set(key, entry);
  }
  const survivors = [...newestByCheck.values()];
  const countsByName = new Map<string, number>();
  for (const entry of survivors) {
    countsByName.set(entry.check.name, (countsByName.get(entry.check.name) ?? 0) + 1);
  }
  return sortChecks(
    survivors.map((entry) => {
      const workflowName = entry.workflowName ?? "";
      return workflowName.length > 0 && (countsByName.get(entry.check.name) ?? 0) > 1
        ? { ...entry.check, name: `${workflowName} / ${entry.check.name}` }
        : entry.check;
    }),
  );
}
