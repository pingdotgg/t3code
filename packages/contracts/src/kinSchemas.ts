import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const kinEntityId = <Brand extends string>(
  brand: Parameters<typeof Schema.brand<Brand>>[0],
) => TrimmedNonEmptyString.pipe(Schema.brand<Brand>(brand));

export const KinRequestId = TrimmedNonEmptyString.check(Schema.isMaxLength(120));
