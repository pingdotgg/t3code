import { providerClients } from "@t3tools/client-runtime/provider-clients";
import type { ServerProvider, ServerProviderUsageWindow } from "@t3tools/contracts";
import {
  displayLimitWindows,
  type LimitPool,
  type LimitPoolWindow,
  type collectHttpQuotaSources,
} from "@t3tools/shared/usageLimits";

import { antigravityQuotaWindow, isAntigravitySource } from "./quotaPace";

const FIVE_HOUR_WINDOW_MINS = 300;

export interface UsageLimitsPreferences {
  readonly usageLimitsProviderOrder?: readonly string[];
  readonly hiddenUsageLimitWindows?: readonly string[];
}

export type CollectedHttpQuotaSource = ReturnType<typeof collectHttpQuotaSources>[number];

export type UsageLimitSection =
  | {
      readonly kind: "pool";
      readonly key: string;
      readonly providerKey: string;
      readonly label: string;
      readonly driver: ServerProvider["driver"];
      readonly pool: LimitPool;
      readonly windows: readonly LimitPoolWindow[];
    }
  | {
      readonly kind: "http";
      readonly key: string;
      readonly providerKey: string;
      readonly label: string;
      readonly isAntigravity: boolean;
      readonly source: CollectedHttpQuotaSource;
    };

export interface UsageLimitWindowDescriptor {
  readonly key: string;
  readonly label: string;
  readonly accountLabel?: string;
  readonly isFiveHour: boolean;
}

function sanitizeStringList(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

export function sanitizeUsageLimitsPreferences(
  parsed: UsageLimitsPreferences,
): UsageLimitsPreferences {
  const usageLimitsProviderOrder = sanitizeStringList(parsed.usageLimitsProviderOrder);
  const hiddenUsageLimitWindows = sanitizeStringList(parsed.hiddenUsageLimitWindows);
  return {
    ...(usageLimitsProviderOrder !== undefined ? { usageLimitsProviderOrder } : {}),
    ...(hiddenUsageLimitWindows !== undefined ? { hiddenUsageLimitWindows } : {}),
  };
}

export function driverProviderKey(driver: ServerProvider["driver"]): string {
  return `driver:${driver}`;
}

export function httpSourceProviderKey(sourceId: string): string {
  return `http:${sourceId}`;
}

export function poolWindowPreferenceKey(
  driver: ServerProvider["driver"],
  window: { readonly id: string; readonly kind: ServerProviderUsageWindow["kind"] },
): string {
  return `${driverProviderKey(driver)}::${window.kind}:${window.id}`;
}

export function httpWindowPreferenceKey(
  sourceId: string,
  accountId: string,
  window: { readonly id: string; readonly kind: ServerProviderUsageWindow["kind"] },
): string {
  return `${httpSourceProviderKey(sourceId)}::${accountId}:${window.kind}:${window.id}`;
}

/**
 * Checks whether a raw `ServerProviderUsageWindow` (from `provider.usageLimits.windows`) is
 * hidden by the user's window preference keys (which use pooled `LimitPoolWindow` ids).
 */
export function isRawProviderWindowHidden(
  driver: ServerProvider["driver"],
  window: { readonly id: string; readonly kind: ServerProviderUsageWindow["kind"] },
  hiddenWindows: ReadonlySet<string> | undefined,
): boolean {
  if (!hiddenWindows || hiddenWindows.size === 0) return false;
  if (hiddenWindows.has(poolWindowPreferenceKey(driver, window))) return true;
  if (driver === "codex") {
    // `poolWindows` collapses Codex's primary/secondary slot ids into the window kind ("session"/"weekly").
    const kindPooledKey = poolWindowPreferenceKey(driver, { kind: window.kind, id: window.kind });
    if (hiddenWindows.has(kindPooledKey)) return true;
    const nestedKey = poolWindowPreferenceKey(driver, {
      kind: window.kind,
      id: `${window.kind}:${window.id}`,
    });
    if (hiddenWindows.has(nestedKey)) return true;
  }
  return false;
}

function isFiveHourLimitWindow(window: {
  readonly kind: ServerProviderUsageWindow["kind"];
  readonly windowDurationMins?: number;
}): boolean {
  return window.kind === "session" || window.windowDurationMins === FIVE_HOUR_WINDOW_MINS;
}

export function collectUsageLimitSections(
  pools: readonly LimitPool[],
  quotaSources: readonly CollectedHttpQuotaSource[],
): readonly UsageLimitSection[] {
  const httpSections: UsageLimitSection[] = quotaSources.map((source) => ({
    kind: "http",
    key: source.key,
    providerKey: httpSourceProviderKey(source.id),
    label: source.label,
    isAntigravity: isAntigravitySource(source.id, source.rawLabel),
    source,
  }));
  const poolSections: UsageLimitSection[] = pools.map((pool) => ({
    kind: "pool",
    key: driverProviderKey(pool.driver),
    providerKey: driverProviderKey(pool.driver),
    label: providerClients.get(pool.driver)?.label ?? pool.driver,
    driver: pool.driver,
    pool,
    windows: displayLimitWindows(pool),
  }));
  return [...httpSections, ...poolSections];
}

export function orderUsageLimitSections<T extends { readonly providerKey: string }>(
  sections: readonly T[],
  providerOrder: readonly string[] | undefined,
): readonly T[] {
  if (!providerOrder || providerOrder.length === 0 || sections.length <= 1) {
    return sections;
  }
  const rank = new Map<string, number>();
  for (let index = 0; index < providerOrder.length; index += 1) {
    const key = providerOrder[index];
    if (key !== undefined && !rank.has(key)) {
      rank.set(key, index);
    }
  }
  // Hermes lacks Array.prototype.toSorted.
  return sections
    .map((section, originalIndex) => ({
      section,
      originalIndex,
      orderIndex: rank.get(section.providerKey) ?? Number.POSITIVE_INFINITY,
    }))
    .sort(
      (left, right) =>
        left.orderIndex - right.orderIndex || left.originalIndex - right.originalIndex,
    )
    .map((entry) => entry.section);
}

export function describeSectionWindows(
  section: UsageLimitSection,
  resolvePoolWindowLabel?: (driver: ServerProvider["driver"], window: LimitPoolWindow) => string,
): readonly UsageLimitWindowDescriptor[] {
  if (section.kind === "pool") {
    return section.windows.map((window) => ({
      key: poolWindowPreferenceKey(section.driver, window),
      label: resolvePoolWindowLabel?.(section.driver, window) ?? window.label,
      isFiveHour: isFiveHourLimitWindow({
        kind: window.kind,
        windowDurationMins: window.members[0]?.window.windowDurationMins,
      }),
    }));
  }
  const accounts = section.source.quotaAccounts ?? [];
  const multipleAccounts = accounts.length > 1;
  return accounts.flatMap((account) =>
    account.windows.map((rawWindow) => {
      const normalized = antigravityQuotaWindow(rawWindow, section.isAntigravity);
      return {
        key: httpWindowPreferenceKey(section.source.id, account.id, rawWindow),
        label: rawWindow.label,
        ...(multipleAccounts ? { accountLabel: account.label } : {}),
        isFiveHour: isFiveHourLimitWindow(normalized),
      };
    }),
  );
}

export function visiblePoolWindows(
  driver: ServerProvider["driver"],
  windows: readonly LimitPoolWindow[],
  hiddenWindows: ReadonlySet<string>,
): readonly LimitPoolWindow[] {
  if (hiddenWindows.size === 0) return windows;
  return windows.filter((window) => !hiddenWindows.has(poolWindowPreferenceKey(driver, window)));
}

export function visibleHttpQuotaAccounts(
  source: CollectedHttpQuotaSource,
  hiddenWindows: ReadonlySet<string>,
) {
  const accounts = source.quotaAccounts ?? [];
  if (hiddenWindows.size === 0) return accounts;
  return accounts
    .map((account) => ({
      ...account,
      windows: account.windows.filter(
        (window) => !hiddenWindows.has(httpWindowPreferenceKey(source.id, account.id, window)),
      ),
    }))
    .filter((account) => account.windows.length > 0);
}

export function moveProviderKeyOrder(
  visibleProviderKeys: readonly string[],
  savedOrder: readonly string[] | undefined,
  fromIndex: number,
  toIndex: number,
): readonly string[] {
  if (
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= visibleProviderKeys.length ||
    toIndex >= visibleProviderKeys.length ||
    fromIndex === toIndex
  ) {
    return savedOrder ?? visibleProviderKeys;
  }
  const reorderedVisible = [...visibleProviderKeys];
  const [moved] = reorderedVisible.splice(fromIndex, 1);
  if (moved === undefined) return savedOrder ?? visibleProviderKeys;
  reorderedVisible.splice(toIndex, 0, moved);

  // Reorder visible providers strictly within their existing slots in the saved global order
  // so filtered-out or disconnected providers stay in place.
  const visibleSet = new Set(reorderedVisible);
  const baseOrder = [
    ...(savedOrder ?? []),
    ...visibleProviderKeys.filter((key) => !(savedOrder ?? []).includes(key)),
  ];
  const nextOrder = [...baseOrder];
  let visibleCursor = 0;
  for (let index = 0; index < nextOrder.length; index += 1) {
    if (visibleSet.has(nextOrder[index]!)) {
      nextOrder[index] = reorderedVisible[visibleCursor]!;
      visibleCursor += 1;
    }
  }
  return nextOrder;
}

export function setWindowKeyHidden(
  hiddenKeys: readonly string[] | undefined,
  windowKey: string,
  hidden: boolean,
): readonly string[] {
  const next = new Set(hiddenKeys ?? []);
  if (hidden) next.add(windowKey);
  else next.delete(windowKey);
  return [...next];
}

export function setFiveHourWindowsHidden(
  hiddenKeys: readonly string[] | undefined,
  sections: readonly UsageLimitSection[],
  hidden: boolean,
): readonly string[] {
  const next = new Set(hiddenKeys ?? []);
  for (const section of sections) {
    for (const descriptor of describeSectionWindows(section)) {
      if (!descriptor.isFiveHour) continue;
      if (hidden) next.add(descriptor.key);
      else next.delete(descriptor.key);
    }
  }
  return [...next];
}

export function fiveHourVisibilitySummary(
  hiddenKeys: ReadonlySet<string>,
  sections: readonly UsageLimitSection[],
): { readonly hasFiveHour: boolean; readonly anyVisible: boolean } {
  let hasFiveHour = false;
  let anyVisible = false;
  for (const section of sections) {
    for (const descriptor of describeSectionWindows(section)) {
      if (!descriptor.isFiveHour) continue;
      hasFiveHour = true;
      if (!hiddenKeys.has(descriptor.key)) {
        anyVisible = true;
      }
    }
  }
  return { hasFiveHour, anyVisible };
}

export function isUsageLimitsCustomized(prefs: UsageLimitsPreferences | undefined): boolean {
  if (!prefs) return false;
  return (
    (prefs.usageLimitsProviderOrder?.length ?? 0) > 0 ||
    (prefs.hiddenUsageLimitWindows?.length ?? 0) > 0
  );
}
