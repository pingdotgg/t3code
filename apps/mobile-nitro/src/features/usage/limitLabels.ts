import type { ServerProviderUsageWindow } from "@t3tools/contracts";
import { formatTimingNumber } from "@t3tools/shared/orchestrationTimingCopy";
import { resetCountdown } from "@t3tools/shared/usageLimits";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { msg } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";

export function resetLabels(
  window: ServerProviderUsageWindow,
  now: number,
  resolve: MessageResolver,
  locale: string,
): { readonly full: string; readonly compact: string } | null {
  const countdown = resetCountdown(window, now);
  if (countdown === null) return null;
  if (countdown.kind === "now") {
    const full = resolve(msg({ context: "usage limit" })`resets now`);
    return { full, compact: full };
  }
  if (countdown.kind === "momentarily") {
    const momentarily = resolve(msg("Resets momentarily"));
    return { full: momentarily, compact: momentarily };
  }
  const duration = formatDuration(countdown.ms, resolve, locale);
  return { full: resolve(msg`resets in ${{ duration }}`), compact: duration };
}

export function refillLabel(
  window: ServerProviderUsageWindow,
  now: number,
  percent: number,
  resolve: MessageResolver,
  locale: string,
): string | null {
  const number = (value: number) => formatTimingNumber(value, locale);
  const countdown = resetCountdown(window, now);
  if (countdown === null) return null;
  if (countdown.kind === "now") {
    return resolve(msg({ context: "usage limit refill" })`+${{ percent: number(percent) }}% now`);
  }
  if (countdown.kind === "momentarily") {
    return resolve(msg`+${{ percent: number(percent) }}% Resets momentarily`);
  }
  return resolve(
    msg({
      context: "usage limit refill",
    })`+${{ percent: number(percent) }}% in ${{ duration: formatDuration(countdown.ms, resolve, locale) }}`,
  );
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
