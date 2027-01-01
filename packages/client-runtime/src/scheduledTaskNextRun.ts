import * as DateTime from "effect/DateTime";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * Epoch ms after `now` at which the mobile "Next run in…" text next changes; null once due.
 * Follows both apps' `formatNextScheduledTaskRun`: the nearest minute, then the nearest hour,
 * and a date that only changes at local midnight while the run is on another day.
 */
export function nextRunLabelChangeAt(nextRunAt: string, now: number): number | null {
  const next = Date.parse(nextRunAt);
  const remaining = next - now;
  if (!(remaining > 0)) return null;
  const midnight = DateTime.toDate(DateTime.makeUnsafe(now));
  midnight.setHours(24, 0, 0, 0);
  if (next >= midnight.getTime()) return midnight.getTime();
  if (remaining < MINUTE) return next;
  const unit = Math.round(remaining / MINUTE) < 60 ? MINUTE : HOUR;
  const count = Math.round(remaining / unit);
  // "1 minute" lasts until under a minute remains, "1 hour" until 59 minutes do.
  const shownDownTo = count > 1 ? (count - 0.5) * unit : unit === HOUR ? HOUR - MINUTE / 2 : MINUTE;
  return next - shownDownTo + 1;
}
