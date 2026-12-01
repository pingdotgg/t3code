import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

const Label = TrimmedNonEmptyString.check(Schema.isMaxLength(80));
const Color = Schema.String.check(Schema.isPattern(/^#[0-9a-fA-F]{6}$/));
const Palette = Schema.Struct({
  canvas: Color,
  sidebar: Color,
  raised: Color,
  popover: Color,
  message: Color,
  muted: Color,
  accent: Color,
});

export const pluginPreferenceFields = {
  darkPalettes: Schema.optionalKey(
    Schema.Array(Schema.Struct({ name: Label, colors: Palette })).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(4),
    ),
  ),
  shellStyle: Schema.optionalKey(
    Schema.Struct({
      inset: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 16 })),
      radius: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 28 })),
      lightMaterial: Color,
      darkMaterial: Color,
    }),
  ),
  replyFonts: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        name: Label,
        family: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9 ,'"-]{1,100}$/)),
      }),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
  ),
  providerOrdering: Schema.optionalKey(Schema.Struct({ label: Label })),
  sidebarEnvironmentSelector: Schema.optionalKey(Schema.Struct({ label: Label })),
  commandArguments: Schema.optionalKey(Schema.Literal("hint-enumeration")),
  composerModelPresets: Schema.optionalKey(
    Schema.Struct({
      label: Label,
      limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30 })),
    }),
  ),
};
