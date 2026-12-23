// oxlint-disable effecttsgo/global-date -- relative labels default to the wall clock.
import { mSource, msg, part, select, type M, type Msg } from "gt-i18n";

/** `label` is the whole phrase ("5m ago"); `value` and `suffix` split it for styled layouts. */
export type RelativeTimeParts = { value: string; suffix: string | null; label: string };

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

function relativeTimeUnitMs(elapsedMs: number): number {
  if (elapsedMs < HOUR_MS) return MINUTE_MS;
  if (elapsedMs < DAY_MS) return HOUR_MS;
  return DAY_MS;
}

/** Elapsed time floored to label precision; equal labels yield equal values. */
export function relativeTimeElapsedMs(
  date: string | number,
  nowMs: number = Date.now(),
): number | null {
  const timestamp = typeof date === "number" ? date : Date.parse(date);
  if (Number.isNaN(timestamp)) return null;
  const elapsedMs = Math.max(0, nowMs - timestamp);
  const unitMs = relativeTimeUnitMs(elapsedMs);
  return Math.floor(elapsedMs / unitMs) * unitMs;
}

/** Milliseconds until the relative-time label next changes. */
export function msUntilRelativeTimeChange(
  isoDate: string,
  nowMs: number = Date.now(),
): number | null {
  const timestamp = Date.parse(isoDate);
  if (Number.isNaN(timestamp)) return null;
  const elapsedMs = Math.max(0, nowMs - timestamp);
  const unitMs = relativeTimeUnitMs(elapsedMs);
  const nextChangeMs = timestamp + (Math.floor(elapsedMs / unitMs) + 1) * unitMs;
  // Delays above 2^31-1 fire immediately; cap safely and let callers reschedule.
  return Math.min(nextChangeMs - nowMs, DAY_MS);
}

export type ElapsedUnit = {
  readonly unit: "now" | "minutes" | "hours" | "days";
  readonly count: number;
};

function elapsedUnit(elapsedMs: number): ElapsedUnit {
  const minutes = Math.floor(elapsedMs / MINUTE_MS);
  if (minutes < 1) return { unit: "now", count: 0 };
  if (minutes < 60) return { unit: "minutes", count: minutes };
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return { unit: "hours", count: hours };
  return { unit: "days", count: Math.floor(hours / 24) };
}

function compactValue({ unit, count }: ElapsedUnit, resolve: M): string {
  switch (unit) {
    case "now":
      return resolve(msg({ context: "relative time" })`now`);
    case "minutes":
      return resolve(msg({ context: "minutes, abbreviated" })`${{ count }}m`);
    case "hours":
      return resolve(msg({ context: "hours, abbreviated" })`${{ count }}h`);
    case "days":
      return resolve(msg({ context: "days, abbreviated" })`${{ count }}d`);
  }
}

function phraseLabel({ unit, count }: ElapsedUnit, resolve: M): string {
  switch (unit) {
    case "now":
      return resolve(msg("just now"));
    case "minutes":
      return resolve(msg`${{ count }}m ago`);
    case "hours":
      return resolve(msg`${{ count }}h ago`);
    case "days":
      return resolve(msg`${{ count }}d ago`);
  }
}

export function formatRelativeElapsed(elapsedMs: number, resolve: M): RelativeTimeParts {
  const elapsed = elapsedUnit(elapsedMs);
  const label = phraseLabel(elapsed, resolve);
  if (elapsed.unit === "now") return { value: label, suffix: null, label };
  return {
    value: compactValue(elapsed, resolve),
    suffix: resolve(msg({ context: "follows an elapsed time such as 5m" })`ago`),
    label,
  };
}

/** A standalone phrase: "just now", "5m ago", "3h ago", "2d ago"; "" for an unparseable date. */
export function formatRelativeTimeLabel(
  isoDate: string,
  resolve: M,
  nowMs: number = Date.now(),
): string {
  const elapsedMs = relativeTimeElapsedMs(isoDate, nowMs);
  return elapsedMs === null ? "" : phraseLabel(elapsedUnit(elapsedMs), resolve);
}

/** A row's compact label: "now", "5m", "3h", "2d". */
export function formatCompactRelativeElapsed(elapsedMs: number, resolve: M): string {
  return compactValue(elapsedUnit(elapsedMs), resolve);
}

/** A row's compact label: "now", "5m", "3h", "2d"; "" for an unparseable date. */
export function formatCompactRelativeTime(
  isoDate: string,
  resolve: M,
  nowMs: number = Date.now(),
): string {
  const elapsedMs = relativeTimeElapsedMs(isoDate, nowMs);
  return elapsedMs === null ? "" : formatCompactRelativeElapsed(elapsedMs, resolve);
}

/** A sentence around an elapsed time, one message so translators see it whole. */
export type RelativeTimeSentence = (elapsed: ElapsedUnit) => string | Msg;

/** "" for an unparseable date, so callers can hide the whole sentence. */
export function formatRelativeTimeSentence(
  isoDate: string,
  sentence: RelativeTimeSentence,
  resolve: M,
  nowMs: number = Date.now(),
): string {
  const elapsedMs = relativeTimeElapsedMs(isoDate, nowMs);
  return elapsedMs === null ? "" : resolve(sentence(elapsedUnit(elapsedMs)));
}

export const openedAgo = ({ unit, count }: ElapsedUnit): string | Msg =>
  msg`Opened ${select(
    { unit },
    {
      now: "just now",
      minutes: part`${{ count }}m ago`,
      hours: part`${{ count }}h ago`,
      other: part`${{ count }}d ago`,
    },
  )}`;

export const closedAgo = ({ unit, count }: ElapsedUnit): string | Msg =>
  msg`Closed ${select(
    { unit },
    {
      now: "just now",
      minutes: part`${{ count }}m ago`,
      hours: part`${{ count }}h ago`,
      other: part`${{ count }}d ago`,
    },
  )}`;

export const updatedAgo = ({ unit, count }: ElapsedUnit): string | Msg =>
  msg`Updated ${select(
    { unit },
    {
      now: "just now",
      minutes: part`${{ count }}m ago`,
      hours: part`${{ count }}h ago`,
      other: part`${{ count }}d ago`,
    },
  )}`;

export const requestedAgo = ({ unit, count }: ElapsedUnit): string | Msg =>
  msg`Requested ${select(
    { unit },
    {
      now: "just now",
      minutes: part`${{ count }}m ago`,
      hours: part`${{ count }}h ago`,
      other: part`${{ count }}d ago`,
    },
  )}`;

export const askedAgo = ({ unit, count }: ElapsedUnit): string | Msg =>
  msg`asked ${select(
    { unit },
    {
      now: "just now",
      minutes: part`${{ count }}m ago`,
      hours: part`${{ count }}h ago`,
      other: part`${{ count }}d ago`,
    },
  )}`;

export const answeredAgo = ({ unit, count }: ElapsedUnit): string | Msg =>
  msg`answered ${select(
    { unit },
    {
      now: "just now",
      minutes: part`${{ count }}m ago`,
      hours: part`${{ count }}h ago`,
      other: part`${{ count }}d ago`,
    },
  )}`;

export const answeredByYouAgo = ({ unit, count }: ElapsedUnit): string | Msg =>
  msg`by you, ${select(
    { unit },
    {
      now: "just now",
      minutes: part`${{ count }}m ago`,
      hours: part`${{ count }}h ago`,
      other: part`${{ count }}d ago`,
    },
  )}`;

export const answeredByAgo =
  (who: string): RelativeTimeSentence =>
  ({ unit, count }) =>
    msg`by ${{ who }}, ${select(
      { unit },
      {
        now: "just now",
        minutes: part`${{ count }}m ago`,
        hours: part`${{ count }}h ago`,
        other: part`${{ count }}d ago`,
      },
    )}`;

export const workflowStartedAgo =
  (workflow: string): RelativeTimeSentence =>
  ({ unit, count }) =>
    msg`${{ workflow }} · started ${select(
      { unit },
      {
        now: "just now",
        minutes: part`${{ count }}m ago`,
        hours: part`${{ count }}h ago`,
        other: part`${{ count }}d ago`,
      },
    )}`;

const secondsLabel = (count: number, resolve: M) =>
  resolve(msg({ context: "seconds, abbreviated" })`${{ count }}s`);
const minutesLabel = (count: number, resolve: M) =>
  resolve(msg({ context: "minutes, abbreviated" })`${{ count }}m`);
const hoursLabel = (count: number, resolve: M) =>
  resolve(msg({ context: "hours, abbreviated" })`${{ count }}h`);
const daysLabel = (count: number, resolve: M) =>
  resolve(msg({ context: "days, abbreviated" })`${{ count }}d`);

export function formatElapsedDurationLabel(
  isoDate: string,
  nowMs: number = Date.now(),
  resolve: M = mSource,
): string {
  const timestamp = Date.parse(isoDate);
  if (Number.isNaN(timestamp)) return "";
  const diffMs = nowMs - timestamp;
  if (diffMs <= 0) return resolve(msg("just now"));

  const seconds = Math.floor(diffMs / 1000);
  if (seconds < 5) return resolve(msg("just now"));
  if (seconds < 60) return secondsLabel(seconds, resolve);

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutesLabel(minutes, resolve);

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hoursLabel(hours, resolve);

  const days = Math.floor(hours / 24);
  return daysLabel(days, resolve);
}

/** Pass nowMs to match a parent-driven render tick. */
export function formatExpiresInLabel(
  isoDate: string,
  nowMs: number = Date.now(),
  resolve: M = mSource,
): string {
  const timestamp = Date.parse(isoDate);
  if (Number.isNaN(timestamp)) return "";
  const diffMs = timestamp - nowMs;
  if (diffMs <= 0) return resolve(msg("Expired"));

  const totalSeconds = Math.floor(diffMs / 1000);
  if (totalSeconds < 5) return resolve(msg("Expires in a moment"));
  const expiresIn = (parts: string[]) => resolve(msg`Expires in ${{ duration: parts.join(" ") }}`);
  if (totalSeconds < 60) return expiresIn([secondsLabel(totalSeconds, resolve)]);

  if (totalSeconds < 3600) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return seconds === 0
      ? expiresIn([minutesLabel(minutes, resolve)])
      : expiresIn([minutesLabel(minutes, resolve), secondsLabel(seconds, resolve)]);
  }

  if (totalSeconds < 86_400) {
    const hours = Math.floor(totalSeconds / 3600);
    const rem = totalSeconds % 3600;
    const minutes = Math.floor(rem / 60);
    const seconds = rem % 60;
    const parts = [hoursLabel(hours, resolve)];
    if (minutes > 0) parts.push(minutesLabel(minutes, resolve));
    if (seconds > 0) parts.push(secondsLabel(seconds, resolve));
    return expiresIn(parts);
  }

  const days = Math.floor(totalSeconds / 86_400);
  const remAfterDays = totalSeconds % 86_400;
  if (remAfterDays === 0) return expiresIn([daysLabel(days, resolve)]);
  const hours = Math.floor(remAfterDays / 3600);
  const rem = remAfterDays % 3600;
  const minutes = Math.floor(rem / 60);
  const seconds = rem % 60;
  const parts = [daysLabel(days, resolve)];
  if (hours > 0) parts.push(hoursLabel(hours, resolve));
  if (minutes > 0) parts.push(minutesLabel(minutes, resolve));
  if (seconds > 0) parts.push(secondsLabel(seconds, resolve));
  return expiresIn(parts);
}
