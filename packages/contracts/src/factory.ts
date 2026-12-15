import * as Schema from "effect/Schema";

export const FactoryStatusInput = Schema.Struct({});

export const FactoryStatusResult = Schema.NullOr(Schema.String);
