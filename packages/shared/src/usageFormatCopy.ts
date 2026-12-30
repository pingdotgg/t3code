import type { UsageSource } from "@t3tools/contracts/usage";
import { mSource, msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  formatRelativeHourShort as formatRelativeHourShortWith,
  formatUsd,
  usageSourceMessages as usageSourceMessagesWith,
} from "./usageFormat.ts";
import type { CostQuality, MergedUsage, ModelTotals, UsageContractMismatch } from "./usageMerge.ts";

/** Keep a missing price distinct from a known zero rate, including in provider totals. */
export function formatUsageCost(
  usage:
    | Pick<MergedUsage, "costUsd" | "costQuality">
    | Pick<ModelTotals, "costUsd" | "records" | "unpricedRecords">
    | undefined,
  resolve: M,
  locale: string,
): string | null {
  // No entry means no activity for this provider in the period.
  if (usage === undefined) return formatUsd(0, locale);
  const missing =
    "costQuality" in usage
      ? usage.costQuality.unpricedShare
      : usage.records === 0
        ? 0
        : usage.unpricedRecords / usage.records;
  if (missing === 1) return null;
  const amount = formatUsd(usage.costUsd, locale);
  return missing > 0 ? resolve(msg`${{ amount }} (partial)`) : amount;
}

/** @public */
export function formatCacheSavings(quality: CostQuality, resolve: M, locale: string): string {
  if (quality.cacheSavingsStatus === "unavailable") return resolve(msg("Unavailable"));
  const amount = formatUsd(quality.cacheSavingsUsd, locale);
  return quality.cacheSavingsStatus === "partial" ? resolve(msg`${{ amount }} (partial)`) : amount;
}

/** @public */
export function usageSourceMessages(
  sources: readonly UsageSource[],
  resolve: M = mSource,
): readonly string[] {
  return usageSourceMessagesWith(sources, (count) =>
    resolve(
      msg`${plural(
        { count },
        {
          one: part`${{ count }} malformed or inconsistent usage record was skipped; usage may be incomplete.`,
          other: part`${{ count }} malformed or inconsistent usage records were skipped; usage may be incomplete.`,
        },
      )}`,
    ),
  );
}

/** @public */
export function formatUsageContractMismatch(
  environmentLabel: string,
  mismatch: Pick<UsageContractMismatch, "direction">,
  resolve: M = mSource,
): string {
  return mismatch.direction === "serverBehind"
    ? resolve(
        msg`${{ environment: environmentLabel }} runs an older server version and is excluded from totals.`,
      )
    : resolve(
        msg`This client is older than the server on ${{ environment: environmentLabel }}; its usage is excluded from totals.`,
      );
}

/** @public */
export function formatRelativeHourShort(
  hourStart: string,
  relativeTo: string,
  timeZone?: string,
  hour12 = true,
  resolve: M = mSource,
  locale?: string,
): string {
  return formatRelativeHourShortWith(
    hourStart,
    relativeTo,
    timeZone,
    hour12,
    (hour, daysAgo) =>
      daysAgo === 0 ? resolve(msg`${{ hour }} today`) : resolve(msg`${{ hour }} yesterday`),
    locale,
  );
}
