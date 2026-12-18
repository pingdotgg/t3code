import * as Schema from "effect/Schema";
import { isNonBlank, ProjectId } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { RuntimeMode } from "./providerPolicy.ts";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "./chatAttachment.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const DraftHandoff = Schema.Struct({
  projectId: ProjectId,
  text: Schema.String.check(isNonBlank, Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_INPUT_CHARS)),
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  envMode: Schema.Literals(["local", "worktree"]),
  branch: Schema.NullOr(Schema.String),
  startFromOrigin: Schema.Boolean,
  repositories: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type DraftHandoff = typeof DraftHandoff.Type;

export const DraftHandoffPreview = Schema.Struct({
  id: Schema.String,
  projectId: ProjectId,
  preview: Schema.String,
  instanceId: ProviderInstanceId,
  model: Schema.String,
});
export type DraftHandoffPreview = typeof DraftHandoffPreview.Type;
