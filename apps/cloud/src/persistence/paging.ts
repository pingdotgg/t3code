import { CabriCodeValidationError } from "@t3tools/contracts/cabricodeCloud";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

export const InstantText = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
  // Postgres refuses dates that do not exist, such as February 30, and has no year 0.
  Schema.makeFilter((text) => {
    const at = Option.getOrUndefined(DateTime.make(text));
    return (
      (at !== undefined && DateTime.formatIso(at) === text && !text.startsWith("0000")) ||
      "must be a real date"
    );
  }),
);
export const Uuid = Schema.String.check(Schema.isUUID());
/** The last row of a page ordered by time and then id. */
export const InstantCursor = Schema.fromJsonString(
  Schema.Struct({ v: Schema.Literal(1), at: InstantText, id: Uuid }),
);

export const encodeCursor =
  <A>(schema: Schema.ConstraintCodec<A, string>) =>
  (cursor: A) =>
    Base64Url.encode(new TextEncoder().encode(Schema.encodeSync(schema)(cursor)));

export const decodeCursor = Effect.fnUntraced(function* <A>(
  schema: Schema.ConstraintDecoder<A> & { readonly Encoded: string },
  cursor: string,
) {
  const text = Base64Url.decodeString(cursor);
  const decoded = Result.isSuccess(text)
    ? Schema.decodeOption(schema)(text.success)
    : Option.none<A>();
  if (Option.isSome(decoded)) return decoded.value;
  return yield* new CabriCodeValidationError({ detail: "The page cursor is not valid." });
});

/** For `ilike`: matches `text` anywhere, literally. */
export const likePattern = (text: string) => `%${text.replace(/[\\%_]/g, "\\$&")}%`;
