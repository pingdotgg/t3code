import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { pluginPanelDataFields } from "./pluginPanelData.ts";

const ContributionId = Schema.String.check(
  Schema.isMaxLength(48),
  Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/),
);
const Name = TrimmedNonEmptyString.check(Schema.isMaxLength(120));
const HexColor = Schema.String.check(Schema.isPattern(/^#[\da-fA-F]{6}$/));

const Command = Schema.Struct({
  id: ContributionId,
  name: Name,
  prompt: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
  shortcut: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
});

const Panel = Schema.Struct({
  id: ContributionId,
  name: Name,
  html: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2048))),
  css: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4096))),
  ...pluginPanelDataFields,
}).check(
  Schema.makeFilter(
    ({ html, data }) =>
      html !== undefined || data !== undefined || "A panel must provide HTML or a host capability.",
  ),
  Schema.makeFilter(
    ({ css, html, data }) =>
      css === undefined ||
      (html !== undefined && data === undefined) ||
      "Panel CSS requires a static HTML panel.",
  ),
);

const Appearance = Schema.Struct({
  background: Schema.optionalKey(HexColor),
  foreground: Schema.optionalKey(HexColor),
  fontSize: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 12, maximum: 24 }))),
});

export const pluginPresentationFields = {
  commands: Schema.optionalKey(
    Schema.Array(Command).check(
      Schema.isMaxLength(4),
      Schema.makeFilter(
        (commands) =>
          new Set(commands.map(({ id }) => id)).size === commands.length ||
          "Command contribution IDs must be unique.",
      ),
    ),
  ),
  panels: Schema.optionalKey(
    Schema.Array(Panel).check(
      Schema.isMaxLength(2),
      Schema.makeFilter(
        (panels) =>
          new Set(panels.map(({ id }) => id)).size === panels.length ||
          "Panel contribution IDs must be unique.",
      ),
    ),
  ),
  appearance: Schema.optionalKey(Appearance),
};

export type PluginCommand = typeof Command.Type;
export type PluginPanel = typeof Panel.Type;
export type PluginPanelAppearance = typeof Appearance.Type;
