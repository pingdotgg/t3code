import * as Schema from "effect/Schema";

import { ProjectId, ThreadId } from "./baseSchemas.ts";
import { UsageProviderKind } from "./usage.ts";

export const PluginUsageWidget = Schema.Struct({
  providers: Schema.Array(UsageProviderKind).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(8),
    Schema.makeFilter((providers) => new Set(providers).size === providers.length),
  ),
});

export const pluginContinuityFields = {
  composerDraftSync: Schema.optionalKey(Schema.Literal(true)),
  usageWidget: Schema.optionalKey(PluginUsageWidget),
};

export const PluginDraftKey = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/),
);

const DraftRevision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const DraftText = Schema.String.check(
  Schema.isMaxLength(32_000),
  Schema.makeFilter((text) => !text.includes("t3-context://")),
);

export const PluginDraftTarget = Schema.Struct({
  key: PluginDraftKey,
  projectId: ProjectId,
  threadId: ThreadId,
});
export type PluginDraftTarget = typeof PluginDraftTarget.Type;

export const PluginDraftSave = Schema.Struct({
  ...PluginDraftTarget.fields,
  revision: DraftRevision,
  text: DraftText,
});
export type PluginDraftSave = typeof PluginDraftSave.Type;

export const PluginDraftSnapshot = Schema.Struct({
  revision: DraftRevision,
  text: DraftText,
});
export type PluginDraftSnapshot = typeof PluginDraftSnapshot.Type;

export class PluginDraftError extends Schema.TaggedError<PluginDraftError>()("PluginDraftError", {
  reason: Schema.Literals(["unavailable", "thread", "limit", "storage"]),
}) {
  override get message(): string {
    switch (this.reason) {
      case "unavailable":
        return "Draft sync is unavailable in this session.";
      case "thread":
        return "The draft's thread could not be found in this project.";
      case "limit":
        return "The draft sync storage limit has been reached.";
      case "storage":
        return "Draft sync storage is unavailable.";
    }
  }
}
