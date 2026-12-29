import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

/** `YYYY-MM-DD`, so days compare as text. */
export const utcDay = (now: DateTime.Utc, offset = 0): string =>
  DateTime.formatIsoDateUtc(DateTime.add(now, { days: offset }));

/** Whether the calendar has that day: February 30 matches the pattern and does not exist. */
export const isRealDay = (day: string): boolean =>
  DateTime.make(`${day}T00:00:00.000Z`).pipe(
    Option.exists((at) => DateTime.formatIsoDateUtc(at) === day),
  );

export const currentDay = Effect.map(
  DateTime.now,
  (now) => (offset?: number) => utcDay(now, offset),
);
