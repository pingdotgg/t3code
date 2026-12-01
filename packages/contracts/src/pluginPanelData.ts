import * as Schema from "effect/Schema";

import { ThreadId } from "./baseSchemas.ts";

const ReadCapability = Schema.Literals(["git-history", "thread-execution", "github-status"]);
const PanelCapability = Schema.Union([ReadCapability, Schema.Literal("xai-voice")]);

export const pluginPanelDataFields = {
  data: Schema.optionalKey(PanelCapability),
};

export const PluginPanelReadInput = Schema.Struct({
  pluginId: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9._-]{0,95}$/)),
  panelId: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,47}$/)),
  threadId: ThreadId,
});
export type PluginPanelReadInput = typeof PluginPanelReadInput.Type;

const DisplayText = Schema.String.check(Schema.isMaxLength(512));

export const PluginPanelReadResult = Schema.Struct({
  summary: Schema.optionalKey(DisplayText),
  rows: Schema.Array(
    Schema.Struct({
      id: DisplayText,
      title: DisplayText,
      subtitle: Schema.optionalKey(DisplayText),
      detail: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2048))),
    }),
  ).check(Schema.isMaxLength(100)),
});
export type PluginPanelReadResult = typeof PluginPanelReadResult.Type;

export class PluginPanelReadError extends Schema.TaggedError<
  PluginPanelReadError,
  { readonly brand: unique symbol }
>()("PluginPanelReadError", {
  reason: Schema.Literals(["unavailable", "thread", "repository", "status"]),
}) {
  override get message(): string {
    switch (this.reason) {
      case "unavailable":
        return "This plugin panel is unavailable.";
      case "thread":
        return "Could not read the thread's execution data.";
      case "repository":
        return "Could not read the thread's Git repository.";
      case "status":
        return "Could not reach GitHub Status.";
    }
  }
}
