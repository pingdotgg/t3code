import * as DateTime from "effect/DateTime";

const HALF_MINUTE = 30_000;

/**
 * Epoch ms after `now` at which the mobile "Next run in…" text may next change; null once due.
 * It rounds to the nearest minute, so it changes just past a half minute before the run, or at
 * local midnight while the run is on another day.
 */
export function nextRunLabelChangeAt(nextRunAt: string, now: number): number | null {
  const next = Date.parse(nextRunAt);
  const remaining = next - now;
  if (!(remaining > 0)) return null;
  const midnight = DateTime.toDate(DateTime.makeUnsafe(now));
  midnight.setHours(24, 0, 0, 0);
  if (next >= midnight.getTime()) return midnight.getTime();
  return next - Math.floor(remaining / HALF_MINUTE) * HALF_MINUTE + 1;
}
