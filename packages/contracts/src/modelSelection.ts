import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderOptionSelections } from "./model.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

const ModelSelectionWire = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  options: Schema.optionalKey(ProviderOptionSelections),
});

const ModelSelectionSource = Schema.Struct({
  provider: Schema.optional(Schema.NullOr(Schema.String)).annotateKey({ advertiseNull: true }),
  instanceId: Schema.optional(Schema.NullOr(Schema.String)).annotateKey({ advertiseNull: true }),
  model: Schema.String,
  // Keep decoding array or object forms; advertised MCP JSON Schema uses the object map.
  options: Schema.optional(Schema.NullOr(ProviderOptionSelections)),
});

const decodeSource = (raw: typeof ModelSelectionSource.Type) => {
  const base: Record<string, unknown> = {
    instanceId: raw.instanceId ?? raw.provider ?? undefined,
    model: raw.model,
  };
  if (raw.options !== undefined && raw.options !== null) base.options = raw.options;
  return Effect.succeed(base as typeof ModelSelectionWire.Encoded);
};

const encodeSource = (value: typeof ModelSelectionWire.Encoded) => {
  const base: Record<string, unknown> = {
    instanceId: value.instanceId,
    model: value.model,
  };
  if (value.options !== undefined) base.options = value.options;
  return Effect.succeed(base as typeof ModelSelectionSource.Type);
};

export const ModelSelection = ModelSelectionSource.pipe(
  Schema.decodeTo(
    ModelSelectionWire,
    SchemaTransformation.transformEffect({ decode: decodeSource, encode: encodeSource }),
  ),
);
export type ModelSelection = typeof ModelSelection.Type;

const Substituted = { substituted: Schema.optionalKey(Schema.Literal(true)) };
type Substituted = { readonly substituted?: true };
const keepSubstituted = ({ substituted }: Substituted): Substituted =>
  substituted === true ? { substituted } : {};

/**
 * The text generation setting. The server and project resolution set `substituted` when they fill
 * in a model for a provider that is off, so whoever has provider snapshots can refine it with
 * `resolveSubstitutedTextGenerationSelection`. Never saved.
 */
export const TextGenerationModelSelection = Schema.Struct({
  ...ModelSelectionSource.fields,
  ...Substituted,
}).pipe(
  Schema.decodeTo(
    Schema.Struct({ ...ModelSelectionWire.fields, ...Substituted }),
    SchemaTransformation.transformEffect({
      decode: (raw) =>
        Effect.map(decodeSource(raw), (base) => ({ ...base, ...keepSubstituted(raw) })),
      encode: (value) =>
        Effect.map(encodeSource(value), (base) => ({ ...base, ...keepSubstituted(value) })),
    }),
  ),
);
export type TextGenerationModelSelection = typeof TextGenerationModelSelection.Type;
