// oxlint-disable effecttsgo/global-date -- cleanup times are ISO timestamps compared with the caller's clock.
import type { ProvisionedCleanup } from "@t3tools/contracts";
import { mFallback, msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

function removedIn(remainingMs: number, resolve: M): string {
  if (remainingMs <= 0) return resolve(msg("Removed soon"));
  if (remainingMs < HOUR_MS) {
    return resolve(msg`Removed in ${{ minutes: Math.ceil(remainingMs / MINUTE_MS) }} min`);
  }
  if (remainingMs < DAY_MS) {
    const hours = Math.round(remainingMs / HOUR_MS);
    return resolve(
      msg`${plural(
        { count: hours },
        {
          one: part`Removed in ${{ count: hours }} hour`,
          other: part`Removed in ${{ count: hours }} hours`,
        },
      )}`,
    );
  }
  const days = Math.round(remainingMs / DAY_MS);
  return resolve(
    msg`${plural(
      { count: days },
      {
        one: part`Removed in ${{ count: days }} day`,
        other: part`Removed in ${{ count: days }} days`,
      },
    )}`,
  );
}

/**
 * How a cloud machine's automatic cleanup reads in a list, and the one action it offers: keep a
 * machine that is scheduled for removal, or allow cleanup of one the user kept. Null for a machine
 * that is never cleaned up.
 */
export function describeCloudCleanup(
  cleanup: ProvisionedCleanup | undefined,
  now: number,
  resolve: M = mFallback,
): { readonly text: string; readonly action: "keep" | "allow" | null } | null {
  if (cleanup === undefined) return null;
  if (cleanup.kind === "kept")
    return cleanup.reason === "user"
      ? {
          text: resolve(msg({ context: "cloud machine exempt from cleanup" })`Kept`),
          action: "allow",
        }
      : { text: resolve(msg("Kept · work could not be backed up")), action: null };
  const text = removedIn(Date.parse(cleanup.at) - now, resolve);
  return {
    text: cleanup.reason === "settled" ? resolve(msg`Settled · ${{ removal: text }}`) : text,
    action: "keep",
  };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * How long a removed cloud machine can still be brought back, as its row and banner say it. Null
 * for a machine that cannot be restored, or once its grace has ended.
 */
export function describeRestorable(
  restorableUntil: string | null | undefined,
  now: number,
  resolve: M = mFallback,
): string | null {
  if (!restorableUntil) return null;
  const until = new Date(restorableUntil);
  if (!(until.getTime() > now)) return null;
  return resolve(
    msg`Restorable until ${{ month: MONTHS[until.getMonth()]! }} ${{ day: until.getDate() }}`,
  );
}
