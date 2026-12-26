import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import {
  antigravityWindowGroup,
  displayLimitWindows,
  limitPlanWeights,
  type LimitAccount,
  type LimitPool,
  type LimitPoolMember,
  type LimitPoolWindow,
  paceOf,
  paceRemainingPercent,
  remainingPercent,
  resetMillis,
  usageWindowExpired,
} from "./usageLimits.ts";

const isScoped = (window: ServerProviderUsageWindow) =>
  window.id.startsWith("seven_day_") ||
  window.modelIds !== undefined ||
  window.providerIds !== undefined;

function isGeneral(account: LimitAccount, window: ServerProviderUsageWindow) {
  if (account.driver === "claudeAgent") {
    return window.id === "five_hour" || window.id === "seven_day";
  }
  if (account.driver === "codex" && window.id === "individual") {
    return !account.limits.windows.some((w) => w.id === "primary" || w.id === "secondary");
  }
  return !isScoped(window);
}

function modelFamily(account: LimitAccount, window: ServerProviderUsageWindow) {
  return account.driver === "antigravity" ? antigravityWindowGroup(window).key : window.id;
}

function access(account: LimitAccount, expected: ReadonlySet<string> | undefined, now: number) {
  const cutoff = Math.max(now, Date.parse(account.limits.checkedAt));
  const general = account.limits.windows.filter((w) => isGeneral(account, w));
  const checks = general.length ? general : account.limits.windows;
  const incomplete =
    expected !== undefined &&
    !general.some((w) => w.kind === "monthly") &&
    ((expected.has("session") && !general.some((w) => w.kind === "session")) ||
      (expected.has("weekly") && !general.some((w) => w.kind === "weekly")));

  const independent =
    account.driver === "antigravity" ||
    account.driver === "cursor" ||
    (account.driver === "opencode" && !general.length);
  // Each family waits for its last blocker. The account can serve work as soon as any family can.
  const byFamily = independent ? new Map<string, number | "stale">() : null;
  const empty: ServerProviderUsageWindow[] = [];
  let stale = false;
  let blockedUntil = 0;
  for (const w of checks) {
    const expired = usageWindowExpired(w, cutoff);
    const spent = !expired && w.usedPercent >= 100;
    if (spent) empty.push(w);
    const until = spent ? (resetMillis(w) ?? Infinity) : 0;
    if (byFamily && !(account.driver === "cursor" && w.id === "totalPercentUsed")) {
      const family = modelFamily(account, w);
      const previous = byFamily.get(family) ?? 0;
      byFamily.set(family, expired || previous === "stale" ? "stale" : Math.max(previous, until));
    } else {
      stale ||= expired;
      blockedUntil = Math.max(blockedUntil, until);
    }
  }
  let staleFamily = false;
  if (byFamily?.size) {
    const current = [...byFamily.values()].filter((at) => at !== "stale");
    stale ||= current.length === 0;
    staleFamily = current.length < byFamily.size;
    blockedUntil = Math.max(blockedUntil, Math.min(...current));
  }
  const partial = (staleFamily || empty.length > 0) && blockedUntil === 0;
  const status = stale
    ? "stale"
    : partial
      ? "partial"
      : empty.length
        ? "blocked"
        : incomplete || (!general.length && !independent)
          ? "unknown"
          : "ready";
  const readyAt = stale || incomplete || status === "unknown" ? Infinity : blockedUntil;
  return { cutoff, status, empty, readyAt, byFamily, incomplete } as const;
}

function limitCell(member: LimitPoolMember, row: ReturnType<typeof access>, now: number) {
  const { reported: window, account } = member;
  const at = resetMillis(window);
  const stale = usageWindowExpired(window, row.cutoff);
  const scoped = account.driver === "claudeAgent" && isScoped(window);
  const blockers = row.empty.filter((empty) => {
    if (scoped) return true;
    if (account.driver === "opencode" && window.id === "go_rolling") {
      return empty.id === "go_weekly" || empty.id === "go_monthly";
    }
    if (window.kind !== "session" || empty.kind !== "weekly") return false;
    if (account.driver === "antigravity") {
      return modelFamily(account, empty) === modelFamily(account, window);
    }
    return account.driver === "codex" || account.driver === "claudeAgent";
  });
  const unlock = blockers.length ? Math.max(...blockers.map((w) => resetMillis(w) ?? Infinity)) : 0;
  const locked = !stale && unlock > 0 && window.usedPercent < 100;
  const late =
    at !== null &&
    window.windowDurationMins !== undefined &&
    at - now > window.windowDurationMins * 60_000;
  const timeLeft = stale || late ? null : paceRemainingPercent(window, now);
  const remaining = remainingPercent(window);
  const low = window.usedPercent >= 90 && window.usedPercent < 100;
  const family = row.byFamily?.get(modelFamily(account, window)) ?? 0;
  const readyAt = family === "stale" ? Infinity : Math.max(row.readyAt, family);
  const overPace =
    readyAt === 0 &&
    !locked &&
    timeLeft !== null &&
    remaining > 0 &&
    paceOf(window, now) === "ahead";
  return {
    window,
    readyAt,
    at,
    stale,
    late,
    timeLeft,
    remaining,
    locked,
    unlock,
    low,
    overPace,
    uncertain:
      (scoped || window.kind === "session") &&
      (family === "stale" || row.incomplete || row.status === "stale" || row.status === "unknown"),
  };
}

export type LedgerCell = ReturnType<typeof limitCell>;

interface Change {
  readonly at: number;
  readonly account: LimitAccount;
  readonly unlocked: boolean;
  readonly locked: boolean;
  readonly before: number;
  readonly after: number;
  readonly gain: number;
  readonly refilled: number;
}

// The two clocks can fire in either order. A refill under a lock changes the balance
// but contributes nothing to the pool until access returns.
function changes(account: LimitAccount, cell: LedgerCell, weight: number): Change[] {
  if (cell.stale) return [];
  const { window, at, unlock } = cell;
  const fill = at !== null && window.usedPercent > 0 ? at : Infinity;
  const result: Change[] = [];
  if (Number.isFinite(fill)) {
    result.push({
      at: fill,
      account,
      unlocked: unlock === fill,
      locked: unlock > fill,
      before: cell.remaining,
      after: 100,
      gain: weight * (unlock > fill ? 0 : unlock === fill ? 100 : window.usedPercent),
      refilled: weight * window.usedPercent,
    });
  }
  if (unlock > 0 && Number.isFinite(unlock) && unlock !== fill) {
    const left = fill < unlock ? 100 : 100 - window.usedPercent;
    if (left > 0)
      result.push({
        at: unlock,
        account,
        unlocked: true,
        locked: false,
        before: Math.round(left),
        after: Math.round(left),
        gain: weight * left,
        refilled: 0,
      });
  }
  return result;
}

function ledgerRow(
  account: LimitAccount,
  index: number,
  windows: readonly LimitPoolWindow[],
  expected: ReadonlySet<string> | undefined,
  now: number,
) {
  const availability = access(account, expected, now);
  const cells = windows.map((w) => {
    const member = w.columns[index];
    return member?.window ? limitCell(member, availability, now) : null;
  });
  return {
    account,
    cells,
    ...availability,
    ready: availability.readyAt === 0,
    low: cells.some((cell) => cell && !cell.stale && cell.remaining <= 10),
  };
}

export type LedgerRow = ReturnType<typeof ledgerRow>;

export function filterLedgerRows(rows: readonly LedgerRow[], query: string, lowOnly: boolean) {
  const search = query.trim().toLowerCase();
  return rows.filter(({ account, low }) => {
    if (lowOnly && !low) return false;
    if (!search) return true;
    return [
      account.displayName,
      account.email,
      account.plan,
      account.sourceLabel,
      ...(account.readings ?? account.environments).map((env) => env.label),
    ].some((word) => word?.toLowerCase().includes(search));
  });
}

function ledgerColumn(window: LimitPoolWindow, index: number, rows: readonly LedgerRow[]) {
  const queue: Change[] = [];
  const scoped = isScoped(window.members[0]!.reported);
  const readyTimes: number[] = [];
  const accounts = rows.flatMap((row) => {
    const cell = row.cells[index];
    return cell && !cell.stale && !cell.uncertain ? [row.account] : [];
  });
  const current = accounts.length;
  const weights = limitPlanWeights(accounts, window.kind);
  let locked = 0;
  let blocked = 0;
  let capacity = 0;
  let balance = 0;
  for (const row of rows) {
    const cell = row.cells[index];
    if (!scoped) readyTimes.push(cell?.readyAt ?? row.readyAt);
    if (!cell || cell.stale) continue;
    const weight = weights?.get(row.account) ?? 1;
    queue.push(...changes(row.account, cell, weight));
    if (cell.uncertain) continue;
    if (scoped) {
      const restored = cell.window.usedPercent >= 100 ? (cell.at ?? Infinity) : 0;
      readyTimes.push(Math.max(cell.readyAt, restored));
    }
    capacity += weight;
    const raw = (100 - cell.window.usedPercent) * weight;
    balance += raw;
    if (cell.locked) locked += raw;
    if (cell.locked || cell.window.usedPercent >= 100) blocked++;
  }
  const total = scoped ? window.members.length : rows.length;
  const complete = current === total && current > 0;
  const percent = (n: number) => (capacity ? Math.round(n / capacity) : null);
  const spent = (left: number) => (capacity ? 100 - Math.round(left / capacity) : null);
  const available = balance - locked;
  let futureLeft = available;
  let futureBalance = balance;
  const steps = [];
  const sorted = queue.sort((a, b) => a.at - b.at);
  readyTimes.sort((a, b) => a - b);
  let ready = 0;
  for (let i = 0; i < sorted.length;) {
    const at = sorted[i]!.at;
    const start = i;
    const before = percent(futureLeft);
    while (sorted[i]?.at === at) {
      futureLeft += sorted[i]!.gain;
      futureBalance += sorted[i]!.refilled;
      i++;
    }
    while (ready < readyTimes.length && readyTimes[ready]! <= at) ready++;
    steps.push({
      at,
      changes: sorted.slice(start, i),
      ready,
      before: complete ? before : null,
      after: complete ? percent(futureLeft) : null,
      used: complete ? spent(futureBalance) : null,
    });
  }
  return {
    window,
    index,
    weighted: weights !== null,
    current,
    complete,
    steps,
    scoped,
    blocked,
    capacity,
    equivalent: Math.round(available) / 100,
    ready: readyTimes.filter((at) => at === 0).length,
    total,
    remaining: percent(available),
    used: spent(balance),
    locked: percent(locked),
  };
}

export type LedgerColumn = ReturnType<typeof ledgerColumn>;

export function usageLimitRows(pool: LimitPool, now: number) {
  const windows = displayLimitWindows(pool);
  // Compare like plans only. A monthly-only plan need not have a session or weekly limit.
  const byPlan = new Map<string | undefined, Set<string>>();
  if (pool.driver === "codex" || pool.driver === "claudeAgent") {
    for (const account of pool.accounts) {
      const kinds = byPlan.get(account.plan) ?? new Set<string>();
      for (const w of account.limits.windows) if (isGeneral(account, w)) kinds.add(w.kind);
      byPlan.set(account.plan, kinds);
    }
  }
  const rows = pool.accounts.map((account, index) =>
    ledgerRow(account, index, windows, byPlan.get(account.plan), now),
  );
  rows.sort((a, b) => a.readyAt - b.readyAt);
  return { rows, windows };
}

export function usageLimitLedger(pool: LimitPool, now: number) {
  const { rows, windows } = usageLimitRows(pool, now);
  const columns = windows.map((window, index) => ledgerColumn(window, index, rows));
  const next = columns
    .filter((column) => column.steps.length)
    .sort((a, b) => a.steps[0]!.at - b.steps[0]!.at)[0];
  return { rows, columns, next, ready: rows.filter((row) => row.ready).length };
}

/**
 * Applies a saved key order while keeping unseen items in their natural order at the end
 * and ignoring keys that no longer exist.
 */
export function orderBySavedKeys<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
  savedOrder: readonly string[],
): T[] {
  if (savedOrder.length === 0 || items.length <= 1) return [...items];
  const rank = new Map<string, number>();
  for (const key of savedOrder) {
    if (!rank.has(key)) rank.set(key, rank.size);
  }
  return items
    .map((item, index) => ({ item, index, order: rank.get(keyOf(item)) }))
    .sort((left, right) => {
      if (left.order !== undefined && right.order !== undefined) return left.order - right.order;
      if (left.order !== undefined) return -1;
      if (right.order !== undefined) return 1;
      return left.index - right.index;
    })
    .map(({ item }) => item);
}

/** Moves `activeKey` to `overKey`'s slot within `currentKeys`, returning the new order. */
export function moveKeyInOrder(
  currentKeys: readonly string[],
  activeKey: string,
  overKey: string,
): string[] {
  const from = currentKeys.indexOf(activeKey);
  const to = currentKeys.indexOf(overKey);
  if (from === -1 || to === -1 || from === to) return [...currentKeys];
  const next = [...currentKeys];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved!);
  return next;
}
