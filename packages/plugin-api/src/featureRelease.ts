import { PluginOperationDeclaration } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { ProviderPluginRelease } from "./release.ts";
import { FeatureStateDeclaration, validateFeatureStateDeclaration } from "./featureState.ts";
import {
  UiContributionDeclaration,
  decodeUiPluginSelection,
  type UiPluginRelease,
} from "./uiMetadata.ts";

export const FEATURE_PLUGIN_API_VERSION = "1";

export const FeaturePluginRelease = Schema.Struct({
  format: Schema.Literals([1, 2]),
  pluginId: ProviderPluginRelease.fields.pluginId,
  releaseId: ProviderPluginRelease.fields.releaseId,
  hostApiVersion: ProviderPluginRelease.fields.hostApiVersion,
  effectVersion: ProviderPluginRelease.fields.effectVersion,
  reactVersion: ProviderPluginRelease.fields.effectVersion,
  operations: Schema.NonEmptyArray(PluginOperationDeclaration),
  contributions: Schema.NonEmptyArray(UiContributionDeclaration),
  artifacts: ProviderPluginRelease.fields.artifacts,
  state: Schema.optionalKey(FeatureStateDeclaration),
});
export type FeaturePluginRelease = typeof FeaturePluginRelease.Type;

export const FeaturePluginSelection = Schema.Struct({
  format: Schema.Literal(1),
  plugins: Schema.Array(Schema.Struct({ enabled: Schema.Boolean, release: FeaturePluginRelease })),
});
export type FeaturePluginSelection = typeof FeaturePluginSelection.Type;

const decodeSelection = Schema.decodeUnknownSync(FeaturePluginSelection);

export function toFeatureUiRelease(release: FeaturePluginRelease): UiPluginRelease {
  return {
    format: 1,
    pluginId: release.pluginId,
    releaseId: release.releaseId,
    hostApiVersion: release.hostApiVersion,
    reactVersion: release.reactVersion,
    contributions: release.contributions,
    artifacts: { web: release.artifacts.web },
  };
}

export function decodeFeaturePluginSelection(input: unknown): FeaturePluginSelection {
  const selection = decodeSelection(input);
  const pluginIds = new Set<string>();
  for (const { release } of selection.plugins) {
    validateFeatureReleaseState(release);
    if (pluginIds.has(release.pluginId)) {
      throw new Error(`Feature plugin '${release.pluginId}' has more than one selected release.`);
    }
    pluginIds.add(release.pluginId);
    const operationIds = new Set<string>();
    for (const operation of release.operations) {
      if (operationIds.has(operation.localId)) {
        throw new Error(
          `Feature plugin '${release.pluginId}' declares an operation more than once.`,
        );
      }
      operationIds.add(operation.localId);
    }
  }
  decodeUiPluginSelection({
    format: 1,
    plugins: selection.plugins.map(({ enabled, release }) => ({
      enabled,
      release: toFeatureUiRelease(release),
    })),
  });
  return selection;
}

export function validateFeatureReleaseState(release: FeaturePluginRelease): void {
  if (release.format === 1) {
    if (release.state !== undefined) {
      throw new Error("Stateful feature releases require manifest format 2.");
    }
    return;
  }
  if (release.format !== 2 || release.state === undefined) {
    throw new Error("Feature release format 2 requires a state declaration.");
  }
  validateFeatureStateDeclaration(release.state);
}

export interface FeatureHostCompatibility {
  readonly hostApiVersion: string;
  readonly effectVersion: string;
}

export function validateFeatureReleaseCompatibility(
  release: FeaturePluginRelease,
  host: FeatureHostCompatibility,
): void {
  validateFeatureReleaseState(release);
  if (release.hostApiVersion !== host.hostApiVersion) {
    throw new Error(
      `Feature plugin '${release.pluginId}' requires a different feature API version.`,
    );
  }
  if (release.effectVersion !== host.effectVersion) {
    throw new Error(`Feature plugin '${release.pluginId}' requires a different Effect version.`);
  }
}
