import * as Schema from "effect/Schema";

export const pluginAutomationFields = {
  automation: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.String.check(Schema.isMaxLength(48), Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/)),
        trigger: Schema.Literal("milestones"),
        entrypoint: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,47}\.mjs$/)),
      }),
    ).check(
      Schema.isMaxLength(8),
      Schema.makeFilter((entries) => new Set(entries.map(({ id }) => id)).size === entries.length),
    ),
  ),
};
