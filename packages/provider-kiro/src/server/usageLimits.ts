import type { ServerProviderAuth, ServerProviderUsageLimits } from "@t3tools/contracts";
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

const kiroWords = (output: string) => output.trim().split("\n").slice(0, 3).join(" ").trim();

/** Kiro's usage panel; a plan without credits keeps Kiro's words, anything else is a failed read. */
export function kiroUsageLimitsFromPanel(
  output: string,
  checkedAt: string,
): ServerProviderUsageLimits {
  const header = USAGE_HEADER.exec(output);
  if (header === null) {
    const words = kiroWords(output);
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: words
        ? `Kiro's /usage printed no usage panel: ${words.slice(0, 300)}`
        : "Kiro's /usage printed nothing.",
    });
  }
  const credits = CREDITS_LINE.exec(output);
  if (credits === null) {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "unsupported",
      message: `Kiro: ${kiroWords(output).slice(0, 300)}`,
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

/** Which sign-in a usage reading belongs to; undefined when no one is signed in. */
export const kiroAccountKey = (auth: ServerProviderAuth) =>
  auth.status === "authenticated" ? `${auth.type ?? "account"}:${auth.email ?? ""}` : undefined;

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
