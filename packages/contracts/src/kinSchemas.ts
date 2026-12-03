import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const kinEntityId = <Brand extends string>(
  brand: Parameters<typeof Schema.brand<Brand>>[0],
) => TrimmedNonEmptyString.pipe(Schema.brand<Brand>(brand));

export const KinRequestId = TrimmedNonEmptyString.check(Schema.isMaxLength(120));

export const KinPageCursor = Schema.String.check(Schema.isMaxLength(200));
export const KIN_PAGE_CAP = 100;
export const KinPageInputFields = {
  cursor: Schema.optional(KinPageCursor),
  limit: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(KIN_PAGE_CAP)),
  ),
};
export const KinNextPageCursor = Schema.NullOr(Schema.String);
export const KinWorkPageFields = {
  total: NonNegativeInt,
  nextCursor: KinNextPageCursor,
  seq: NonNegativeInt,
  asOf: IsoDateTime,
};
