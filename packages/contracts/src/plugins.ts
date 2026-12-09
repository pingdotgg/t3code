import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const PluginSlotKind = Schema.Literals(["sidebar", "main", "config"]);
export type PluginSlotKind = typeof PluginSlotKind.Type;

export const PluginBooleanConfigField = Schema.Struct({
  type: Schema.Literal("boolean"),
  label: TrimmedNonEmptyString,
  description: Schema.optionalKey(Schema.String),
  default: Schema.optionalKey(Schema.Boolean),
});
export type PluginBooleanConfigField = typeof PluginBooleanConfigField.Type;

export const PluginStringConfigField = Schema.Struct({
  type: Schema.Literal("string"),
  label: TrimmedNonEmptyString,
  description: Schema.optionalKey(Schema.String),
  default: Schema.optionalKey(Schema.String),
});
export type PluginStringConfigField = typeof PluginStringConfigField.Type;

export const PluginNumberConfigField = Schema.Struct({
  type: Schema.Literal("number"),
  label: TrimmedNonEmptyString,
  description: Schema.optionalKey(Schema.String),
  default: Schema.optionalKey(Schema.Number),
});
export type PluginNumberConfigField = typeof PluginNumberConfigField.Type;

export const PluginEnumConfigField = Schema.Struct({
  type: Schema.Literal("enum"),
  label: TrimmedNonEmptyString,
  description: Schema.optionalKey(Schema.String),
  options: Schema.Array(TrimmedNonEmptyString),
  default: Schema.optionalKey(Schema.String),
});
export type PluginEnumConfigField = typeof PluginEnumConfigField.Type;

export const PluginConfigField = Schema.Union([
  PluginBooleanConfigField,
  PluginStringConfigField,
  PluginNumberConfigField,
  PluginEnumConfigField,
]);
export type PluginConfigField = typeof PluginConfigField.Type;

export const PluginConfigSchema = Schema.Record(TrimmedNonEmptyString, PluginConfigField);
export type PluginConfigSchema = typeof PluginConfigSchema.Type;

export const PluginConfigValue = Schema.Union([Schema.Boolean, Schema.String, Schema.Number]);
export type PluginConfigValue = typeof PluginConfigValue.Type;

export const PluginConfigValues = Schema.Record(TrimmedNonEmptyString, PluginConfigValue);
export type PluginConfigValues = typeof PluginConfigValues.Type;

export const PluginConfigReadResponse = Schema.Struct({
  pluginId: TrimmedNonEmptyString,
  values: PluginConfigValues,
});
export type PluginConfigReadResponse = typeof PluginConfigReadResponse.Type;

export const PluginConfigWriteRequest = Schema.Struct({
  values: PluginConfigValues,
});
export type PluginConfigWriteRequest = typeof PluginConfigWriteRequest.Type;

export const PluginConfigWriteResponse = Schema.Struct({
  pluginId: TrimmedNonEmptyString,
  values: PluginConfigValues,
});
export type PluginConfigWriteResponse = typeof PluginConfigWriteResponse.Type;

export const PluginLifecycle = Schema.Struct({
  activateTimeoutMs: Schema.optionalKey(
    Schema.Number.check(Schema.isBetween({ minimum: 1_000, maximum: 60_000 })),
  ),
  disposeTimeoutMs: Schema.optionalKey(
    Schema.Number.check(Schema.isBetween({ minimum: 100, maximum: 10_000 })),
  ),
});
export type PluginLifecycle = typeof PluginLifecycle.Type;

export const RefreshPluginManifest = Schema.Struct({
  id: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  icon: Schema.optionalKey(Schema.String),
  server: Schema.optionalKey(Schema.String),
  client: Schema.optionalKey(Schema.String),
  slots: Schema.Array(PluginSlotKind),
  configSchema: Schema.optionalKey(PluginConfigSchema),
  lifecycle: Schema.optionalKey(PluginLifecycle),
  permissions: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
});
export type RefreshPluginManifest = typeof RefreshPluginManifest.Type;

export const PluginLocalSource = Schema.Struct({
  kind: Schema.Literal("local"),
  path: TrimmedNonEmptyString,
  link: Schema.Boolean,
});
export type PluginLocalSource = typeof PluginLocalSource.Type;

export const PluginNpmSource = Schema.Struct({
  kind: Schema.Literal("npm"),
  spec: TrimmedNonEmptyString,
});
export type PluginNpmSource = typeof PluginNpmSource.Type;

export const PluginTarballSource = Schema.Struct({
  kind: Schema.Literal("tarball"),
  pathOrUrl: TrimmedNonEmptyString,
});
export type PluginTarballSource = typeof PluginTarballSource.Type;

export const PluginGithubSource = Schema.Struct({
  kind: Schema.Literal("github"),
  repoSpec: TrimmedNonEmptyString,
});
export type PluginGithubSource = typeof PluginGithubSource.Type;

export const PluginSource = Schema.Union([
  PluginLocalSource,
  PluginNpmSource,
  PluginTarballSource,
  PluginGithubSource,
]);
export type PluginSource = typeof PluginSource.Type;

export const PluginStatus = Schema.Literals(["enabled", "disabled", "safe_disabled"]);
export type PluginStatus = typeof PluginStatus.Type;

export const PluginFailureStage = Schema.Literals(["render", "compatibility", "activation"]);
export type PluginFailureStage = typeof PluginFailureStage.Type;

export const PluginInstallRecord = Schema.Struct({
  id: TrimmedNonEmptyString,
  packageName: TrimmedNonEmptyString,
  title: Schema.optionalKey(TrimmedNonEmptyString),
  version: TrimmedNonEmptyString,
  source: PluginSource,
  status: PluginStatus,
  lastError: Schema.optionalKey(Schema.String),
  failureStage: Schema.optionalKey(PluginFailureStage),
  acceptedRisk: Schema.optionalKey(Schema.Boolean),
});
export type PluginInstallRecord = typeof PluginInstallRecord.Type;

export const PluginSafeModeDisabledRecord = Schema.Struct({
  ...PluginInstallRecord.fields,
  reason: Schema.String,
});
export type PluginSafeModeDisabledRecord = typeof PluginSafeModeDisabledRecord.Type;

export const PluginBootReport = Schema.Struct({
  active: Schema.Array(PluginInstallRecord),
  disabled: Schema.Array(PluginInstallRecord),
  safeModeDisabled: Schema.Array(PluginSafeModeDisabledRecord),
});
export type PluginBootReport = typeof PluginBootReport.Type;

export const ActivePluginDescriptor = Schema.Struct({
  pluginId: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  icon: Schema.optionalKey(Schema.String),
  clientUrl: Schema.optionalKey(Schema.String),
  activationId: Schema.optionalKey(Schema.String),
  slots: Schema.Array(PluginSlotKind),
  status: PluginStatus,
  lastError: Schema.optionalKey(Schema.String),
  failureStage: Schema.optionalKey(PluginFailureStage),
  configSchema: Schema.optionalKey(PluginConfigSchema),
});
export type ActivePluginDescriptor = typeof ActivePluginDescriptor.Type;

export const ActivePluginsResponse = Schema.Struct({
  hostVersion: TrimmedNonEmptyString,
  plugins: Schema.Array(ActivePluginDescriptor),
});
export type ActivePluginsResponse = typeof ActivePluginsResponse.Type;

export const PluginRegistryDocument = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  updatedAt: Schema.String,
  plugins: Schema.Array(PluginInstallRecord),
});
export type PluginRegistryDocument = typeof PluginRegistryDocument.Type;

export const HomeResolution = Schema.Struct({
  baseDir: TrimmedNonEmptyString,
  isExplicit: Schema.Boolean,
  legacySourceDir: TrimmedNonEmptyString,
});
export type HomeResolution = typeof HomeResolution.Type;

export const HomeInitState = Schema.Literals(["migrated", "fresh", "existing"]);
export type HomeInitState = typeof HomeInitState.Type;

export const HomeInitResult = Schema.Struct({
  state: HomeInitState,
  baseDir: TrimmedNonEmptyString,
  copiedFrom: Schema.optionalKey(TrimmedNonEmptyString),
});
export type HomeInitResult = typeof HomeInitResult.Type;

export const PatchRegistryEntry = Schema.Struct({
  id: TrimmedNonEmptyString,
  upstreamPath: TrimmedNonEmptyString,
  summary: TrimmedNonEmptyString,
  reason: TrimmedNonEmptyString,
  exitCondition: TrimmedNonEmptyString,
});
export type PatchRegistryEntry = typeof PatchRegistryEntry.Type;

export const UpstreamBaseline = Schema.Struct({
  upstreamRepo: TrimmedNonEmptyString,
  upstreamCommit: TrimmedNonEmptyString,
  syncedAt: TrimmedNonEmptyString,
  patches: Schema.Array(PatchRegistryEntry),
});
export type UpstreamBaseline = typeof UpstreamBaseline.Type;

export const UpstreamBaselineFile = Schema.Struct({
  upstreamRepo: TrimmedNonEmptyString,
  upstreamCommit: TrimmedNonEmptyString,
  syncedAt: TrimmedNonEmptyString,
  patchesDir: TrimmedNonEmptyString,
});
export type UpstreamBaselineFile = typeof UpstreamBaselineFile.Type;

export const PLUGIN_API_ROUTE_PREFIX = "/api/plugins" as const;

export function pluginApiRoutePath(pluginId: string, subPath = ""): string {
  const normalizedSubPath = subPath.replace(/^\/+/, "");
  return normalizedSubPath.length > 0
    ? `${PLUGIN_API_ROUTE_PREFIX}/${pluginId}/${normalizedSubPath}`
    : `${PLUGIN_API_ROUTE_PREFIX}/${pluginId}`;
}

export function pluginClientRoutePath(pluginId: string, assetPath = ""): string {
  const normalizedAssetPath = assetPath.replace(/^\/+/, "");
  return normalizedAssetPath.length > 0
    ? `${PLUGIN_API_ROUTE_PREFIX}/${pluginId}/client/${normalizedAssetPath}`
    : `${PLUGIN_API_ROUTE_PREFIX}/${pluginId}/client`;
}

export function pluginConfigEndpointPath(pluginId: string) {
  return `${PLUGIN_API_ROUTE_PREFIX}/${pluginId}/config` as const;
}

export type PluginHostAction = "enable" | "disable" | "uninstall";

export const PluginRenderFailure = Schema.Struct({
  activationId: TrimmedNonEmptyString,
  message: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
});
export type PluginRenderFailure = typeof PluginRenderFailure.Type;

export function pluginHostActionPath(
  pluginId: string,
  action: PluginHostAction | "render-failure",
) {
  return `${PLUGIN_API_ROUTE_PREFIX}/${pluginId}/_host/${action}` as const;
}

export class PluginNotImplementedError extends Schema.TaggedError<PluginNotImplementedError>()(
  "PluginNotImplementedError",
  {
    operation: TrimmedNonEmptyString,
  },
) {
  override get message(): string {
    return `Plugin host operation "${this.operation}" is not implemented yet.`;
  }
}

export const isPluginNotImplementedError = Schema.is(PluginNotImplementedError);
