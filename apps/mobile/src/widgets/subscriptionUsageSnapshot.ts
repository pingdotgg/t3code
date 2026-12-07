import { providerClients } from "@t3tools/client-runtime/provider-clients";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import { ProviderDriverKind, type ServerProvider } from "@t3tools/contracts";
import {
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
  remainingPercent,
  type LimitAccount,
  type LimitPool,
  type LimitPoolWindow,
  type LimitPresentations,
} from "@t3tools/shared/usageLimits";
import { msg, plural, part } from "gt-react-native";

import { m, type MessageResolver } from "../i18n/messages";

import { providerColors } from "../features/usage/providerColors";
import { antigravityQuotaWindow, isAntigravitySource } from "../features/usage/quotaPace";
import {
  driverProviderKey,
  httpSourceProviderKey,
  orderUsageLimitSections,
  visibleHttpQuotaAccounts,
  visiblePoolWindows,
  type CollectedHttpQuotaSource,
  type UsageLimitsPreferences,
} from "../features/usage/usageLimitsPreferences";
import type { WidgetTheme } from "./widgetTheme";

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
  theme?: WidgetTheme;
  url?: string;
  text?: SubscriptionUsageText;
  checkedAt: number;
  providers: Array<{
    id?: string;
    name: string;
    colors?: { light: string; dark: string };
    detail: string;
    windows: Array<{
      id?: string;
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
const EMAIL_SUBSTRING = /[A-Z0-9._%+-]+@[A-Z0-9.-]+/gi;

function redactAccountLabel(label: string | null | undefined, resolve: MessageResolver): string {
  if (label && !label.includes("@")) return label;
  if (!label?.includes("@")) {
    return resolve(msg({ context: "an unnamed provider account" })`Account`);
  }
  const [local = "", domain = ""] = label.split("@");
  return `${local[0] ?? ""}${domain[0] ?? ""}`.toUpperCase();
}

function sanitizeWidgetText(value: string, resolve: MessageResolver): string {
  if (!value.includes("@")) return value;
  const replaced = value.replace(EMAIL_SUBSTRING, (match) => redactAccountLabel(match, resolve));
  return replaced.includes("@") ? redactAccountLabel(replaced, resolve) : replaced;
}

function opaqueWidgetHash(input: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function accountName(account: LimitAccount, resolve: MessageResolver) {
  if (account.displayName && !account.displayName.includes("@")) return account.displayName;
  return redactAccountLabel(account.email ?? account.displayName, resolve);
}

function clockLabel(at: number, from: number) {
  const time = { hour: "numeric", minute: "2-digit" } as const;
  if (new Date(at).toDateString() === new Date(from).toDateString())
    return new Date(at).toLocaleTimeString(undefined, time);
  return new Date(at).toLocaleString(
    undefined,
    at - from < 6 * 86_400_000 ? { weekday: "short", ...time } : { month: "short", day: "numeric" },
  );
}

function widgetAccounts(window: LimitPoolWindow, resolve: MessageResolver): WidgetLimitAccount[] {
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
        reset: clockLabel(resetsAt, checkedAt),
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

const resetTime = (at: number) =>
  new Date(at).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

function widgetProviderName(driver: ServerProvider["driver"]): string {
  if (driver === "codex") return "Codex";
  if (driver === "claudeAgent") return "Claude";
  return providerClients.get(driver)?.label ?? driver;
}

const WIDGET_PROVIDER_KINDS = [
  "codex",
  "claude",
  "grok",
  "cursor",
  "opencode",
  "antigravity",
  "pi",
  "muse",
] as const;

function widgetProviderColors(driver: ServerProvider["driver"]): { light: string; dark: string } {
  if (driver === "antigravity") {
    return { light: "#23784a", dark: "#67c790" };
  }
  const kind =
    driver === "claudeAgent"
      ? "claude"
      : (WIDGET_PROVIDER_KINDS.find((candidate) => candidate === driver) ?? "codex");
  return {
    light: providerColors("light")[kind],
    dark: providerColors("dark")[kind],
  };
}

function subscriptionUsageText(
  resolve: MessageResolver,
  maxHiddenWindows: number,
): SubscriptionUsageText {
  return {
    refresh: resolve(msg`Open ${{ app: "Halo" }} to refresh`),
    noSessionLimit: resolve(msg("No session limit reported")),
    noWeeklyLimit: resolve(msg("No weekly limit reported")),
    subscriptionRemaining: resolve(msg("Subscription remaining")),
    percentLeft: resolve(msg`${{ remaining: "{remaining}" }}% left`),
    windowPercentLeft: resolve(
      msg`${{ window: "{window}" }} · ${{ remaining: "{remaining}" }}% left`,
    ),
    left: resolve(msg({ context: "follows a bold percentage, as in 40% left" })`left`),
    notApplicable: resolve(msg({ context: "no usage limit for the chosen period" })`N/A`),
    openApp: resolve(msg`Open ${{ app: "Halo" }}`),
    noLimits: resolve(msg("No subscription limits available.")),
    asOf: resolve(msg`As of ${{ time: "{time}" }}`),
    tapToConnect: resolve(msg`Tap to connect in ${{ app: "Halo" }}`),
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
              one: part`${{ count: index + 1 }} more in ${{ app: "Halo" }}`,
              other: part`${{ count: index + 1 }} more in ${{ app: "Halo" }}`,
            },
          )}`,
        ),
      ]),
    ),
  };
}

type WidgetProviderEntry = {
  readonly providerKey: string;
  readonly checkedAt: number | null;
  readonly snapshot: SubscriptionUsageSnapshot["providers"][number];
};

function buildPoolProviderEntry(
  driver: ServerProvider["driver"],
  pool: LimitPool | undefined,
  now: number,
  maxWindowsPerProvider: number,
  hiddenWindows: ReadonlySet<string>,
  resolve: MessageResolver,
): WidgetProviderEntry | null {
  const providerKey = driverProviderKey(driver);
  const name = widgetProviderName(driver);
  const colors = widgetProviderColors(driver);
  if (!pool) {
    return {
      providerKey,
      checkedAt: null,
      snapshot: {
        id: providerKey,
        name,
        colors,
        detail: resolve(msg("No limits available")),
        windows: [],
        expiresAt: 0,
        totalWindows: 0,
      },
    };
  }

  const displayed = displayLimitWindows(pool);
  const visible = visiblePoolWindows(driver, displayed, hiddenWindows);
  if (displayed.length > 0 && visible.length === 0) {
    return null;
  }

  const checkedAt = Math.min(...pool.accounts.map((a) => Date.parse(a.limits.checkedAt)));
  const expiresAt = Math.min(
    checkedAt + SNAPSHOT_MAX_AGE,
    ...visible.flatMap((window) => window.resets.filter(isUpcoming).map((reset) => reset.at)),
  );
  const fresh = Number.isFinite(expiresAt) && expiresAt > now;
  const sortedWindows = [...visible].sort((a, b) => a.remainingPercent - b.remainingPercent);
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
    providerKey,
    checkedAt: Number.isFinite(checkedAt) ? checkedAt : null,
    snapshot: {
      id: providerKey,
      name,
      colors,
      detail: !fresh
        ? resolve(msg`Open ${{ app: "Halo" }} to refresh`)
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
      totalWindows: fresh ? visible.length : 0,
      windows: fresh
        ? selectedWindows.map((window) => ({
            id: `${window.kind}:${window.id}`,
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
    },
  };
}

function buildHttpProviderEntry(
  source: CollectedHttpQuotaSource,
  now: number,
  maxWindowsPerProvider: number,
  hiddenWindows: ReadonlySet<string>,
  resolve: MessageResolver,
): WidgetProviderEntry | null {
  const accounts = visibleHttpQuotaAccounts(source, hiddenWindows);
  if (accounts.length === 0) return null;

  const isAntigravity = isAntigravitySource(source.id, source.rawLabel);
  const colors = isAntigravity
    ? { light: "#23784a", dark: "#67c790" }
    : { light: providerColors("light").codex, dark: providerColors("dark").codex };
  const checkedAt = Date.parse(source.checkedAt);
  const multipleAccounts = accounts.length > 1;

  const flattened = accounts.flatMap((account, accountIndex) => {
    const safeAccount = redactAccountLabel(account.label, resolve);
    return account.windows.map((rawWindow, windowIndex) => {
      const window = antigravityQuotaWindow(rawWindow, isAntigravity);
      const safeWindowLabel = sanitizeWidgetText(window.label, resolve);
      const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
      const upcoming =
        Number.isFinite(resetsAt) && Number.isFinite(checkedAt) && resetsAt > checkedAt;
      const remaining = remainingPercent(window);
      const accountEntry: WidgetLimitAccount = {
        name: safeAccount,
        remaining,
        refill: upcoming ? 100 - remaining : 0,
        ...(upcoming && {
          resetsAt,
          reset: clockLabel(resetsAt, checkedAt),
        }),
        ...(window.windowDurationMins && {
          durationMs: window.windowDurationMins * 60_000,
        }),
      };
      return {
        id: `a${accountIndex}:${window.kind}:${windowIndex}`,
        kind: window.kind,
        label: multipleAccounts ? `${safeAccount} · ${safeWindowLabel}` : safeWindowLabel,
        remaining,
        upcomingResetAt: upcoming ? resetsAt : null,
        reset: Number.isFinite(resetsAt)
          ? upcoming
            ? resolve(msg`Next reset ${{ time: resetTime(resetsAt) }}`)
            : resolve(msg`Reset ${{ time: resetTime(resetsAt) }}`)
          : resolve(msg("Reset time unavailable")),
        accounts: [accountEntry],
      };
    });
  });

  if (flattened.length === 0) return null;

  const upcomingResets = flattened
    .map((window) => window.upcomingResetAt)
    .filter((at): at is number => at !== null);
  const expiresAt = Math.min(checkedAt + SNAPSHOT_MAX_AGE, ...upcomingResets);
  const fresh = Number.isFinite(expiresAt) && expiresAt > now;
  const sortedWindows = [...flattened].sort((a, b) => a.remaining - b.remaining);
  const selectedWindows = [
    ...new Set([
      sortedWindows.find((window) => window.kind === "session"),
      sortedWindows.find((window) => window.kind === "weekly"),
      ...sortedWindows,
    ]),
  ]
    .filter((window) => window !== undefined)
    .slice(0, maxWindowsPerProvider)
    .sort((a, b) => a.remaining - b.remaining);

  return {
    providerKey: httpSourceProviderKey(source.id),
    checkedAt: Number.isFinite(checkedAt) ? checkedAt : null,
    snapshot: {
      id: `http:${opaqueWidgetHash(source.key)}`,
      name: sanitizeWidgetText(source.rawLabel, resolve),
      colors,
      detail: !fresh
        ? resolve(msg`Open ${{ app: "Halo" }} to refresh`)
        : resolve(msg("Subscription remaining")),
      expiresAt: fresh ? expiresAt : 0,
      totalWindows: fresh ? flattened.length : 0,
      windows: fresh ? selectedWindows.map(({ upcomingResetAt: _, ...window }) => window) : [],
    },
  };
}

function subscriptionUsageProps(
  accounts: readonly LimitAccount[],
  httpSources: readonly CollectedHttpQuotaSource[],
  now: number,
  configuredDrivers: ReadonlySet<ServerProvider["driver"]>,
  maxWindowsPerProvider: number,
  resolve: MessageResolver,
  preferences?: UsageLimitsPreferences,
): SubscriptionUsageSnapshot {
  const pools = collectLimitPools(accounts, now);
  const hiddenWindows = new Set(preferences?.hiddenUsageLimitWindows ?? []);

  const driverList: ServerProvider["driver"][] = [];
  const addDriver = (driver: ServerProvider["driver"]) => {
    if (!driverList.includes(driver)) driverList.push(driver);
  };
  for (const primary of [
    ProviderDriverKind.make("codex"),
    ProviderDriverKind.make("claudeAgent"),
  ]) {
    if (configuredDrivers.has(primary) || accounts.some((account) => account.driver === primary)) {
      addDriver(primary);
    }
  }
  for (const pool of pools) {
    addDriver(pool.driver);
  }

  const entries: WidgetProviderEntry[] = [];
  for (const driver of driverList) {
    const pool = pools.find((candidate) => candidate.driver === driver);
    const entry = buildPoolProviderEntry(
      driver,
      pool,
      now,
      maxWindowsPerProvider,
      hiddenWindows,
      resolve,
    );
    if (entry !== null) entries.push(entry);
  }
  for (const source of httpSources) {
    const entry = buildHttpProviderEntry(
      source,
      now,
      maxWindowsPerProvider,
      hiddenWindows,
      resolve,
    );
    if (entry !== null) entries.push(entry);
  }

  const orderedEntries = orderUsageLimitSections(entries, preferences?.usageLimitsProviderOrder);
  const checkedTimes = orderedEntries
    .map((entry) => entry.checkedAt)
    .filter((value): value is number => value !== null && Number.isFinite(value));

  return {
    checkedAt: checkedTimes.length > 0 ? Math.min(...checkedTimes) : 0,
    providers: orderedEntries.map((entry) => entry.snapshot),
  };
}

export function buildSubscriptionUsageSnapshot(
  presentations: LimitPresentations,
  url: string,
  maxWindowsPerProvider = 6,
  resolve: MessageResolver = m,
  preferences?: UsageLimitsPreferences,
): SubscriptionUsageSnapshot {
  const configuredDrivers = new Set<ServerProvider["driver"]>(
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
    collectHttpQuotaSources(presentations),
    0,
    configuredDrivers,
    maxWindowsPerProvider,
    resolve,
    preferences,
  );
  return {
    ...props,
    url,
    // The Android widget counts hidden rows across providers, a note row included.
    text: subscriptionUsageText(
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
              detail: snapshot.text?.refresh ?? m(msg`Open ${{ app: "Halo" }} to refresh`),
              windows: [],
              totalWindows: 0,
            }
          : provider,
      ),
    },
  }));
}
