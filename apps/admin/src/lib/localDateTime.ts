import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

// Swedish dates read as ISO ones, which is also how a `datetime-local` input writes them.
const format = new Intl.DateTimeFormat("sv-SE", { dateStyle: "short", timeStyle: "short" });

/** What a `datetime-local` input shows for an instant: its time where the reader is. */
export const toLocalInput = (instant: string | undefined): string =>
  Option.fromUndefinedOr(instant).pipe(
    Option.flatMap(DateTime.make),
    Option.map((time) => format.format(DateTime.toEpochMillis(time)).replace(" ", "T")),
    Option.getOrElse(() => ""),
  );

/** The instant a `datetime-local` input stands for, or nothing while it is empty. */
export const fromLocalInput = (local: string): string | undefined =>
  // oxlint-disable-next-line effecttsgo/global-date -- only the platform reads a time in the browser's own zone.
  local === "" ? undefined : new Date(local).toISOString();
