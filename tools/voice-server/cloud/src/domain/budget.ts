/**
 * Workers AI resets its free neurons at 00:00 UTC, so the cap counts UTC days. Seconds are booked
 * before the model runs and never given back: a call that breaks off may still be billed.
 */
export const utcDay = (now: number): string => new Date(now).toISOString().slice(0, 10);

/** Longest recording one call may book; the phone's own limit is far below. */
export const MAX_CALL_SECONDS = 60 * 60;

export function parseCap(value: string | undefined): number {
  const cap = Number(value);
  // A missing or broken var must not open the budget: fail closed.
  return Number.isFinite(cap) && cap > 0 ? cap : 0;
}

export function validSeconds(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isFinite(value) && value > 0 && value <= MAX_CALL_SECONDS
  );
}

/** True when `seconds` more still fit under the cap. */
export const fits = (used: number, seconds: number, cap: number): boolean => used + seconds <= cap;

/** The model reports the real length; only a longer one than claimed is booked on top. */
export const shortfall = (claimed: number, measured: unknown): number =>
  typeof measured === "number" && Number.isFinite(measured) && measured > claimed
    ? measured - claimed
    : 0;
