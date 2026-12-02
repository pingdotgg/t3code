import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

/** @public */
export function formatDuration(durationMs: number, resolve: M = mFallback): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return resolve(msg`${{ ms: 0 }}ms`);
  if (durationMs < 1_000) {
    return resolve(msg`${{ ms: Math.max(1, Math.round(durationMs)) }}ms`);
  }
  if (durationMs < 10_000) {
    return resolve(msg`${{ seconds: Math.round(durationMs / 100) / 10 }}s`);
  }
  const totalSeconds = Math.round(durationMs / 1_000);
  // Choose the unit after rounding so 59.5 seconds never renders as "60s".
  if (totalSeconds < 60) return resolve(msg`${{ seconds: totalSeconds }}s`);
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (hours === 0) return resolve(msg`${{ minutes }}m ${{ seconds }}s`);
  if (minutes > 0) {
    return resolve(msg`${{ hours }}h ${{ minutes }}m ${{ seconds }}s`);
  }
  return seconds > 0 ? resolve(msg`${{ hours }}h ${{ seconds }}s`) : resolve(msg`${{ hours }}h`);
}

export function formatLiveDuration(durationMs: number, resolve: M = mFallback): string {
  const seconds = Number.isFinite(durationMs) ? Math.max(0, Math.floor(durationMs / 1_000)) : 0;
  return seconds === 0
    ? resolve(msg`${{ seconds: 0 }}s`)
    : formatDuration(seconds * 1_000, resolve);
}
