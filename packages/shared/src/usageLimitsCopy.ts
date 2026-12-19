import type {
  AcpRetryOutcome,
  EnvironmentId,
  ProviderInstanceId,
  ProviderConsumeResetCreditInput,
  ServerProvider,
  ServerProviderResetCredits,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { mSource, msg, plural, part, type Msg } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  collectExternalUsageLinks as collectExternalUsageLinksWith,
  cursorUsageWindowDetails as cursorUsageWindowDetailsBase,
  type LimitPool,
  type LimitPresentations,
  providersWithLimits,
  type ResetCreditChoice,
  resetCountdown,
  unshownFailedHubAccounts,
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

/** @public */
export function limitsNotice(
  limits: ServerProviderUsageLimits,
  resolve: M = mSource,
): string | null {
  if (limits.needsUsageAccess) {
    return resolve(msg("Allow usage access to show this agent's limits."));
  }
  if (limits.unavailable?.reason === "unsupported") {
    return limits.unavailable.message ?? resolve(msg("This account has no subscription limits."));
  }
  if (limits.unavailable?.reason === "probeFailed") {
    return limits.unavailable.message ?? resolve(msg("Could not read limits."));
  }
  return limits.windows.length === 0 ? resolve(msg("No limits reported.")) : null;
}

// Native clients need a separate press target where the translated sentence places the action.
const ACP_ACTION_SLOT = "\uE000";

export type AcpRetryStatus = "idle" | "checking" | "unreachable" | AcpRetryOutcome;

/** @public */
export function acpRetryCopy(status: AcpRetryStatus, resolve: M) {
  if (status === "checking") {
    return { before: "", action: resolve(msg("Checking…")), after: "", feedback: null };
  }
  const [before = "", after = ""] = resolve(
    msg`Refresh provider status to retry or ${{ action: ACP_ACTION_SLOT }}`,
  ).split(ACP_ACTION_SLOT);
  const feedback =
    status === "failed"
      ? resolve(msg("ACP check failed. Try again."))
      : status === "skipped"
        ? resolve(msg("Check skipped. Refresh limits."))
        : null;
  return { before, action: resolve(msg("check via ACP")), after, feedback };
}

export interface LimitNotice {
  readonly key: string;
  readonly text: string;
  readonly checkViaAcp?: {
    readonly environmentId: EnvironmentId;
    readonly input: {
      readonly instanceId: ProviderInstanceId;
      readonly limitsOnly: true;
      readonly fresh: true;
      readonly acpRetryId: string;
    };
  };
}

/** @public */
export function collectLimitNotices(
  presentations: LimitPresentations,
  resolve: M = mSource,
): readonly LimitNotice[] {
  const label = (environmentLabel: string, subject: string) =>
    presentations.size > 1 ? `${environmentLabel} · ${subject}` : subject;
  const nameOf = (provider: ServerProvider) =>
    provider.displayName?.trim() || String(provider.driver);
  const notices = new Map<string, LimitNotice>();
  const add = (text: string) => notices.set(text, { key: text, text });
  // A failed hub read needs no notice when another report already shows the account's row.
  const failedAccounts = unshownFailedHubAccounts(presentations);
  for (const [environmentId, presentation] of presentations) {
    const environmentLabel = presentation.entry.target.label;
    const providers = providersWithLimits(presentation.serverConfig?.providers ?? []);
    const names = new Map<string, number>();
    for (const provider of providers) {
      const name = nameOf(provider);
      names.set(name, (names.get(name) ?? 0) + 1);
    }
    for (const provider of providers) {
      const limits = provider.usageLimits;
      // A bare unsupported means the account has no limits; an external usage link shows its message.
      if (
        limits?.unavailable?.reason === "unsupported" &&
        (!limits.unavailable.message || limits.externalUsage)
      ) {
        continue;
      }
      if (!limits) continue;
      const acpRetryId = provider.driver === "antigravity" && limits.acpRetryId;
      const notice = acpRetryId
        ? resolve(msg("Could not read Antigravity limits."))
        : limitsNotice(limits, resolve);
      if (!notice) continue;
      const name = nameOf(provider);
      const subject =
        acpRetryId && (names.get(name) ?? 0) > 1 ? `${name} (${provider.instanceId})` : name;
      const text = `${label(environmentLabel, subject)}: ${notice}`;
      if (acpRetryId) {
        const key = JSON.stringify([environmentId, provider.instanceId]);
        notices.set(key, {
          key,
          text,
          checkViaAcp: {
            environmentId,
            input: {
              instanceId: provider.instanceId,
              limitsOnly: true,
              fresh: true,
              acpRetryId,
            },
          },
        });
      } else {
        add(text);
      }
    }
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      if (source.error) {
        add(`${label(environmentLabel, source.label)}: ${source.error}`);
      } else if (source.accounts.length === 0 && source.unreadProviders?.length) {
        add(
          resolve(
            msg`${{ source: label(environmentLabel, source.label) }}: No Codex, Claude, or Grok accounts. Skipped ${{ providers: source.unreadProviders.join(", ") }}.`,
          ),
        );
      } else if (
        (source.kind === "http" ? (source.quotaAccounts?.length ?? 0) : source.accounts.length) ===
        0
      ) {
        add(
          resolve(msg`${{ source: label(environmentLabel, source.label) }}: No accounts reported.`),
        );
      }
      for (const account of source.accounts) {
        const name = failedAccounts.get(account);
        if (name === undefined) continue;
        const notice = limitsNotice(account.usageLimits, resolve);
        add(`${label(environmentLabel, source.label)} · ${name}: ${notice}`);
      }
    }
  }
  return [...notices.values()];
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
  const expiresIn = (at: string | undefined) =>
    at ? formatDuration(Date.parse(at) - now, resolve) : null;
  if (credits.options && "instanceId" in input) {
    return credits.options.map((option) => {
      const expires = expiresIn(option.expiresAt);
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
      };
    });
  }
  const count = credits.availableCount;
  const expires = expiresIn(credits.nextExpiresAt);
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
    },
  ];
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
