import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../i18n/messages";

// Host timestamps may carry UTC offsets or mixed fractions, so text order is not time order.
export function compareTimestamps(left: string, right: string): number {
  return (Date.parse(left) || 0) - (Date.parse(right) || 0);
}

export function byTimestamp(newestFirst: boolean) {
  return (left: { readonly date: string }, right: { readonly date: string }) =>
    newestFirst
      ? compareTimestamps(right.date, left.date)
      : compareTimestamps(left.date, right.date);
}

// Every thread row builds its label's message on each re-render, and building one hashes the
// template; a handful of labels ("5m", "3d") cover every row.
const elapsedMessages = new Map<string, string>();
function elapsedMessage(key: string, build: () => string): string {
  let message = elapsedMessages.get(key);
  if (message === undefined) {
    message = build();
    elapsedMessages.set(key, message);
  }
  return message;
}

export function relativeTime(
  input: string,
  nowMs: number = Date.now(),
  resolve: MessageResolver = m,
): string {
  const underAMinute = () =>
    resolve(
      elapsedMessage("<1m", () =>
        msg("<1m", { $context: "compact elapsed time, under one minute" }),
      ),
    );
  const timestamp = Date.parse(input);
  if (Number.isNaN(timestamp)) {
    return underAMinute();
  }

  const deltaSeconds = Math.max(0, Math.floor((nowMs - timestamp) / 1000));
  if (deltaSeconds < 60) return underAMinute();

  const deltaMinutes = Math.floor(deltaSeconds / 60);
  if (deltaMinutes < 60) {
    return resolve(
      elapsedMessage(`${deltaMinutes}m`, () =>
        msg("{count}m", { count: String(deltaMinutes), $context: "compact elapsed minutes" }),
      ),
    );
  }

  const deltaHours = Math.floor(deltaMinutes / 60);
  if (deltaHours < 24) {
    return resolve(
      elapsedMessage(`${deltaHours}h`, () =>
        msg("{count}h", { count: String(deltaHours), $context: "compact elapsed hours" }),
      ),
    );
  }

  const deltaDays = Math.floor(deltaHours / 24);
  return resolve(
    elapsedMessage(`${deltaDays}d`, () =>
      msg("{count}d", { count: String(deltaDays), $context: "compact elapsed days" }),
    ),
  );
}

/** Milliseconds until the relative-time label next changes. */
export function msUntilRelativeTimeChange(
  input: string,
  nowMs: number = Date.now(),
): number | null {
  const timestamp = Date.parse(input);
  if (Number.isNaN(timestamp)) return null;
  const elapsedMs = Math.max(0, nowMs - timestamp);
  const unitMs = elapsedMs < 3_600_000 ? 60_000 : elapsedMs < 86_400_000 ? 3_600_000 : 86_400_000;
  const nextChangeMs = timestamp + (Math.floor(elapsedMs / unitMs) + 1) * unitMs;
  // Far-future timestamps must not overflow setTimeout's signed 32-bit delay.
  return Math.min(nextChangeMs - nowMs, 86_400_000);
}
