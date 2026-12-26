import {
  PROVIDER_DISPLAY_NAMES,
  type ProviderDriverKind,
  type UsageProviderKind,
} from "@t3tools/contracts";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
  remainingPercent,
  type LimitAccount,
  type LimitPoolWindow,
  type LimitPresentations,
} from "@t3tools/shared/usageLimits";
import { msg, part, plural } from "gt-i18n";

import { m, type MessageResolver } from "../i18n/messages.ts";
import type { WidgetTheme } from "./widgetTheme.ts";

export interface SubscriptionUsageText {
  readonly refresh: string;
  readonly noSessionLimit: string;
  readonly noWeeklyLimit: string;
  readonly subscriptionRemaining: string;
  readonly percentLeft: string;
  readonly windowPercentLeft: string;
  readonly left: string;
  readonly notApplicable: string;
  readonly openApp: string;
  readonly noLimits: string;
  readonly asOf: string;
  readonly tapToConnect: string;
  readonly providerAccessibility: string;
  readonly windowAccessibility: string;
  readonly moreInApp: Readonly<Record<string, string>>;
}

export interface WidgetLimitAccount {
  readonly name: string;
  readonly color?: string;
  readonly remaining?: number;
  readonly refill?: number;
  readonly resetsAt?: number;
  readonly reset?: string;
  readonly durationMs?: number;
}

export interface SubscriptionUsageSnapshot {
  readonly theme?: WidgetTheme;
  readonly url?: string;
  readonly text?: SubscriptionUsageText;
  readonly checkedAt: number;
  readonly providers: ReadonlyArray<{
    readonly name: string;
    readonly colors?: { readonly light: string; readonly dark: string };
    readonly detail: string;
    readonly windows: ReadonlyArray<{
      readonly kind?: string;
      readonly label: string;
      readonly remaining: number;
      readonly reset: string;
      readonly accounts?: ReadonlyArray<WidgetLimitAccount>;
    }>;
    readonly expiresAt: number;
    readonly totalWindows: number;
  }>;
}

const SNAPSHOT_MAX_AGE = 15 * 60_000;
export const WIDGET_REFRESH_INTERVAL = 5 * 60_000;

const PROVIDER_WIDGET_COLORS: Record<
  UsageProviderKind,
  { readonly light: string; readonly dark: string }
> = {
  claude: { light: "#d97757", dark: "#d97757" },
  codex: { light: "#3c3c43", dark: "#e6e6e6" },
  grok: { light: "#52525b", dark: "#a1a1aa" },
  cursor: { light: "#8b8b8b", dark: "#8b8b8b" },
  opencode: { light: "#5b9bbd", dark: "#5b9bbd" },
  antigravity: { light: "#8c7bd1", dark: "#8c7bd1" },
  pi: { light: "#4d9f8a", dark: "#4d9f8a" },
  muse: { light: "#0866ff", dark: "#0866ff" },
};

const WIDGET_PROVIDER_ORDER = [
  "codex",
  "claudeAgent",
  "grok",
  "cursor",
  "opencode",
  "antigravity",
  "pi",
  "muse",
] as const;

function widgetProviderKind(driver: string): UsageProviderKind | null {
  if (driver === "claudeAgent") return "claude";
  return driver in PROVIDER_WIDGET_COLORS ? (driver as UsageProviderKind) : null;
}

function widgetProviderName(driver: string): string {
  return PROVIDER_DISPLAY_NAMES[driver as ProviderDriverKind] ?? driver;
}

export function createWidgetRefresher<Id>(refresh: (id: Id) => Promise<unknown>) {
  const attempted = new Map<Id, number>();
  const pending = new Set<Id>();
  const run = async (connected: ReadonlyArray<Id>, now: number) => {
    await Promise.allSettled(
      connected.map(async (id) => {
        if (pending.has(id) || now - (attempted.get(id) ?? -Infinity) < WIDGET_REFRESH_INTERVAL) {
          return;
        }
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
    /** Lets the next run refresh every environment, for a widget the user just added. */
    resetCooldown: () => attempted.clear(),
  });
}

// Widget snapshots must not persist account emails.
function accountName(account: LimitAccount, resolve: MessageResolver): string {
  if (account.displayName && !account.displayName.includes("@")) return account.displayName;
  const email = account.email ?? account.displayName;
  if (!email?.includes("@")) {
    return resolve(msg({ context: "an unnamed provider account" })`Account`);
  }
  const [local = "", domain = ""] = email.split("@");
  return `${local[0] ?? ""}${domain[0] ?? ""}`.toUpperCase();
}

// toLocaleString builds a new ICU NSDateFormatter per call, which costs milliseconds on Hermes.
let timeFormatter: Intl.DateTimeFormat | undefined;
let weekdayTimeFormatter: Intl.DateTimeFormat | undefined;
let monthDayFormatter: Intl.DateTimeFormat | undefined;
let resetTimeFormatter: Intl.DateTimeFormat | undefined;

function clockLabel(at: number, from: number): string {
  const atDate = new Date(at);
  const fromDate = new Date(from);
  if (
    atDate.getFullYear() === fromDate.getFullYear() &&
    atDate.getMonth() === fromDate.getMonth() &&
    atDate.getDate() === fromDate.getDate()
  ) {
    timeFormatter ??= new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
    return timeFormatter.format(atDate);
  }
  if (at - from < 6 * 86_400_000) {
    weekdayTimeFormatter ??= new Intl.DateTimeFormat(undefined, {
      weekday: "short",
      hour: "numeric",
      minute: "2-digit",
    });
    return weekdayTimeFormatter.format(atDate);
  }
  monthDayFormatter ??= new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
  return monthDayFormatter.format(atDate);
}

function widgetAccounts(window: LimitPoolWindow, resolve: MessageResolver): WidgetLimitAccount[] {
  const bases = window.columns.map((column) => accountName(column.account, resolve));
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
    const account = { name, ...(color ? { color } : {}) };
    if (column.window === null) return account;
    const checkedAt = Date.parse(column.account.limits.checkedAt);
    const resetsAt = column.window.resetsAt ? Date.parse(column.window.resetsAt) : NaN;
    const reset = resetsAt > checkedAt;
    return {
      ...account,
      remaining: remainingPercent(column.window),
      refill: reset ? column.refillPercent : 0,
      ...(reset
        ? {
            resetsAt,
            reset: clockLabel(resetsAt, checkedAt),
          }
        : {}),
      ...(column.window.windowDurationMins
        ? { durationMs: column.window.windowDurationMins * 60_000 }
        : {}),
    };
  });
}

const isUpcoming = (reset: LimitPoolWindow["resets"][number]) =>
  reset.at > Date.parse(reset.member.account.limits.checkedAt);

const resetTime = (at: number) => {
  resetTimeFormatter ??= new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  return resetTimeFormatter.format(new Date(at));
};

function subscriptionUsageText(
  resolve: MessageResolver,
  maxHiddenWindows: number,
): SubscriptionUsageText {
  return {
    refresh: resolve(msg`Open ${{ app: "T3" }} to refresh`),
    noSessionLimit: resolve(msg("No session limit reported")),
    noWeeklyLimit: resolve(msg("No weekly limit reported")),
    subscriptionRemaining: resolve(msg("Subscription remaining")),
    percentLeft: resolve(msg`${{ remaining: "{remaining}" }}% left`),
    windowPercentLeft: resolve(
      msg`${{ window: "{window}" }} · ${{ remaining: "{remaining}" }}% left`,
    ),
    left: resolve(msg({ context: "follows a bold percentage, as in 40% left" })`left`),
    notApplicable: resolve(msg({ context: "no usage limit for the chosen period" })`N/A`),
    openApp: resolve(msg`Open ${{ app: "T3" }}`),
    noLimits: resolve(msg("No subscription limits available.")),
    asOf: resolve(msg`As of ${{ time: "{time}" }}`),
    tapToConnect: resolve(msg`Tap to connect in ${{ app: "T3" }}`),
    providerAccessibility: resolve(
      // oxlint-disable-next-line t3code/no-untranslated-copy -- placeholders the widget fills in
      msg`${{ provider: "{provider}" }}. ${{ detail: "{detail}" }}.`,
    ),
    windowAccessibility: resolve(
      // oxlint-disable-next-line t3code/no-untranslated-copy -- placeholders the widget fills in
      msg`${{ provider: "{provider}" }}, ${{ window: "{window}" }}, ${{ remaining: "{remaining}" }} percent remaining. ${{ reset: "{reset}" }}. ${{ detail: "{detail}" }}.`,
    ),
    moreInApp: Object.fromEntries(
      Array.from({ length: maxHiddenWindows }, (_, index) => [
        String(index + 1),
        resolve(
          msg`${plural(
            { count: index + 1 },
            {
              one: part`${{ count: index + 1 }} more in ${{ app: "T3" }}`,
              other: part`${{ count: index + 1 }} more in ${{ app: "T3" }}`,
            },
          )}`,
        ),
      ]),
    ),
  };
}

function subscriptionUsageProps(
  accounts: ReadonlyArray<LimitAccount>,
  now: number,
  configuredDrivers: ReadonlySet<string>,
  maxWindowsPerProvider: number,
  resolve: MessageResolver,
): SubscriptionUsageSnapshot {
  const pools = collectLimitPools(accounts, now);
  const drivers = [
    ...new Set([
      ...WIDGET_PROVIDER_ORDER,
      ...configuredDrivers,
      ...accounts.map((account) => account.driver),
    ]),
  ].filter(
    (driver) =>
      configuredDrivers.has(driver) || accounts.some((account) => account.driver === driver),
  );
  const activeDrivers = new Set(drivers);
  const checked = accounts
    .filter((account) => activeDrivers.has(account.driver))
    .map((account) => Date.parse(account.limits.checkedAt));
  return {
    checkedAt: checked.length > 0 && checked.every(Number.isFinite) ? Math.min(...checked) : 0,
    providers: drivers.map((driver) => {
      const pool = pools.find((candidate) => candidate.driver === driver);
      const name = widgetProviderName(driver);
      const kind = widgetProviderKind(driver);
      const colors = kind ? PROVIDER_WIDGET_COLORS[kind] : undefined;
      if (!pool) {
        return {
          name,
          ...(colors ? { colors } : {}),
          detail: resolve(msg("No limits available")),
          windows: [],
          expiresAt: 0,
          totalWindows: 0,
        };
      }
      const checkedAt = Math.min(...pool.accounts.map((a) => Date.parse(a.limits.checkedAt)));
      const displayWindows = displayLimitWindows(pool);
      const expiresAt = Math.min(
        checkedAt + SNAPSHOT_MAX_AGE,
        ...displayWindows.flatMap((window) =>
          window.resets.filter(isUpcoming).map((reset) => reset.at),
        ),
      );
      const fresh = Number.isFinite(expiresAt) && expiresAt > now;
      const sortedWindows = [...displayWindows].sort(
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
        ...(colors ? { colors } : {}),
        detail: !fresh
          ? resolve(msg`Open ${{ app: "T3" }} to refresh`)
          : pool.accounts.length > 1
            ? resolve(
                msg`${plural(
                  { count: pool.accounts.length },
                  {
                    one: part`${{ count: pool.accounts.length }} account · pooled`,
                    other: part`${{ count: pool.accounts.length }} accounts · pooled`,
                  },
                )}`,
              )
            : resolve(msg("Subscription remaining")),
        expiresAt: fresh ? expiresAt : 0,
        totalWindows: fresh ? displayWindows.length : 0,
        windows: fresh
          ? selectedWindows.map((window) => ({
              kind: window.kind,
              label: window.label,
              remaining: Math.round(window.remainingPercent),
              reset: window.resets[0]
                ? isUpcoming(window.resets[0])
                  ? resolve(msg`Next reset ${{ time: resetTime(window.resets[0].at) }}`)
                  : resolve(msg`Reset ${{ time: resetTime(window.resets[0].at) }}`)
                : resolve(msg("Reset time unavailable")),
              accounts: widgetAccounts(window, resolve),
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
  resolve: MessageResolver = m,
): SubscriptionUsageSnapshot {
  const configuredDrivers = new Set(
    [...presentations.values()].flatMap((presentation) =>
      (presentation.serverConfig?.providers ?? [])
        .filter(
          (provider) =>
            provider.enabled &&
            provider.installed &&
            provider.usageLimits?.unavailable?.reason !== "unsupported" &&
            (provider.usageLimits !== undefined ||
              provider.driver === "codex" ||
              provider.driver === "claudeAgent"),
        )
        .map((provider) => provider.driver),
    ),
  );
  const props = subscriptionUsageProps(
    collectLimitAccounts(presentations),
    0,
    configuredDrivers,
    maxWindowsPerProvider,
    resolve,
  );
  return {
    ...props,
    url,
    text: subscriptionUsageText(
      resolve,
      props.providers.reduce((sum, provider) => sum + Math.max(1, provider.totalWindows), 0),
    ),
  };
}

/** Future provider expiry timestamps for OS widget expiry wakeups (Android AlarmManager / iOS timeline). */
export function subscriptionUsageDeadlines(
  snapshot: SubscriptionUsageSnapshot,
  now: number,
): number[] {
  return [...new Set(snapshot.providers.map((provider) => provider.expiresAt))]
    .filter((deadline) => deadline > now)
    .sort((a, b) => a - b);
}
