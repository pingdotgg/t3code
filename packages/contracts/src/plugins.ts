import * as Schema from "effect/Schema";

import { EnvironmentId, ProjectId, ThreadId } from "./baseSchemas.ts";

const Identifier = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.isTrimmed(),
  Schema.isMaxLength(128),
);

export const PLUGIN_OPERATION_MAX_BYTES = 65_536;
export const PLUGIN_OPERATION_MAX_DEADLINE_MS = 30_000;
export const PLUGIN_OPERATION_DEFAULT_DEADLINE_MS = 10_000;

export const PluginOperationJson = Schema.Json.check(
  Schema.makeFilter(
    (value) =>
      new TextEncoder().encode(JSON.stringify(value)).byteLength <= PLUGIN_OPERATION_MAX_BYTES,
    { message: "Plugin operation payload exceeds the size limit." },
  ),
);

export const PluginOperationScope = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
  threadId: ThreadId,
});
export type PluginOperationScope = typeof PluginOperationScope.Type;

export const PluginOperationDeclaration = Schema.Struct({
  localId: Identifier.check(Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9._-]*$/)),
  version: Identifier,
  scope: Schema.Literal("thread"),
  access: Schema.Literal("read"),
});
export type PluginOperationDeclaration = typeof PluginOperationDeclaration.Type;

export const PluginOperationInput = Schema.Struct({
  pluginId: Identifier,
  releaseId: Identifier,
  generation: Identifier,
  operationId: PluginOperationDeclaration.fields.localId,
  operationVersion: PluginOperationDeclaration.fields.version,
  requestId: Identifier,
  scope: PluginOperationScope,
  input: PluginOperationJson,
  deadlineMs: Schema.optionalKey(
    Schema.Int.check(
      Schema.isGreaterThan(0),
      Schema.isLessThanOrEqualTo(PLUGIN_OPERATION_MAX_DEADLINE_MS),
    ),
  ),
});
export type PluginOperationInput = typeof PluginOperationInput.Type;

export const PluginOperationResult = Schema.Struct({
  requestId: Identifier,
  value: PluginOperationJson,
});
export type PluginOperationResult = typeof PluginOperationResult.Type;

export class PluginOperationError extends Schema.TaggedError<PluginOperationError>()(
  "PluginOperationError",
  {
    requestId: Identifier,
    code: Schema.Literals([
      "unavailable",
      "incompatible",
      "invalid-input",
      "forbidden",
      "invalid-scope",
      "deadline",
      "cancelled",
      "internal",
      "plugin-error",
    ]),
    retryable: Schema.Boolean,
    pluginError: Schema.optionalKey(PluginOperationJson),
  },
) {}

export const ServerFeaturePlugin = Schema.Struct({
  pluginId: Identifier,
  releaseId: Identifier,
  hostApiVersion: Identifier,
  available: Schema.Boolean,
  generation: Schema.optionalKey(Identifier),
  operations: Schema.Array(PluginOperationDeclaration),
});
export type ServerFeaturePlugin = typeof ServerFeaturePlugin.Type;
