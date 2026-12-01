import * as Schema from "effect/Schema";

export const DesktopPluginCapability = Schema.Literals(["closeToTray", "threadPopout"]);
export type DesktopPluginCapability = typeof DesktopPluginCapability.Type;

export const DesktopPluginTrust = Schema.Struct({
  closeToTray: Schema.Boolean,
  threadPopout: Schema.Boolean,
});
export type DesktopPluginTrust = typeof DesktopPluginTrust.Type;

export const SetDesktopPluginTrust = Schema.Struct({
  capability: DesktopPluginCapability,
  allowed: Schema.Boolean,
});

export const pluginDesktopFields = {
  desktop: Schema.optionalKey(
    Schema.Struct({
      closeToTray: Schema.optionalKey(Schema.Literal(true)),
      threadPopout: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
  editor: Schema.optionalKey(
    Schema.Struct({
      id: Schema.Literal("vscode"),
      package: Schema.String.check(
        Schema.isMaxLength(96),
        Schema.isPattern(/^[a-z0-9][a-z0-9.-]*$/),
      ),
    }),
  ),
};
