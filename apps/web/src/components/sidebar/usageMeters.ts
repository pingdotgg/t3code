import {
  displayLimitWindows,
  type LimitPool,
  type LimitPoolWindow,
} from "@t3tools/shared/usageLimits";

export type UsageMeterTone = "ok" | "warn" | "critical";

const WINDOW_DURATION_ORDER: Record<LimitPoolWindow["kind"], number> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

/**
 * The inner ring is the shortest allowance, usually the 5-hour session, and the outer ring is the
 * next-longest one. A provider with one kind of allowance gets a single ring. Candidates come from
 * displayLimitWindows so a Cursor total that repeats its auto allowance is not ringed twice, and
 * are ordered by duration because pool order ranks Antigravity's model families first.
 */
export function usageMeterWindows(pool: LimitPool): ReadonlyArray<LimitPoolWindow> {
  const candidates = [...displayLimitWindows(pool)].sort(
    (left, right) => WINDOW_DURATION_ORDER[left.kind] - WINDOW_DURATION_ORDER[right.kind],
  );
  const [inner] = candidates;
  if (!inner) return [];
  const outer =
    candidates.find((window) => window !== inner && window.kind !== inner.kind) ?? candidates[1];
  return outer && outer !== inner ? [inner, outer] : [inner];
}

export function usageMeterTone(remainingPercent: number): UsageMeterTone {
  if (remainingPercent < 20) return "critical";
  if (remainingPercent < 50) return "warn";
  return "ok";
}

/** An empty ring reads as "no allowance", so a sliver stays while anything is left. */
export function usageMeterDisplayPercent(window: LimitPoolWindow, showUsed: boolean): number {
  return showUsed ? window.usedPercent : Math.max(window.remainingPercent, 1);
}
