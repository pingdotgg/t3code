/**
 * Account routing for cloud chats and the shared-subscription check it pools
 * accounts by. `usageLimits` re-exports this module.
 *
 * @module usageLimitsRouting
 */
import type {
  ModelSelection,
  ProviderInstanceId,
  ServerProvider,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
  ServerSettings,
} from "@t3tools/contracts";

import {
  type LimitPresentations,
  accountKey,
  providersWithLimits,
  remainingPercent,
  resetMillis,
} from "./usageLimits.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * Drivers whose instances are interchangeable subscriptions of one provider, so a chat can be
 * routed to any of them. Instances of other drivers are configurations, not accounts.
 */
export const ROUTED_ACCOUNT_DRIVERS: ReadonlySet<string> = new Set([
  "codex",
  "claudeAgent",
  "cursor",
  "antigravity",
]);

/** The models a chat moves to, in order, when its own provider runs out. */
export function resolveFallbackModelSelections(
  settings:
    | Pick<ServerSettings, "fallbackModelSelection" | "fallbackModelSelections">
    | null
    | undefined,
): readonly ModelSelection[] {
  if (!settings) return [];
  if (settings.fallbackModelSelections.length > 0) return settings.fallbackModelSelections;
  return settings.fallbackModelSelection ? [settings.fallbackModelSelection] : [];
}

/**
 * The vendor family a model belongs to, whichever provider serves it, so a review can stay off
 * the family it checks. Fable is its own family. Unknown models fall back to the driver.
 */
export function modelFamilyOf(
  driver: ServerProvider["driver"] | string | undefined,
  model: string,
): string {
  const slug = (model.split("/").at(-1) ?? model).toLowerCase();
  if (slug.startsWith("claude-fable-")) return "fable";
  if (slug.startsWith("claude-")) return "claude";
  if (/^(gpt-|o1-|o3-|o4-|codex)/.test(slug)) return "gpt";
  if (slug.startsWith("gemini-")) return "gemini";
  return driver ?? model.split("/")[0] ?? model;
}

export function providerSupportsModel(provider: ServerProvider, model: string): boolean {
  return (
    provider.models.length === 0 ||
    provider.models.some((entry) => entry.slug === model || entry.aliases?.includes(model))
  );
}

/** Routed drivers that cloud box provisioning can run. */
export const CLOUD_ACCOUNT_DRIVERS: ReadonlySet<string> = new Set([
  "codex",
  "claudeAgent",
  "cursor",
]);

/** Notices naming accounts whose limits read identically, as `collectLimitNotices` lists them. */
export function identicalReadingNotices(presentations: LimitPresentations): string[] {
  const readings = [...presentations].flatMap(([environmentId, presentation]) => [
    ...providersWithLimits(presentation.serverConfig?.providers ?? []).map((provider) =>
      providerReading(provider, `${environmentId}:${provider.instanceId}`),
    ),
    ...(presentation.serverConfig?.usageLimitSources ?? []).flatMap((source) =>
      source.accounts.map((account) => ({
        key:
          accountKey(account.driver, account.email, account.usageLimits) ??
          `${source.id}:${account.id}`,
        driver: account.driver,
        name: account.email ?? account.id,
        limits: account.usageLimits,
      })),
    ),
  ]);
  return findIdenticalReadings(readings).map(
    (names) => `${names.join(", ")} report identical limits, so they may be one account.`,
  );
}

interface LimitReading {
  readonly key: string;
  readonly driver: ServerProvider["driver"];
  readonly name: string;
  readonly limits: ServerProviderUsageLimits | undefined;
}

function providerReading(provider: ServerProvider, fallbackKey: string): LimitReading {
  return {
    key: accountKey(provider.driver, provider.auth.email, provider.usageLimits) ?? fallbackKey,
    driver: provider.driver,
    name: provider.displayName?.trim() || provider.auth.email || String(provider.instanceId),
    limits: provider.usageLimits,
  };
}

/**
 * Accounts whose readings agree window for window, share used and reset alike. Separate subscriptions
 * never land on the same numbers, so a match means logins filed under different accounts are one
 * subscription. Only windows with a reset are compared, and a reading counts only if one shows use,
 * since untouched accounts all read 0%. Groups name suspects once for a person to check; rows never merge.
 */
function findIdenticalReadings(readings: readonly LimitReading[]): string[][] {
  const bySignature = new Map<string, Map<string, LimitReading>>();
  for (const reading of readings) {
    const signature = readingSignature(reading.driver, reading.limits);
    if (signature === null) continue;
    const group = bySignature.get(signature) ?? new Map<string, LimitReading>();
    if (!group.has(reading.key)) group.set(reading.key, reading);
    bySignature.set(signature, group);
  }
  return [...bySignature.values()]
    .map((group) => [...new Set([...group.values()].map(({ name }) => name))])
    .filter((names) => names.length > 1);
}

/** What `findIdenticalReadings` compares, null for a reading that cannot tell accounts apart. */
function readingSignature(
  driver: ServerProvider["driver"],
  limits: ServerProviderUsageLimits | undefined,
): string | null {
  if (!limits || limits.unavailable) return null;
  const timed = limits.windows.flatMap((window) => {
    const at = resetMillis(window);
    return at === null ? [] : [{ window, at }];
  });
  if (timed.every(({ window }) => window.usedPercent === 0)) return null;
  return [
    driver,
    ...timed
      .map(({ window, at }) => `${window.kind}:${window.id}:${window.usedPercent}:${at}`)
      .sort(),
  ].join("|");
}

/** Older than this, a snapshot cannot say a window with no reset is still spent. */
const USAGE_LIMITS_STALE_MS = 30 * MINUTE;

/**
 * How far ahead routing looks for a new chat, whose length it cannot know.
 * An agent run lasts hours, and five hours is the shortest window any
 * provider resets on, so a session window always refills within it and a
 * weekly or monthly one days away never does.
 */
const ROUTING_HORIZON_MS = 5 * HOUR;

/**
 * How much an account has for a chat over `ROUTING_HORIZON_MS`, in percent of a full window: the
 * tightest window's. A window refilling within the horizon is full for the part after its reset, as far
 * as its room lasts at its own pace (5% left, reset in ten minutes, is nearly 100). A window spent now
 * counts 0; past its reset, or no limits (API key), 100. `null` is unknown. Divided among active sessions + 1.
 */
export interface AccountHeadroom {
  readonly remainingPercent: number;
  /** When the tightest window refills, null when it never reports a reset. */
  readonly resetsAt: number | null;
}

/** Antigravity meters Gemini and Claude/GPT ("3p") models in separate quota pools. */
export function antigravityQuotaPool(model: string): "gemini" | "3p" | undefined {
  const family = model.match(/^(gemini|claude|gpt)-/)?.[1];
  return family === undefined ? undefined : family === "gemini" ? "gemini" : "3p";
}

/**
 * Windows that decide whether an account can take another turn: Cursor's combined pool (or roomier
 * fallback) for Auto, and Antigravity's model-family pool (`gemini-` vs `3p-`) when known.
 */
function headroomWindows(
  driver: ServerProvider["driver"],
  windows: readonly ServerProviderUsageWindow[],
  now: number,
  model?: string,
): readonly ServerProviderUsageWindow[] {
  if (driver === "antigravity" && model !== undefined) {
    const pool = antigravityQuotaPool(model);
    if (pool !== undefined) {
      return windows.filter((window) => {
        const windowPool = window.id.match(/^(gemini|3p)-/)?.[1];
        return windowPool === undefined || windowPool === pool;
      });
    }
  }
  if (driver !== "cursor") return windows;
  const overall = windows.filter((window) => window.id === "totalPercentUsed");
  if (overall.length > 0) return overall;
  // A pool past its reset is full again, which leaves the account room.
  if (windows.some((window) => (resetMillis(window) ?? Infinity) <= now)) return [];
  const roomiest = windows.reduce<ServerProviderUsageWindow | undefined>(
    (best, window) =>
      best === undefined || remainingPercent(window) > remainingPercent(best) ? window : best,
    undefined,
  );
  return roomiest ? [roomiest] : [];
}

/**
 * The share of a window used at its own pace between now and its reset: what
 * the room left must cover for a chat to run until the window refills.
 */
// Rounds down, unlike the displayed percent: Antigravity refuses turns with under 1% left.
const routableRemainingPercent = (window: ServerProviderUsageWindow) =>
  Math.floor(100 - Math.max(0, Math.min(100, window.usedPercent)));

const percentNeededUntil = (window: ServerProviderUsageWindow, resetsAt: number, now: number) =>
  (100 * (resetsAt - now)) /
  (window.windowDurationMins ? window.windowDurationMins * MINUTE : ROUTING_HORIZON_MS);

function accountHeadroom(
  driver: ServerProvider["driver"],
  limits: ServerProviderUsageLimits | undefined,
  now: number,
  model?: string,
): AccountHeadroom | null {
  // An API key or proxy reports no usage, and a proxy over subscriptions runs out like one.
  if (!limits || limits.unavailable !== undefined) return null;
  const checkedAt = Date.parse(limits.checkedAt);
  if (!Number.isFinite(checkedAt)) return null;
  const stale = now - checkedAt > USAGE_LIMITS_STALE_MS;
  const selectedWindows = headroomWindows(driver, limits.windows, now, model);
  if (
    driver === "antigravity" &&
    model !== undefined &&
    antigravityQuotaPool(model) !== undefined &&
    selectedWindows.length === 0
  ) {
    return null;
  }
  let tightest: AccountHeadroom = { remainingPercent: 100, resetsAt: null };
  let unvouched = false;
  for (const window of selectedWindows) {
    const resetsAt = resetMillis(window);
    if (resetsAt !== null && resetsAt <= now) continue;
    const remaining = routableRemainingPercent(window);
    if (stale && resetsAt === null && remaining <= 0) {
      unvouched = true;
      continue;
    }
    const refilled =
      remaining <= 0 || resetsAt === null
        ? 0
        : Math.max(0, 1 - (resetsAt - now) / ROUTING_HORIZON_MS) *
          (100 - remaining) *
          Math.min(1, remaining / percentNeededUntil(window, resetsAt, now));
    const available = remaining + refilled;
    if (
      available < tightest.remainingPercent ||
      (available === tightest.remainingPercent && earlier(resetsAt, tightest.resetsAt))
    )
      tightest = { remainingPercent: available, resetsAt };
  }
  return unvouched && tightest.remainingPercent > 0 ? null : tightest;
}

/** Whether an account is known to have no usage left in some window that has not reset. */
export function isAccountSpent(
  driver: ServerProvider["driver"],
  limits: ServerProviderUsageLimits | undefined,
  now: number,
  model?: string,
): boolean {
  return headroomTier(accountHeadroom(driver, limits, now, model)) === 2;
}

/** Whether an account is known to have usage left in every window that has not reset. */
export function hasKnownRoom(
  driver: ServerProvider["driver"],
  limits: ServerProviderUsageLimits | undefined,
  now: number,
  model?: string,
): boolean {
  return headroomTier(accountHeadroom(driver, limits, now, model)) === 0;
}

/**
 * At or below this much room, counting what refills within the horizon, one long turn can run an
 * account out and fail in its middle, so a chat moves at its next turn instead.
 */
const LOW_ROOM_PERCENT = 5;

/** Whether an account has room left, but so little that a chat should move before its next turn. */
export function isAccountLow(
  driver: ServerProvider["driver"],
  limits: ServerProviderUsageLimits | undefined,
  now: number,
  model?: string,
): boolean {
  const headroom = accountHeadroom(driver, limits, now, model);
  return (
    headroom !== null &&
    headroom.remainingPercent > 0 &&
    headroom.remainingPercent <= LOW_ROOM_PERCENT
  );
}

/**
 * A chat leaves a low account only for one with at least this much room, so the account it moves to
 * is not low again after a turn or two and the chat does not move every turn.
 */
const MOVE_TARGET_ROOM_PERCENT = 2 * LOW_ROOM_PERCENT;

/** Whether an account is known to have clearly more room than a low one, enough to move a chat to. */
export function hasRoomToMoveTo(
  driver: ServerProvider["driver"],
  limits: ServerProviderUsageLimits | undefined,
  now: number,
  model?: string,
): boolean {
  const headroom = accountHeadroom(driver, limits, now, model);
  return headroom !== null && headroom.remainingPercent >= MOVE_TARGET_ROOM_PERCENT;
}

/** Known room first, then unknown, then known to be spent: a spent account fails its first turn. */
const headroomTier = (headroom: AccountHeadroom | null) =>
  headroom === null ? 1 : headroom.remainingPercent > 0 ? 0 : 2;

const earlier = (left: number | null, right: number | null) =>
  left !== null && (right === null || left < right);

/** Sessions already running on each account when a new chat is routed; absent means none. */
export type AccountLoad = ReadonlyMap<ProviderInstanceId, number>;

/**
 * Accounts of one driver, the one whose remaining usage leaves the new chat the largest share first:
 * `remainingPercent / (active + 1)`, which spreads chats out. Instances of one subscription (email,
 * credential, or identical readings) count all their sessions. Unknown headroom ranks below any
 * account with room, fewest sessions first, above a spent one. Ties: earliest refill, preferred, id.
 */
export function rankAccounts<
  A extends {
    readonly instanceId: ProviderInstanceId;
    readonly driver: ServerProvider["driver"];
    readonly email?: string | undefined;
    readonly usageLimits?: ServerProviderUsageLimits | undefined;
    readonly model?: string | undefined;
  },
>(
  accounts: readonly A[],
  now: number,
  preferred?: ProviderInstanceId,
  load?: AccountLoad,
  model?: string,
): A[] {
  // One subscription is one pool, whichever key names it: an email, a
  // credential, or readings that match window for window.
  const parent = new Map<string, string>();
  const root = (key: string): string => {
    const up = parent.get(key) ?? key;
    return up === key ? key : root(up);
  };
  const keysOf = (account: A) =>
    [
      accountKey(account.driver, account.email, account.usageLimits) ?? account.instanceId,
      readingSignature(account.driver, account.usageLimits),
    ].filter((key) => key !== null);
  for (const account of accounts) {
    const [first, ...rest] = keysOf(account).map(root);
    for (const key of rest) if (key !== first) parent.set(key, first!);
  }
  const keyOf = (account: A) => root(keysOf(account)[0]!);
  const sessions = new Map<string, number>();
  for (const account of accounts)
    sessions.set(
      keyOf(account),
      (sessions.get(keyOf(account)) ?? 0) + (load?.get(account.instanceId) ?? 0),
    );
  const scored = accounts.map((account) => ({
    account,
    headroom: accountHeadroom(account.driver, account.usageLimits, now, account.model ?? model),
    active: sessions.get(keyOf(account)) ?? 0,
  }));
  return scored
    .sort((left, right) => {
      const a = left.headroom;
      const b = right.headroom;
      const tierDelta = headroomTier(a) - headroomTier(b);
      if (tierDelta !== 0) return tierDelta;
      if (a !== null && b !== null) {
        const shareDelta =
          b.remainingPercent / (right.active + 1) - a.remainingPercent / (left.active + 1);
        if (shareDelta !== 0) return shareDelta;
        if (a.resetsAt !== b.resetsAt) return earlier(a.resetsAt, b.resetsAt) ? -1 : 1;
      } else if (left.active !== right.active) return left.active - right.active;
      if (left.account.instanceId === preferred) return -1;
      if (right.account.instanceId === preferred) return 1;
      return left.account.instanceId < right.account.instanceId ? -1 : 1;
    })
    .map(({ account }) => account);
}
