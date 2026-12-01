import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const PluginInferenceEndpoint = Schema.Struct({
  id: Schema.String.check(Schema.isMaxLength(48), Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/)),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  protocol: Schema.Literal("openai-compatible"),
  baseUrlEnv: Schema.String.check(
    Schema.isMaxLength(96),
    Schema.isPattern(/^T3_[A-Z0-9_]+_INFERENCE_URL$/),
  ),
});

export const pluginInferenceFields = {
  inferenceEndpoints: Schema.optionalKey(
    Schema.Array(PluginInferenceEndpoint).check(
      Schema.isMaxLength(8),
      Schema.makeFilter((entries) => new Set(entries.map(({ id }) => id)).size === entries.length),
    ),
  ),
};

export const PluginInferenceReadInput = Schema.Struct({
  pluginId: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9._-]{0,95}$/)),
  endpointId: PluginInferenceEndpoint.fields.id,
});
export type PluginInferenceReadInput = typeof PluginInferenceReadInput.Type;

const Label = Schema.String.check(Schema.isMaxLength(256));
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const PluginInferenceStatus = Schema.Struct({
  models: Schema.optionalKey(Schema.Array(Label).check(Schema.isMaxLength(1024))),
  servers: Schema.Array(
    Schema.Struct({
      id: PluginInferenceEndpoint.fields.id,
      name: Label,
      active: Count,
      queued: Count,
      cachedTokens: Schema.optionalKey(Count),
    }),
  ).check(Schema.isMaxLength(32)),
});

export class PluginInferenceError extends Schema.TaggedError<
  PluginInferenceError,
  { readonly brand: unique symbol }
>()("PluginInferenceError", {
  reason: Schema.Literals(["disabled", "unconfigured", "unavailable"]),
}) {}
