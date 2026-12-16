import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  collectLimitAccounts,
  collectLimitPools,
  remainingPercent,
  type LimitAccount,
  type LimitPoolWindow,
  type LimitPresentations,
} from "@t3tools/shared/usageLimits";
import { msg, plural, part, mSource } from "gt-react-native";

import type { MessageResolver } from "../i18n/messages";

import { providerColors } from "../features/usage/providerColors";
import type { WidgetTheme } from "./widgetTheme";
import { translateUi, type UiLocale } from "@t3tools/shared/uiLocale";

/**
 * Copy for the widget, which runs without the app's catalogs. `{name}` tokens are filled in by the
 * widget; `moreInApp` is keyed by count.
 */
export interface SubscriptionUsageText {
  refresh: string;
  noSessionLimit: string;
  noWeeklyLimit: string;
  subscriptionRemaining: string;
  percentLeft: string;
  windowPercentLeft: string;
  left: string;
  notApplicable: string;
  openApp: string;
  noLimits: string;
  asOf: string;
  tapToConnect: string;
  providerAccessibility: string;
  windowAccessibility: string;
  moreInApp: Record<string, string>;
}

export interface WidgetLimitAccount {
  name: string;
  color?: string;
  /** Absent when this account does not report the window. */
  remaining?: number;
  refill?: number;
  resetsAt?: number;
  reset?: string;
  durationMs?: number;
}

export interface SubscriptionUsageSnapshot {
  language?: UiLocale;
  theme?: WidgetTheme;
  url?: string;
  text?: SubscriptionUsageText;
  checkedAt: number;
  providers: Array<{
    name: string;
    colors?: { light: string; dark: string };
    detail: string;
    windows: Array<{
      kind?: string;
      label: string;
      remaining: number;
      reset: string;
      accounts?: WidgetLimitAccount[];
    }>;
    expiresAt: number;
    totalWindows: number;
  }>;
}

// Snapshots expire after 15 minutes; suspended refresh requires a separate authenticated transport.
const SNAPSHOT_MAX_AGE = 15 * 60_000;
export const WIDGET_REFRESH_INTERVAL = 5 * 60_000;

export function createWidgetRefresher<Id>(refresh: (id: Id) => Promise<unknown>) {
  const attempted = new Map<Id, number>();
  const pending = new Set<Id>();
  const run = async (connected: readonly Id[], now: number) => {
    await Promise.allSettled(
      connected.map(async (id) => {
        if (pending.has(id) || now - (attempted.get(id) ?? -Infinity) < WIDGET_REFRESH_INTERVAL)
          return;
        attempted.set(id, now);
        pending.add(id);
        try {
          await refresh(id);
        } finally {
          pending.delete(id);
        }
      }),
    );
  };
  return Object.assign(run, {
    resetCooldown: () => {
      attempted.clear();
    },
  });
}

// Widget snapshots must not persist account emails.
function accountName(account: LimitAccount, resolve: MessageResolver) {
  if (account.displayName && !account.displayName.includes("@")) return account.displayName;
  const email = account.email ?? account.displayName;
  if (!email?.includes("@"))
    return resolve(msg({ context: "an unnamed provider account" })`Account`);
  const [local = "", domain = ""] = email.split("@");
  return `${local[0] ?? ""}${domain[0] ?? ""}`.toUpperCase();
}

function clockLabel(at: number, from: number, language: UiLocale) {
  const time = { hour: "numeric", minute: "2-digit" } as const;
  if (new Date(at).toDateString() === new Date(from).toDateString())
    return new Date(at).toLocaleTimeString(language, time);
  return new Date(at).toLocaleString(
    language,
    at - from < 6 * 86_400_000 ? { weekday: "short", ...time } : { month: "short", day: "numeric" },
  );
}

function widgetAccounts(
  window: LimitPoolWindow,
  language: UiLocale,
  resolve: MessageResolver,
): WidgetLimitAccount[] {
  const bases = window.columns.map((column) => accountName(column.account, resolve));
  // Redacted initials can collide, and the widget keys segments by name.
  const taken = new Set(bases);
  const used = new Set<string>();
  return window.columns.map((column, index) => {
    const base = bases[index] ?? "";
    let name = base;
    if (used.has(name)) {
      let count = 2;
      while (taken.has(`${base}${count}`)) count += 1;
      name = `${base}${count}`;
      taken.add(name);
    }
    used.add(name);
    const color = normalizeProviderAccentColor(column.account.accentColor);
    // expo-widgets cannot convert an explicit undefined into a Kotlin value.
    const account = { name, ...(color && { color }) };
    if (column.window === null) return account;
    const checkedAt = Date.parse(column.account.limits.checkedAt);
    const resetsAt = column.window.resetsAt ? Date.parse(column.window.resetsAt) : NaN;
    // A reset at or before the observation already happened.
    const reset = resetsAt > checkedAt;
    return {
      ...account,
      remaining: remainingPercent(column.window),
      refill: reset ? column.refillPercent : 0,
      ...(reset && {
        resetsAt,
        reset: clockLabel(resetsAt, checkedAt, language),
      }),
      ...(column.window.windowDurationMins && {
        durationMs: column.window.windowDurationMins * 60_000,
      }),
    };
  });
}

// A reset at or before its account's observation already happened, so it cannot expire the snapshot.
const isUpcoming = (reset: LimitPoolWindow["resets"][number]) =>
  reset.at > Date.parse(reset.member.account.limits.checkedAt);

const resetTime = (at: number, language: UiLocale) =>
  new Date(at).toLocaleString(language, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

function subscriptionUsageText(
  language: UiLocale,
  resolve: MessageResolver,
  maxHiddenWindows: number,
): SubscriptionUsageText {
  const chinese = language === "zh-CN";
  return {
    refresh: translateUi(language, "Open T3 to refresh"),
    noSessionLimit: chinese ? "未报告会话额度" : resolve(msg("No session limit reported")),
    noWeeklyLimit: chinese ? "未报告每周额度" : resolve(msg("No weekly limit reported")),
    subscriptionRemaining: translateUi(language, "Subscription remaining"),
    percentLeft: chinese
      ? "剩余 {remaining}%"
      : resolve(msg`${{ remaining: "{remaining}" }}% left`),
    windowPercentLeft: chinese
      ? "{window} · 剩余 {remaining}%"
      : resolve(msg`${{ window: "{window}" }} · ${{ remaining: "{remaining}" }}% left`),
    left: chinese
      ? "剩余"
      : resolve(msg({ context: "follows a bold percentage, as in 40% left" })`left`),
    notApplicable: chinese
      ? "暂无数据"
      : resolve(msg({ context: "no usage limit for the chosen period" })`N/A`),
    openApp: chinese ? "打开 T3" : resolve(msg`Open ${{ app: "T3" }}`),
    noLimits: chinese ? "暂无订阅额度数据。" : resolve(msg("No subscription limits available.")),
    asOf: chinese ? "更新于 {time}" : resolve(msg`As of ${{ time: "{time}" }}`),
    tapToConnect: chinese ? "轻点以在 T3 中连接" : resolve(msg`Tap to connect in ${{ app: "T3" }}`),
    providerAccessibility: resolve(
      // oxlint-disable-next-line t3code/no-untranslated-copy -- placeholders the widget fills in
      msg`${{ provider: "{provider}" }}. ${{ detail: "{detail}" }}.`,
    ),
    windowAccessibility: chinese
      ? "{provider}，{window}，剩余百分之{remaining}。{reset}。{detail}。"
      : resolve(
          // oxlint-disable-next-line t3code/no-untranslated-copy -- placeholders the widget fills in
          msg`${{ provider: "{provider}" }}, ${{ window: "{window}" }}, ${{ remaining: "{remaining}" }} percent remaining. ${{ reset: "{reset}" }}. ${{ detail: "{detail}" }}.`,
        ),
    moreInApp: Object.fromEntries(
      Array.from({ length: maxHiddenWindows }, (_, index) => [
        String(index + 1),
        chinese
          ? `另有 ${index + 1} 项，请在 T3 查看`
          : resolve(msg`${{ count: index + 1 }} more in ${{ app: "T3" }}`),
      ]),
    ),
  };
}

function subscriptionUsageProps(
  accounts: readonly LimitAccount[],
  now: number,
  configuredDrivers: ReadonlySet<string>,
  maxWindowsPerProvider: number,
  language: UiLocale,
  resolve: MessageResolver,
): SubscriptionUsageSnapshot {
  const t = translateUi.bind(null, language);
  const chinese = language === "zh-CN";
  const pools = collectLimitPools(accounts, now);
  const checked = accounts
    .filter((account) => account.driver === "codex" || account.driver === "claudeAgent")
    .map((account) => Date.parse(account.limits.checkedAt));
  return {
    checkedAt: checked.length > 0 && checked.every(Number.isFinite) ? Math.min(...checked) : 0,
    providers: (["codex", "claudeAgent"] as const)
      .filter(
        (driver) =>
          configuredDrivers.has(driver) || accounts.some((account) => account.driver === driver),
      )
      .map((driver) => {
        const pool = pools.find((candidate) => candidate.driver === driver);
        const name = driver === "codex" ? "Codex" : "Claude";
        const kind = driver === "codex" ? "codex" : "claude";
        const colors = { light: providerColors("light")[kind], dark: providerColors("dark")[kind] };
        if (!pool)
          return {
            name,
            colors,
            detail: t("No limits available"),
            windows: [],
            expiresAt: 0,
            totalWindows: 0,
          };
        const checkedAt = Math.min(...pool.accounts.map((a) => Date.parse(a.limits.checkedAt)));
        const expiresAt = Math.min(
          checkedAt + SNAPSHOT_MAX_AGE,
          ...pool.windows.flatMap((window) =>
            window.resets.filter(isUpcoming).map((reset) => reset.at),
          ),
        );
        const fresh = Number.isFinite(expiresAt) && expiresAt > now;
        const sortedWindows = [...pool.windows].sort(
          (a, b) => a.remainingPercent - b.remainingPercent,
        );
        const selectedWindows = [
          ...new Set([
            sortedWindows.find((window) => window.kind === "session"),
            sortedWindows.find((window) => window.kind === "weekly"),
            ...sortedWindows,
          ]),
        ]
          .filter((window) => window !== undefined)
          .slice(0, maxWindowsPerProvider)
          .sort((a, b) => a.remainingPercent - b.remainingPercent);
        return {
          name,
          colors,
          detail: !fresh
            ? t("Open T3 to refresh")
            : pool.accounts.length > 1
              ? chinese
                ? t("{count} accounts · pooled", { count: pool.accounts.length })
                : resolve(
                    msg`${plural(
                      { count: pool.accounts.length },
                      {
                        one: part`${{ count: pool.accounts.length }} account · pooled`,
                        other: part`${{ count: pool.accounts.length }} accounts · pooled`,
                      },
                    )}`,
                  )
              : t("Subscription remaining"),
          expiresAt: fresh ? expiresAt : 0,
          totalWindows: fresh ? pool.windows.length : 0,
          windows: fresh
            ? selectedWindows.map((window) => ({
                kind: window.kind,
                label: t(window.label),
                remaining: Math.round(window.remainingPercent),
                reset: window.resets[0]
                  ? `${t(isUpcoming(window.resets[0]) ? "Next reset" : "Reset")} ${resetTime(window.resets[0].at, language)}`
                  : t("Reset time unavailable"),
                accounts: widgetAccounts(window, language, resolve),
              }))
            : [],
        };
      }),
  };
}

export function buildSubscriptionUsageSnapshot(
  presentations: LimitPresentations,
  url: string,
  maxWindowsPerProvider = 6,
  language: UiLocale = "en",
  resolve: MessageResolver = mSource,
): SubscriptionUsageSnapshot {
  const configuredDrivers = new Set(
    [...presentations.values()].flatMap((presentation) =>
      (presentation.serverConfig?.providers ?? [])
        // Servers report default-enabled drivers even when their CLI is missing.
        .filter(
          (provider) =>
            provider.enabled &&
            provider.installed &&
            provider.usageLimits?.unavailable?.reason !== "unsupported",
        )
        .map((provider) => provider.driver),
    ),
  );
  const props = subscriptionUsageProps(
    collectLimitAccounts(presentations),
    0,
    configuredDrivers,
    maxWindowsPerProvider,
    language,
    resolve,
  );
  return {
    ...props,
    language,
    url,
    // The Android widget counts hidden rows across providers, a note row included.
    text: subscriptionUsageText(
      language,
      resolve,
      props.providers.reduce((sum, provider) => sum + Math.max(1, provider.totalWindows), 0),
    ),
  };
}

export function subscriptionUsageTimeline(snapshot: SubscriptionUsageSnapshot, now: number) {
  const deadlines = [...new Set(snapshot.providers.map((p) => p.expiresAt))]
    .filter((deadline) => deadline > now)
    .sort((a, b) => a - b);
  return [now, ...deadlines].map((date) => ({
    date: new Date(date),
    props: {
      ...snapshot,
      providers: snapshot.providers.map((provider) =>
        provider.windows.length > 0 && provider.expiresAt <= date
          ? {
              ...provider,
              detail:
                snapshot.text?.refresh ??
                translateUi(snapshot.language ?? "en", "Open T3 to refresh"),
              windows: [],
              totalWindows: 0,
            }
          : provider,
      ),
    },
  }));
}
