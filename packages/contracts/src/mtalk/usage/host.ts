import * as Schema from "effect/Schema";
import { EnvironmentId, IsoDateTime, TrimmedNonEmptyString } from "../../baseSchemas.ts";

export const UsageHostChoice = Schema.Struct({
  version: Schema.Literal(1),
  environmentId: Schema.NullOr(EnvironmentId),
  label: Schema.NullOr(TrimmedNonEmptyString),
  savedAt: IsoDateTime,
});
export type UsageHostChoice = typeof UsageHostChoice.Type;
export const UsageHostSetInput = Schema.Struct({ environmentId: EnvironmentId });
export const decodeUsageHostChoice = Schema.decodeUnknownOption(UsageHostChoice);
