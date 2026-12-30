import type { ServerConfig } from "@t3tools/contracts/server";
import { TANDEM_TELEMETRY_SNOOZE_MS } from "@t3tools/contracts/settings";
import { type M, mSource, msg } from "gt-i18n";

export const TANDEM_TELEMETRY_COPY = {
  title: msg("Tandem usage data"),
  description: msg(
    "Truly Free collects what Tandem does on this computer: steps, times, errors and counts, tied to your TruSphere account. It never collects audio, what you said or what's on your screen. Tandem ignores the DO_NOT_TRACK setting. Instead, you can snooze collection for 24 hours, and then it turns back on by itself.",
  ),
  snooze: msg("Snooze for 24 hours"),
  resume: msg("Resume now"),
};

/**
 * What a machine's row shows: null while TruSphere collects nothing there, else when its snooze
 * ends. The host decides whether a snooze counts. `now` may differ from the host's clock, so a fresh
 * snooze can look a little longer than 24 hours here.
 */
export function tandemTelemetryRow(
  config: Pick<ServerConfig, "observability" | "settings"> | null | undefined,
  now: number,
): { readonly snoozedUntil: number | null } | null {
  if (config?.observability.tandemTelemetry !== true) return null;
  const until = config.settings.tandemTelemetrySnoozedUntil;
  const end = until === null ? Number.NaN : Date.parse(until);
  return {
    snoozedUntil: end > now && end - now < 2 * TANDEM_TELEMETRY_SNOOZE_MS ? end : null,
  };
}

export function tandemTelemetrySnoozedLabel(
  until: number,
  locale: string | undefined,
  resolve: M = mSource,
): string {
  const time = new Intl.DateTimeFormat(locale, {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  }).format(until);
  return resolve(msg`Snoozed until ${{ time }}`);
}
