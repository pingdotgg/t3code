import type { RelayAgentActivityAggregateState } from "@t3tools/contracts/relay";

/** Device preferences use an environment/thread pair because one device can watch several hosts. */
export function deviceThreadKey(environmentId: string, threadId: string): string {
  return JSON.stringify([environmentId, threadId]);
}

export function withThreadMute(
  keys: ReadonlyArray<string> = [],
  key: string,
  muted: boolean,
): ReadonlyArray<string> {
  if (keys.includes(key) === muted) return keys;
  return muted ? [...keys, key] : keys.filter((entry) => entry !== key);
}

/** The relay may have built the snapshot before this installation registered its latest preferences. */
export function filterMutedActivitySnapshot(
  aggregate: RelayAgentActivityAggregateState | null,
  keys: ReadonlyArray<string> | undefined,
  hiddenActiveThreadKeys?: ReadonlyArray<string>,
): RelayAgentActivityAggregateState | null {
  if (!aggregate || !keys?.length) return aggregate;
  const muted = new Set(keys);
  const activities = aggregate.activities.filter(
    (row) => !muted.has(deviceThreadKey(row.environmentId, row.threadId)),
  );
  const isActive = (row: (typeof activities)[number]) =>
    row.phase !== "completed" && row.phase !== "failed";
  const hiddenCount = aggregate.activeCount - aggregate.activities.filter(isActive).length;
  // Older relays omit hidden identities. Count only hidden work that cannot be among the local mutes.
  const possibleHiddenMutes = muted.size - (aggregate.activities.length - activities.length);
  const hiddenUnmuted = hiddenActiveThreadKeys
    ? hiddenActiveThreadKeys.filter((key) => !muted.has(key)).length
    : Math.max(0, hiddenCount - possibleHiddenMutes);
  const activeCount = activities.filter(isActive).length + hiddenUnmuted;
  if (activeCount === aggregate.activeCount && activities.length === aggregate.activities.length)
    return aggregate;
  if (!activities.length) return activeCount ? { ...aggregate, activities, activeCount } : null;
  const newest = activities.reduce((a, b) => (a.updatedAt >= b.updatedAt ? a : b));
  const subtitle = activeCount
    ? aggregate.subtitle
    : newest.phase === "failed"
      ? "Agent work failed"
      : "Agent work completed";
  return { ...aggregate, subtitle, activities, activeCount, updatedAt: newest.updatedAt };
}
