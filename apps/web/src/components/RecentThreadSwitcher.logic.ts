import type { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";

const RECENT_THREAD_HISTORY_LIMIT = 50;
const RECENT_THREAD_SWITCHER_LIMIT = 8;
export const RECENT_THREAD_SWITCHER_REVEAL_DELAY_MS = 140;

export type RecentThreadDirection = "next" | "previous";

export interface RecentThreadEntry {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly providerInstanceId: ProviderInstanceId;
}

export interface RecentThreadCandidate extends RecentThreadEntry {
  readonly openedAt: number;
  readonly updatedAt: number;
}

export interface HoldModifiers {
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
}

export interface RecentThreadSwitcherSession {
  readonly items: readonly RecentThreadEntry[];
  readonly selectedIndex: number;
  readonly visible: boolean;
  readonly holdModifiers: HoldModifiers;
}

function parseTimestampMs(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function resolveThreadCandidateOpenedAt(
  thread: {
    readonly opens?: { readonly openedAt: number } | null | undefined;
    readonly lastVisitedAt?: string | null | undefined;
  },
  localOpenedAt = 0,
): number {
  const serverOpenedAt =
    typeof thread.opens?.openedAt === "number" && Number.isFinite(thread.opens.openedAt)
      ? thread.opens.openedAt
      : 0;
  const visitedAt = parseTimestampMs(thread.lastVisitedAt);
  const local = Number.isFinite(localOpenedAt) ? localOpenedAt : 0;
  return Math.max(serverOpenedAt, visitedAt, local);
}

export function recordRecentThreadVisit(
  history: readonly string[],
  key: string,
  limit = RECENT_THREAD_HISTORY_LIMIT,
): readonly string[] {
  if (history[0] === key) return history;
  const next = [key];
  for (const existing of history) {
    if (existing === key) continue;
    next.push(existing);
    if (next.length >= limit) break;
  }
  return next;
}

export function buildRecentThreadItems(input: {
  readonly threads: readonly RecentThreadCandidate[];
  readonly visitHistory: readonly string[];
  readonly currentThreadKey: string | null;
  readonly limit?: number;
}): RecentThreadEntry[] {
  const limit = input.limit ?? RECENT_THREAD_SWITCHER_LIMIT;
  if (limit <= 0 || input.threads.length === 0) return [];

  const byKey = new Map<string, RecentThreadCandidate>();
  for (const thread of input.threads) {
    byKey.set(thread.key, thread);
  }

  const ordered: RecentThreadEntry[] = [];
  const added = new Set<string>();
  const push = (candidate: RecentThreadCandidate | undefined) => {
    if (!candidate || added.has(candidate.key)) return;
    added.add(candidate.key);
    ordered.push({
      key: candidate.key,
      environmentId: candidate.environmentId,
      threadId: candidate.threadId,
      projectId: candidate.projectId,
      title: candidate.title,
      providerInstanceId: candidate.providerInstanceId,
    });
  };

  if (input.currentThreadKey !== null) {
    push(byKey.get(input.currentThreadKey));
  }

  for (const key of input.visitHistory) {
    if (ordered.length >= limit) return ordered;
    push(byKey.get(key));
  }

  if (ordered.length >= limit) return ordered;

  const remaining = input.threads
    .filter((thread) => !added.has(thread.key))
    .toSorted(
      (left, right) =>
        right.openedAt - left.openedAt ||
        right.updatedAt - left.updatedAt ||
        left.key.localeCompare(right.key),
    );

  for (const candidate of remaining) {
    if (ordered.length >= limit) break;
    push(candidate);
  }

  return ordered;
}

export function startRecentThreadSwitcher(input: {
  readonly items: readonly RecentThreadEntry[];
  readonly currentThreadKey: string | null;
  readonly direction: RecentThreadDirection;
  readonly holdModifiers: HoldModifiers;
}): RecentThreadSwitcherSession | null {
  if (input.items.length === 0) return null;
  const startsOnCurrent =
    input.currentThreadKey !== null && input.items[0]?.key === input.currentThreadKey;
  if (startsOnCurrent && input.items.length < 2) return null;

  const selectedIndex =
    input.direction === "next" ? (startsOnCurrent ? 1 : 0) : input.items.length - 1;

  return {
    items: input.items,
    selectedIndex,
    visible: false,
    holdModifiers: input.holdModifiers,
  };
}

export function stepRecentThreadSwitcher(
  session: RecentThreadSwitcherSession,
  direction: RecentThreadDirection,
): RecentThreadSwitcherSession {
  const delta = direction === "next" ? 1 : -1;
  const selectedIndex =
    (session.selectedIndex + delta + session.items.length) % session.items.length;
  return {
    ...session,
    selectedIndex,
    visible: true,
  };
}

export function revealRecentThreadSwitcher(
  session: RecentThreadSwitcherSession,
): RecentThreadSwitcherSession {
  if (session.visible) return session;
  return { ...session, visible: true };
}

export function hasHeldPrimaryModifier(modifiers: HoldModifiers): boolean {
  return modifiers.ctrlKey || modifiers.metaKey || modifiers.altKey;
}

export function isHoldModifierReleased(
  holdModifiers: HoldModifiers,
  event: HoldModifiers & { readonly key?: string },
): boolean {
  if (holdModifiers.ctrlKey && (!event.ctrlKey || event.key === "Control")) return true;
  if (holdModifiers.metaKey && (!event.metaKey || event.key === "Meta")) return true;
  if (holdModifiers.altKey && (!event.altKey || event.key === "Alt")) return true;
  return false;
}
