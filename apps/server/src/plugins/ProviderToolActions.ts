import {
  AuthEnvironmentMaintainScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  CustomModelSetting,
  EnvironmentAuthorizationError,
  PluginProviderToolError,
  authScopeRequiredResponse,
  isSecretReference,
  type AuthEnvironmentScope,
  type PluginAccountExportInput,
  type PluginAccountImportInput,
  type PluginSkillsChange,
  type PortableProviderAccount,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { listAgentTools } from "../mcp/resolveAgentTools.ts";
import type { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import type { ServerSettingsService } from "../serverSettings.ts";
import type { PluginCatalog } from "./PluginCatalog.ts";

const portableConfig = Schema.decodeUnknownOption(
  Schema.Struct({
    source: Schema.optionalKey(Schema.String),
    agentId: Schema.optionalKey(Schema.String),
    customModels: Schema.optionalKey(
      Schema.Array(CustomModelSetting).check(Schema.isMaxLength(64)),
    ),
  }),
);

const portableCredentialName = /(?:_API_KEY|_TOKEN|_API_TOKEN)$/;

export const makeProviderToolActions = (services: {
  readonly plugins: Pick<PluginCatalog["Service"], "listEnabled">;
  readonly providers: Pick<ProviderRegistry["Service"], "getProviders">;
  readonly settings: Pick<
    ServerSettingsService["Service"],
    "getSettings" | "updateProviderInstance" | "updateSettings"
  >;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
}) => {
  const { plugins, providers, settings, scopes } = services;

  const authorize = Effect.fn("ProviderToolActions.authorize")(function* (
    pluginId: string,
    capability: "accountSync" | "crossProviderSkills",
    required: ReadonlyArray<AuthEnvironmentScope>,
  ) {
    for (const scope of required) {
      if (!scopes.includes(scope)) {
        return yield* new EnvironmentAuthorizationError({
          message: `The authenticated token is missing required scope: ${scope}.`,
          ...authScopeRequiredResponse(scope),
        });
      }
    }
    const manifest = (yield* plugins.listEnabled).find(({ id }) => id === pluginId);
    if (manifest?.contributes?.providerTools?.[capability] !== true) {
      return yield* new PluginProviderToolError({ reason: "disabled" });
    }
  });

  const readSettings = settings.getSettings.pipe(
    Effect.mapError(() => new PluginProviderToolError({ reason: "cannot-save" })),
  );
  return {
    exportAccount: Effect.fn("ProviderToolActions.exportAccount")(function* (
      input: PluginAccountExportInput,
    ) {
      yield* authorize(input.pluginId, "accountSync", [
        AuthEnvironmentMaintainScope,
        AuthProvidersManageScope,
      ]);
      const current = yield* readSettings;
      const account = current.providerInstances[input.instanceId];
      if (account === undefined)
        return yield* new PluginProviderToolError({ reason: "unknown-provider" });
      const decoded = portableConfig(account.config ?? {});
      const config = decoded._tag === "Some" ? decoded.value : undefined;
      if (account.driver === "acpRegistry" && config?.source === "local") {
        return yield* new PluginProviderToolError({ reason: "unknown-provider" });
      }
      return {
        driver: account.driver,
        ...(account.driver !== "acpRegistry" ||
        !config?.agentId ||
        !/^[a-zA-Z0-9._-]{1,128}$/.test(config.agentId)
          ? {}
          : { registryAgentId: config.agentId }),
        ...(config?.customModels === undefined ? {} : { customModels: config.customModels }),
        ...(account.displayName === undefined ? {} : { displayName: account.displayName }),
        environment: (account.environment ?? [])
          .flatMap(({ name, value }) =>
            portableCredentialName.test(name) && isSecretReference(value)
              ? [{ name, secret: value }]
              : [],
          )
          .slice(0, 48),
      } satisfies PortableProviderAccount;
    }),
    importAccount: Effect.fn("ProviderToolActions.importAccount")(function* (
      input: PluginAccountImportInput,
    ) {
      yield* authorize(input.pluginId, "accountSync", [
        AuthEnvironmentMaintainScope,
        AuthProvidersManageScope,
      ]);
      const current = yield* readSettings;
      const driver = input.profile.driver;
      if (!(yield* providers.getProviders).some((provider) => provider.driver === driver)) {
        return yield* new PluginProviderToolError({ reason: "unknown-provider" });
      }
      if (
        input.profile.environment.some(
          ({ name, secret }) =>
            !portableCredentialName.test(name) ||
            !Object.hasOwn(current.secretProviders, secret.provider),
        )
      )
        return yield* new PluginProviderToolError({ reason: "missing-vault" });
      yield* settings
        .updateProviderInstance({
          operation: "create",
          instanceId: input.instanceId,
          instance: {
            driver,
            ...(input.profile.displayName === undefined
              ? {}
              : { displayName: input.profile.displayName }),
            enabled: false,
            config: {
              ...(driver === "acpRegistry" && input.profile.registryAgentId
                ? { source: "registry", agentId: input.profile.registryAgentId }
                : {}),
              ...(input.profile.customModels === undefined
                ? {}
                : { customModels: input.profile.customModels }),
            },
            environment: input.profile.environment.map(({ name, secret }) => ({
              name,
              value: secret,
              sensitive: true,
            })),
          },
        })
        .pipe(Effect.mapError(() => new PluginProviderToolError({ reason: "cannot-save" })));
    }),
    listSkills: Effect.fn("ProviderToolActions.listSkills")(function* (pluginId: string) {
      yield* authorize(pluginId, "crossProviderSkills", []);
      return listAgentTools({
        settings: yield* readSettings,
        projectId: null,
        overrides: undefined,
        providers: yield* providers.getProviders,
      }).skills;
    }),
    setSkill: Effect.fn("ProviderToolActions.setSkill")(function* (input: PluginSkillsChange) {
      yield* authorize(input.pluginId, "crossProviderSkills", [AuthSettingsWriteScope]);
      yield* settings
        .updateSettings({
          setSkillEnabled: { name: input.skill, enabled: input.enabled },
        })
        .pipe(Effect.mapError(() => new PluginProviderToolError({ reason: "cannot-save" })));
    }),
  };
};
