import type { ServerProviderUsageWindow } from "@t3tools/contracts";
import { resetCountdown } from "@t3tools/shared/usageLimits";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";

export function resetLabels(
  window: ServerProviderUsageWindow,
  now: number,
): { readonly full: string; readonly compact: string } | null {
  const countdown = resetCountdown(window, now);
  if (countdown === null) return null;
  if (countdown.kind === "now") return { full: "resets now", compact: "resets now" };
  if (countdown.kind === "momentarily") {
    return { full: "Resets momentarily", compact: "Resets momentarily" };
  }
  const duration = formatDuration(countdown.ms);
  return { full: `resets in ${duration}`, compact: duration };
}

export function refillLabel(
  window: ServerProviderUsageWindow,
  now: number,
  percent: number,
): string | null {
  const countdown = resetCountdown(window, now);
  if (countdown === null) return null;
  if (countdown.kind === "now") return `↻ +${percent}% now`;
  if (countdown.kind === "momentarily") return `↻ +${percent}% Resets momentarily`;
  return `↻ +${percent}% in ${formatDuration(countdown.ms)}`;
}

/** The pace tick's position along a bar, kept clear of both ends. */
export function paceTickFraction(timeLeftPercent: number | null): number | null {
  if (timeLeftPercent === null) return null;
  return Math.min(Math.max(timeLeftPercent / 100, 0.02), 0.98);
}

export function emailInitials(email: string): string {
  const [local = "", domain = ""] = email.split("@");
  return `${local[0] ?? ""}${domain[0] ?? ""}`.toUpperCase();
}

/** Same hashed hue as the web and RN account chips, so an account keeps its color. */
export function accountHue(email: string): number {
  let hash = 0;
  for (let index = 0; index < email.length; index += 1) {
    hash = (hash * 31 + email.charCodeAt(index)) | 0;
  }
  return Math.abs(hash) % 360;
}
