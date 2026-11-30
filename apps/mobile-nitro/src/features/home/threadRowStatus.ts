import { msg } from "gt-i18n";

import { m as mNow, type MessageResolver } from "../../i18n/messages.ts";

export function relativeTime(iso: string, nowMs: number, resolve: MessageResolver = mNow): string {
  const elapsed = Math.max(0, nowMs - Date.parse(iso));
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 1) return resolve(msg("now", { $context: "compact elapsed time, just now" }));
  if (minutes < 60) {
    return resolve(
      msg("{count}m", { count: String(minutes), $context: "compact elapsed minutes" }),
    );
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return resolve(msg("{count}h", { count: String(hours), $context: "compact elapsed hours" }));
  }
  const days = Math.floor(hours / 24);
  return days < 7
    ? resolve(msg("{count}d", { count: String(days), $context: "compact elapsed days" }))
    : resolve(
        msg("{count}w", { count: String(Math.floor(days / 7)), $context: "compact elapsed weeks" }),
      );
}
