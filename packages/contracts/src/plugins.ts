import * as Schema from "effect/Schema";

import {
  AuthProvidersManageScope,
  AuthRelayConfigureScope,
  AuthSettingsWriteScope,
  AuthTerminalOperateScope,
} from "./auth.ts";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";

import { pluginBackendFields } from "./pluginBackends.ts";
import { pluginSourceControlFields } from "./pluginSourceControl.ts";
import { pluginAutomationFields } from "./pluginAutomation.ts";
import { pluginCollectionFields } from "./pluginCollections.ts";
import { pluginContinuityFields } from "./pluginContinuity.ts";
import { pluginDesktopFields } from "./pluginDesktop.ts";
import { pluginInferenceFields } from "./pluginInference.ts";
import { pluginPreferenceFields } from "./pluginPreferences.ts";
import { pluginPrivacyFields } from "./pluginPrivacy.ts";
import { pluginProviderToolFields } from "./pluginProviderTools.ts";
import { pluginPresentationFields } from "./pluginPresentation.ts";
import { pluginViewFields } from "./pluginViews.ts";

export const PLUGIN_MANIFEST_FILENAME = "t3-plugin.json";
export const PLUGIN_MAX_INSTALLATIONS = 64;

export const PluginId = Schema.String.check(
  Schema.isMaxLength(96),
  Schema.isPattern(/^[a-z0-9][a-z0-9._-]*$/),
);
export type PluginId = typeof PluginId.Type;

const PluginContributionId = Schema.String.check(
  Schema.isMaxLength(48),
  Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/),
);

const PluginName = TrimmedNonEmptyString.check(Schema.isMaxLength(120));
const PluginArgument = Schema.String.check(
  Schema.isMaxLength(512),
  Schema.isPattern(/^[^\u0000]*$/),
);

const PluginProvider = Schema.Struct({
  id: PluginContributionId,
  name: PluginName,
  command: TrimmedNonEmptyString.check(
    Schema.isMaxLength(512),
    Schema.isPattern(/^[^\u0000\r\n]+$/),
  ),
  args: Schema.optionalKey(Schema.Array(PluginArgument).check(Schema.isMaxLength(24))),
});
export type PluginProvider = typeof PluginProvider.Type;

export const PluginManifest = Schema.Struct({
  apiVersion: Schema.Literal(1),
  id: PluginId,
  name: PluginName,
  version: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1000))),
  contributes: Schema.optionalKey(
    Schema.Struct({
      ...pluginPresentationFields,
      ...pluginViewFields,
      ...pluginSourceControlFields,
      ...pluginBackendFields,
      ...pluginAutomationFields,
      ...pluginPrivacyFields,
      ...pluginProviderToolFields,
      ...pluginPreferenceFields,
      ...pluginCollectionFields,
      ...pluginDesktopFields,
      ...pluginContinuityFields,
      ...pluginInferenceFields,
      providers: Schema.optionalKey(
        Schema.Array(PluginProvider).check(
          Schema.isMaxLength(8),
          Schema.makeFilter((providers) =>
            new Set(providers.map((provider) => provider.id)).size === providers.length
              ? true
              : "Provider contribution IDs must be unique.",
          ),
        ),
      ),
    }),
  ),
});
export type PluginManifest = typeof PluginManifest.Type;

export const pluginContributionScopes = ({ contributes }: PluginManifest) => [
  ...(contributes?.providers?.length ||
  contributes?.inferenceEndpoints?.length ||
  contributes?.secretProviders?.length ||
  contributes?.providerTools ||
  contributes?.sourceControl ||
  contributes?.issueTracker
    ? [AuthProvidersManageScope]
    : []),
  ...(contributes?.providers?.length ||
  contributes?.automation?.length ||
  contributes?.providerTools?.direnvProjects !== undefined
    ? [AuthTerminalOperateScope]
    : []),
  ...(contributes?.deviceHosts?.length || contributes?.telemetry ? [AuthSettingsWriteScope] : []),
  ...(contributes?.encryptedTransport ? [AuthRelayConfigureScope] : []),
];

export const PluginInstallation = Schema.Struct({
  manifest: PluginManifest,
  enabled: Schema.Boolean,
  source: Schema.Literals(["local", "catalog"]),
});
export type PluginInstallation = typeof PluginInstallation.Type;

const PluginActivationScope = Schema.Literals([
  AuthProvidersManageScope,
  AuthRelayConfigureScope,
  AuthTerminalOperateScope,
  AuthSettingsWriteScope,
]);
export const PluginClientManifest = PluginManifest.mapFields((fields) => ({
  ...fields,
  activationScopes: Schema.optionalKey(
    Schema.Array(PluginActivationScope).check(Schema.isMaxLength(4)),
  ),
}));
export type PluginClientManifest = typeof PluginClientManifest.Type;

export const PluginSnapshot = Schema.Struct({
  installed: Schema.Array(
    PluginInstallation.mapFields((fields) => ({ ...fields, manifest: PluginClientManifest })),
  ).check(Schema.isMaxLength(PLUGIN_MAX_INSTALLATIONS)),
  catalog: Schema.Array(PluginClientManifest).check(Schema.isMaxLength(PLUGIN_MAX_INSTALLATIONS)),
});
export type PluginSnapshot = typeof PluginSnapshot.Type;

export const PluginSubscribeInput = Schema.Struct({
  view: Schema.optionalKey(Schema.Literal("enabled")),
});

export const PluginInstallInput = Schema.Union([
  Schema.Struct({ source: Schema.Literal("catalog"), id: PluginId }),
  Schema.Struct({
    source: Schema.Literal("local"),
    directory: TrimmedNonEmptyString.check(
      Schema.isMaxLength(4096),
      Schema.isPattern(/^[^\u0000]+$/),
    ),
  }),
]);
export type PluginInstallInput = typeof PluginInstallInput.Type;

export const PluginRemoveInput = Schema.Struct({ id: PluginId });
export type PluginRemoveInput = typeof PluginRemoveInput.Type;

export const PluginSetEnabledInput = Schema.Struct({ id: PluginId, enabled: Schema.Boolean });
export type PluginSetEnabledInput = typeof PluginSetEnabledInput.Type;

export class PluginError extends Schema.TaggedError<PluginError>()("PluginError", {
  reason: Schema.Literals([
    "invalid-directory",
    "manifest-unreadable",
    "manifest-invalid",
    "manifest-too-large",
    "not-in-catalog",
    "already-installed",
    "not-installed",
    "installation-limit",
    "storage-unavailable",
  ]),
}) {
  override get message(): string {
    switch (this.reason) {
      case "invalid-directory":
        return "Use an absolute directory path on this environment.";
      case "manifest-unreadable":
        return "The plugin directory must contain a readable t3-plugin.json file.";
      case "manifest-invalid":
        return "The manifest is invalid or uses an unsupported plugin capability.";
      case "manifest-too-large":
        return "The plugin manifest exceeds the size limit.";
      case "not-in-catalog":
        return "The plugin was not found in the catalog.";
      case "already-installed":
        return "A plugin with this ID is already installed.";
      case "not-installed":
        return "The plugin is not installed.";
      case "installation-limit":
        return "This environment has reached its plugin installation limit.";
      case "storage-unavailable":
        return "The environment's plugin storage is unavailable.";
    }
  }
}
