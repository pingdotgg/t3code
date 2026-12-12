import { msg } from "gt-i18n";

import { m as mNow, type MessageResolver } from "../../i18n/messages.ts";

export function relativeTime(iso: string, nowMs: number, resolve: MessageResolver = mNow): string {
  const elapsed = Math.max(0, nowMs - Date.parse(iso));
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 1) return resolve(msg({ context: "compact elapsed time, just now" })`now`);
  if (minutes < 60) {
    return resolve(msg({ context: "compact elapsed minutes" })`${{ count: String(minutes) }}m`);
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return resolve(msg({ context: "compact elapsed hours" })`${{ count: String(hours) }}h`);
  }
  const days = Math.floor(hours / 24);
  return days < 7
    ? resolve(msg({ context: "compact elapsed days" })`${{ count: String(days) }}d`)
    : resolve(
        msg({ context: "compact elapsed weeks" })`${{ count: String(Math.floor(days / 7)) }}w`,
      );
}
