import type {
  ProviderConsumeResetCreditInput,
  ServerProviderResetCredits,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import { mSource, msg, plural, part, type Msg } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  collectExternalUsageLinks as collectExternalUsageLinksWith,
  collectLimitNotices as collectLimitNoticesWith,
  cursorUsageWindowDetails as cursorUsageWindowDetailsBase,
  type LimitPool,
  type LimitPresentations,
  limitsNotice as limitsNoticeWith,
  type ResetCreditChoice,
  resetCountdown,
} from "./usageLimits.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const CURSOR_USAGE_WINDOW_COPY: Readonly<
  Record<string, { readonly label: string | Msg; readonly description: string }>
> = {
  totalPercentUsed: {
    label: msg({ context: "usage limit covering the whole plan" })`Overall`,
    description: msg("All usage on your plan this billing cycle."),
  },
  autoPercentUsed: {
    label: msg("Cursor Models"),
    description: msg("Grok, Composer, and Auto use this allowance."),
  },
  apiPercentUsed: {
    label: msg("Other Models"),
    description: msg("Usage allowance for third-party models such as Claude, GPT, and Gemini."),
  },
};

/** @public */
export function cursorUsageWindowDetails(id: string, pool: LimitPool, resolve: M = mSource) {
  const details = cursorUsageWindowDetailsBase(id, pool);
  const copy = CURSOR_USAGE_WINDOW_COPY[id];
  if (!details || !copy) return details;
  return {
    ...details,
    label: details.label === null ? null : resolve(copy.label),
    description: details.description === undefined ? undefined : resolve(copy.description),
  };
}

/** @public */
export function collectExternalUsageLinks(presentations: LimitPresentations, resolve: M = mSource) {
  return collectExternalUsageLinksWith(presentations, (provider, environment) =>
    resolve(msg`${{ provider }} on ${{ environment }}`),
  );
}

const limitNoticeCopy = (resolve: M) => ({
  needsUsageAccess: () => resolve(msg("Allow usage access to show this agent's limits.")),
  unsupported: () => resolve(msg("This account has no subscription limits.")),
  probeFailed: () => resolve(msg("Could not read limits.")),
  noLimitsReported: () => resolve(msg("No limits reported.")),
  unreadProviders: (source: string, providers: string) =>
    resolve(msg`${{ source }}: No Codex, Claude, or Grok accounts. Skipped ${{ providers }}.`),
  noAccountsReported: (source: string) => resolve(msg`${{ source }}: No accounts reported.`),
});

/** @public */
export function limitsNotice(
  limits: ServerProviderUsageLimits,
  resolve: M = mSource,
): string | null {
  return limitsNoticeWith(limits, limitNoticeCopy(resolve));
}

/** @public */
export function collectLimitNotices(
  presentations: LimitPresentations,
  resolve: M = mSource,
): readonly string[] {
  return collectLimitNoticesWith(presentations, limitNoticeCopy(resolve));
}

/** @public */
export function formatDuration(ms: number, resolve: M = mSource): string {
  const remaining = Math.max(0, ms);
  const days = Math.floor(remaining / DAY);
  const hours = Math.floor((remaining % DAY) / HOUR);
  const minutes = Math.floor((remaining % HOUR) / MINUTE);
  if (days > 0) return resolve(msg`${{ days }}d ${{ hours }}h`);
  if (hours > 0) return resolve(msg`${{ hours }}h ${{ minutes }}m`);
  // Time still left under a minute counts as a minute, so a countdown never reads "0m" early.
  return resolve(msg`${{ minutes: remaining > 0 ? Math.max(1, minutes) : 0 }}m`);
}

/** @public */
export function resetCreditChoices(
  credits: ServerProviderResetCredits,
  input: ProviderConsumeResetCreditInput,
  now: number,
  compact = false,
  resolve: M = mSource,
): ReadonlyArray<ResetCreditChoice> {
  // A count can cover multiple grants. Once the target expires, only a fresh
  // snapshot can tell us which credit is usable next.
  const expiredChoice = (key: string, label?: string): ResetCreditChoice => ({
    key: `expired:${key}`,
    summary: label
      ? resolve(msg`${{ label }} · Expired`)
      : resolve(msg("Next reset credit expired. Refresh limits.")),
    availableCount: 0,
    actionLabel: "",
    confirmDescription: "",
    input,
    expiresAt: null,
  });
  if (credits.options && "instanceId" in input) {
    return credits.options.map((option) => {
      const expiresAt = option.expiresAt ? Date.parse(option.expiresAt) : null;
      if (expiresAt !== null && expiresAt <= now) {
        return expiredChoice(option.creditId, option.label);
      }
      const expires = expiresAt === null ? null : formatDuration(expiresAt - now, resolve);
      const values = { label: option.label, count: option.availableCount };
      return {
        key: option.creditId,
        summary: expires
          ? resolve(
              msg`${{ label: values.label }} · ${{ count: values.count }} left · expires in ${{ expires }}`,
            )
          : resolve(msg`${{ label: values.label }} · ${{ count: values.count }} left`),
        actionLabel: resolve(msg({ context: "button that redeems a reset credit" })`Use`),
        confirmDescription: resolve(
          msg`${{ label: option.label }}: ${{ description: option.description }} This cannot be undone.`,
        ),
        availableCount: option.availableCount,
        input: { ...input, creditId: option.creditId },
        expiresAt,
      };
    });
  }
  const count = credits.availableCount;
  const expiresAt = credits.nextExpiresAt ? Date.parse(credits.nextExpiresAt) : null;
  if (count > 0 && expiresAt !== null && expiresAt <= now) {
    return [expiredChoice("next")];
  }
  const expires = expiresAt === null ? null : formatDuration(expiresAt - now, resolve);
  return [
    {
      key: "next",
      summary:
        count === 0
          ? resolve(msg("No reset credits banked"))
          : compact
            ? expires
              ? resolve(msg`${{ count }} banked · expires in ${{ expires }}`)
              : resolve(msg`${{ count }} banked`)
            : expires
              ? resolve(
                  msg`${plural(
                    { count },
                    {
                      one: part`${{ count }} reset credit banked · next expires in ${{ expires }}`,
                      other: part`${{ count }} reset credits banked · next expires in ${{ expires }}`,
                    },
                  )}`,
                )
              : resolve(
                  msg`${plural(
                    { count },
                    {
                      one: part`${{ count }} reset credit banked`,
                      other: part`${{ count }} reset credits banked`,
                    },
                  )}`,
                ),
      actionLabel: resolve(msg("Use reset")),
      confirmDescription: resolve(
        msg(
          "This redeems one credit on your account and clears the current rate-limit windows. It cannot be undone.",
        ),
      ),
      availableCount: count,
      input,
      expiresAt,
    },
  ];
}

/** The earliest moment a redeemable choice expires, for a timer that retires it on time. */
export function nextResetCreditExpiry(choices: ReadonlyArray<ResetCreditChoice>): number | null {
  let next: number | null = null;
  for (const { availableCount, expiresAt } of choices) {
    if (
      availableCount > 0 &&
      expiresAt !== null &&
      Number.isFinite(expiresAt) &&
      (next === null || expiresAt < next)
    ) {
      next = expiresAt;
    }
  }
  return next;
}

/** A confirmation can outlive its choice; redeeming must re-check against the current clock. */
export function resetCreditExpired(choice: ResetCreditChoice, now: number): boolean {
  return choice.expiresAt !== null && now >= choice.expiresAt;
}

export function resetCreditExpiredText(resolve: M = mSource): string {
  return resolve(msg("That reset credit expired. Refresh limits."));
}

/**
 * `full` reads "resets in 2h 5m", `in` reads "in 2h 5m", `refill` reads "↻ 2h 5m".
 * @public
 */
export function formatResetsIn(
  window: ServerProviderUsageWindow,
  now: number,
  resolve: M = mSource,
  style: "full" | "in" | "refill" = "full",
): string | null {
  const countdown = resetCountdown(window, now);
  if (countdown === null) return null;
  if (countdown.kind === "now") return resolve(msg("resets now"));
  if (countdown.kind === "momentarily") return resolve(msg("Resets momentarily"));
  const duration = formatDuration(countdown.ms, resolve);
  if (style === "in") {
    return resolve(msg({ context: "time until a usage window resets" })`in ${{ duration }}`);
  }
  if (style === "refill") return resolve(msg`↻ ${{ duration }}`);
  return resolve(msg`resets in ${{ duration }}`);
}
