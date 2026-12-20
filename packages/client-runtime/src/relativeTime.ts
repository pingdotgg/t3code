import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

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
  // @effect-diagnostics-next-line globalDate:off -- relative labels default to the wall clock.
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
  // @effect-diagnostics-next-line globalDate:off -- relative labels default to the wall clock.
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

function compactValue({ unit, count }: ElapsedUnit, resolve: MFunctionType): string {
  switch (unit) {
    case "now":
      return resolve(msg("now", { $context: "relative time" }));
    case "minutes":
      return resolve(msg("{count}m", { count, $context: "minutes, abbreviated" }));
    case "hours":
      return resolve(msg("{count}h", { count, $context: "hours, abbreviated" }));
    case "days":
      return resolve(msg("{count}d", { count, $context: "days, abbreviated" }));
  }
}

function phraseLabel({ unit, count }: ElapsedUnit, resolve: MFunctionType): string {
  switch (unit) {
    case "now":
      return resolve(msg("just now"));
    case "minutes":
      return resolve(msg("{count}m ago", { count }));
    case "hours":
      return resolve(msg("{count}h ago", { count }));
    case "days":
      return resolve(msg("{count}d ago", { count }));
  }
}

export function formatRelativeElapsed(
  elapsedMs: number,
  resolve: MFunctionType,
): RelativeTimeParts {
  const elapsed = elapsedUnit(elapsedMs);
  const label = phraseLabel(elapsed, resolve);
  if (elapsed.unit === "now") return { value: label, suffix: null, label };
  return {
    value: compactValue(elapsed, resolve),
    suffix: resolve(msg("ago", { $context: "follows an elapsed time such as 5m" })),
    label,
  };
}

/** A standalone phrase: "just now", "5m ago", "3h ago", "2d ago"; "" for an unparseable date. */
export function formatRelativeTimeLabel(
  isoDate: string,
  resolve: MFunctionType,
  // @effect-diagnostics-next-line globalDate:off -- relative labels default to the wall clock.
  nowMs: number = Date.now(),
): string {
  const elapsedMs = relativeTimeElapsedMs(isoDate, nowMs);
  return elapsedMs === null ? "" : phraseLabel(elapsedUnit(elapsedMs), resolve);
}

/** A row's compact label: "now", "5m", "3h", "2d"; "" for an unparseable date. */
export function formatCompactRelativeTime(
  date: string | number,
  resolve: MFunctionType,
  // @effect-diagnostics-next-line globalDate:off -- relative labels default to the wall clock.
  nowMs: number = Date.now(),
): string {
  const elapsedMs = relativeTimeElapsedMs(date, nowMs);
  return elapsedMs === null ? "" : compactValue(elapsedUnit(elapsedMs), resolve);
}

/** A sentence around an elapsed time, one message so translators see it whole. */
export type RelativeTimeSentence = (elapsed: ElapsedUnit) => string;

/** "" for an unparseable date, so callers can hide the whole sentence. */
export function formatRelativeTimeSentence(
  isoDate: string,
  sentence: RelativeTimeSentence,
  resolve: MFunctionType,
  // @effect-diagnostics-next-line globalDate:off -- relative labels default to the wall clock.
  nowMs: number = Date.now(),
): string {
  const elapsedMs = relativeTimeElapsedMs(isoDate, nowMs);
  return elapsedMs === null ? "" : resolve(sentence(elapsedUnit(elapsedMs)));
}

export const openedAgo = ({ unit, count }: ElapsedUnit): string =>
  msg(
    "Opened {unit, select, now {just now} minutes {{count}m ago} hours {{count}h ago} other {{count}d ago}}",
    { unit, count },
  );

export const closedAgo = ({ unit, count }: ElapsedUnit): string =>
  msg(
    "Closed {unit, select, now {just now} minutes {{count}m ago} hours {{count}h ago} other {{count}d ago}}",
    { unit, count },
  );

export const updatedAgo = ({ unit, count }: ElapsedUnit): string =>
  msg(
    "Updated {unit, select, now {just now} minutes {{count}m ago} hours {{count}h ago} other {{count}d ago}}",
    { unit, count },
  );

export const askedAgo = ({ unit, count }: ElapsedUnit): string =>
  msg(
    "asked {unit, select, now {just now} minutes {{count}m ago} hours {{count}h ago} other {{count}d ago}}",
    { unit, count },
  );

export const answeredAgo = ({ unit, count }: ElapsedUnit): string =>
  msg(
    "answered {unit, select, now {just now} minutes {{count}m ago} hours {{count}h ago} other {{count}d ago}}",
    { unit, count },
  );

export const answeredByYouAgo = ({ unit, count }: ElapsedUnit): string =>
  msg(
    "by you, {unit, select, now {just now} minutes {{count}m ago} hours {{count}h ago} other {{count}d ago}}",
    { unit, count },
  );

export const answeredByAgo =
  (who: string): RelativeTimeSentence =>
  ({ unit, count }) =>
    msg(
      "by {who}, {unit, select, now {just now} minutes {{count}m ago} hours {{count}h ago} other {{count}d ago}}",
      { who, unit, count },
    );

export const workflowStartedAgo =
  (workflow: string): RelativeTimeSentence =>
  ({ unit, count }) =>
    msg(
      "{workflow} · started {unit, select, now {just now} minutes {{count}m ago} hours {{count}h ago} other {{count}d ago}}",
      { workflow, unit, count },
    );
