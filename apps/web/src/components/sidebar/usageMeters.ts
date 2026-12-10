import type { LimitPool, LimitPoolWindow } from "@t3tools/shared/usageLimits";

export type UsageMeterTone = "ok" | "warn" | "critical";

/**
 * The inner ring is the shortest allowance, usually the 5-hour session, and the outer ring is the
 * next-longest one. A provider with one kind of allowance gets a single ring.
 */
export function usageMeterWindows(pool: LimitPool): ReadonlyArray<LimitPoolWindow> {
  const [inner] = pool.windows;
  if (!inner) return [];
  const outer =
    pool.windows.find((window) => window !== inner && window.kind !== inner.kind) ??
    pool.windows[1];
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
