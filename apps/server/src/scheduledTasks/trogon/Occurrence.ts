import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";

// Newer schedulers write `sch_<uuid>`. Bindings and fire keys keep the bare hex, so a slot
// redelivered after a scheduler upgrade still matches its timer and its first run.
export const ScheduleId = Schema.String.check(
  Schema.isPattern(/^(?:[0-9a-f]{32}|sch_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/),
).pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transform({
      decode: (id) => id.replace(/^sch_|-/g, ""),
      encode: (hex) => hex,
    }),
  ),
);

export const Sequence = Schema.String.check(Schema.isPattern(/^[1-9]\d{0,19}$/)).pipe(
  Schema.decodeTo(
    Schema.BigIntFromString.check(Schema.isLessThanOrEqualToBigInt(0xffff_ffff_ffff_ffffn)),
  ),
);

export const Instant = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/),
).pipe(
  Schema.decodeTo(
    Schema.DateTimeUtc,
    SchemaTransformation.transformEffect({
      decode: (value) => {
        const instant = DateTime.make(value);
        // Date parsing can roll an invalid calendar day into the next month.
        return Option.isSome(instant) &&
          DateTime.formatIso(instant.value).slice(0, 19) === value.slice(0, 19)
          ? Effect.succeed(instant.value)
          : Effect.fail(new SchemaIssue.InvalidValue({ message: "Invalid occurrence timestamp." }));
      },
      encode: (instant) => Effect.succeed(DateTime.formatIso(instant)),
    }),
  ),
);
