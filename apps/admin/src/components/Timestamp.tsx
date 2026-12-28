import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

// Swedish dates read as ISO ones, so a column of them lines up and sorts by eye.
const format = new Intl.DateTimeFormat("sv-SE", { dateStyle: "short", timeStyle: "medium" });

export function Timestamp({ value }: { readonly value: string }) {
  return (
    <time dateTime={value} className="whitespace-nowrap tabular-nums">
      {DateTime.make(value).pipe(
        Option.map((time) => format.format(DateTime.toEpochMillis(time))),
        Option.getOrElse(() => value),
      )}
    </time>
  );
}
