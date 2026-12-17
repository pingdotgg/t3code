import * as Schema from "effect/Schema";

export const Identifier = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.isTrimmed(),
  Schema.isMaxLength(128),
);
export const PluginId = Identifier.check(
  Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9._-]*(?:\/[a-zA-Z][a-zA-Z0-9._-]*)+$/),
);
export const LocalId = Identifier.check(Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9._-]*$/));
