// oxlint-disable effecttsgo/global-date -- relative labels default to the wall clock.
import { msg, part, select, type M, type Msg } from "gt-i18n";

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
