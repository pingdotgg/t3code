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
): RelayAgentActivityAggregateState | null {
  if (!aggregate || !keys?.length) return aggregate;
  const activities = aggregate.activities.filter(
    (row) => !keys.includes(deviceThreadKey(row.environmentId, row.threadId)),
  );
  if (activities.length === aggregate.activities.length) return aggregate;
  // The relay counts all active threads but only sends the first few rows.
  const mutedActiveCount = aggregate.activities.filter(
    (row) =>
      row.phase !== "completed" &&
      row.phase !== "failed" &&
      keys.includes(deviceThreadKey(row.environmentId, row.threadId)),
  ).length;
  const activeCount = Math.max(0, aggregate.activeCount - mutedActiveCount);
  if (!activities.length) return activeCount ? { ...aggregate, activities, activeCount } : null;
  const newest = activities.reduce((a, b) => (a.updatedAt >= b.updatedAt ? a : b));
  const subtitle = activeCount
    ? aggregate.subtitle
    : newest.phase === "failed"
      ? "Agent work failed"
      : "Agent work completed";
  return { ...aggregate, subtitle, activities, activeCount, updatedAt: newest.updatedAt };
}
