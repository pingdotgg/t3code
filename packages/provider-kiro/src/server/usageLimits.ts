import type { ServerProviderUsageLimits } from "@t3tools/contracts";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

// `kiro-cli chat --no-interactive /usage` (3.8.2) prints "Estimated Usage | resets on 2026-01-01 |
// KIRO PRO" then "Credits (412.37 of 1000 covered in plan), 41.2%"; a plan without credits
// (Q Developer Pro) prints the header with "resets on Unknown" and no Credits line.
const USAGE_HEADER = /^Estimated Usage \| resets on (\S+) \| .+$/m;
const CREDITS_LINE = /^Credits \(([\d.,]+) of ([\d.,]+) covered in plan\), (\d+(?:\.\d+)?)%\s*$/m;
const RESET_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Kiro's usage panel, or Kiro's own words when they hold no credit reading. */
export function kiroUsageLimitsFromPanel(
  output: string,
  checkedAt: string,
): ServerProviderUsageLimits {
  const header = USAGE_HEADER.exec(output);
  const credits = CREDITS_LINE.exec(output);
  if (header === null || credits === null) {
    const words = output.trim().split("\n").slice(0, 3).join(" ").trim();
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "unsupported",
      message: words.length > 0 ? `Kiro: ${words.slice(0, 300)}` : "Kiro printed no usage.",
    });
  }
  const resetDate = header[1] ?? "";
  return makeUsageLimits({
    checkedAt,
    windows: [
      {
        id: "credits",
        kind: "monthly",
        label: "Credits",
        usedPercent: clampPercent(Number(credits[3])),
        ...(RESET_DATE.test(resetDate) ? { resetsAt: `${resetDate}T00:00:00.000Z` } : {}),
      },
    ],
  });
}

/** Kiro reads usage only when the user refreshes limits, so until then it reports why. */
export const kiroUsageNotReadYet = (checkedAt: string): ServerProviderUsageLimits =>
  makeUnavailableUsageLimits({
    checkedAt,
    reason: "unsupported",
    message:
      "Kiro shows usage only in its /usage command, which starts your MCP servers, so it is read when you refresh limits.",
  });

/**
 * Kiro's monthly credit limit. Kiro CLI 3.8.2 words it "The monthly usage limit has been reached";
 * Kiro CLI 3.1.0 passed on the service's "You've reached your monthly usage limit. Please return
 * next month to continue building." (kirodotdev/Kiro#12313).
 */
const KIRO_MONTHLY_LIMIT = /monthly usage limit/i;

export const isKiroUsageLimitMessage = (message: string) => KIRO_MONTHLY_LIMIT.test(message);
