import * as Schema from "effect/Schema";

import { ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { CustomModelSetting } from "./model.ts";
import {
  ProviderDriverKind,
  ProviderInstanceEnvironmentVariableName,
  ProviderInstanceId,
} from "./providerInstance.ts";
import { SecretReference } from "./secretReference.ts";

const ProviderToolSwitch = Schema.optionalKey(Schema.Literal(true));

const OpenRouterBinding = Schema.Struct({
  instanceId: ProviderInstanceId,
  secret: SecretReference,
});

const AccountPool = Schema.Struct({
  members: Schema.Array(ProviderInstanceId).check(
    Schema.isMinLength(2),
    Schema.isMaxLength(12),
    Schema.makeFilter((members) => new Set(members).size === members.length),
  ),
});

const DelegationRole = Schema.Struct({
  role: Schema.Literals(["implementation", "research", "review", "design", "test", "general"]),
  projectId: Schema.optionalKey(ProjectId),
  selection: ModelSelection,
  mode: Schema.optionalKey(Schema.Literals(["prefer", "always"])),
  instructions: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(3000))),
});

const OpenRouterBindings = Schema.Array(OpenRouterBinding).check(Schema.isMaxLength(12));
const AccountPools = Schema.Array(AccountPool).check(Schema.isMaxLength(12));
const DelegationRoles = Schema.Array(DelegationRole).check(Schema.isMaxLength(20));
const DirenvProjects = Schema.Array(
  TrimmedNonEmptyString.check(Schema.isMaxLength(4096), Schema.isPattern(/^[^\u0000\r\n]+$/)),
).check(Schema.isMaxLength(12));

const ProviderToolConfiguration = Schema.Struct({
  openRouter: Schema.optionalKey(OpenRouterBindings),
  accountPools: Schema.optionalKey(AccountPools),
  roles: Schema.optionalKey(DelegationRoles),
  direnvProjects: Schema.optionalKey(DirenvProjects),
});

export const PluginProviderToolBindings = Schema.Record(
  Schema.String.check(Schema.isMaxLength(96), Schema.isPattern(/^[a-z0-9][a-z0-9._-]*$/)),
  ProviderToolConfiguration,
).check(Schema.makeFilter((bindings) => Object.keys(bindings).length <= 64));

export const pluginProviderToolFields = {
  providerTools: Schema.optionalKey(
    Schema.Struct({
      ...ProviderToolConfiguration.fields,
      accountSync: ProviderToolSwitch,
      crossProviderSkills: ProviderToolSwitch,
    }),
  ),
};

export type PluginDelegationRole = typeof DelegationRole.Type;

export const PluginAccountExportInput = Schema.Struct({
  pluginId: Schema.String,
  instanceId: ProviderInstanceId,
});
export type PluginAccountExportInput = typeof PluginAccountExportInput.Type;

export const PortableProviderAccount = Schema.Struct({
  driver: ProviderDriverKind,
  displayName: Schema.optionalKey(TrimmedNonEmptyString),
  registryAgentId: Schema.optionalKey(
    TrimmedNonEmptyString.check(Schema.isPattern(/^[a-zA-Z0-9._-]{1,128}$/)),
  ),
  customModels: Schema.optionalKey(Schema.Array(CustomModelSetting).check(Schema.isMaxLength(64))),
  environment: Schema.Array(
    Schema.Struct({
      name: ProviderInstanceEnvironmentVariableName,
      secret: SecretReference,
    }),
  ).check(Schema.isMaxLength(48)),
});
export type PortableProviderAccount = typeof PortableProviderAccount.Type;

export const PluginAccountImportInput = Schema.Struct({
  ...PluginAccountExportInput.fields,
  profile: PortableProviderAccount,
});
export type PluginAccountImportInput = typeof PluginAccountImportInput.Type;

export const PluginSkillsInput = Schema.Struct({ pluginId: Schema.String });
export const PluginSkillsChange = PluginSkillsInput.mapFields((fields) => ({
  ...fields,
  skill: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  enabled: Schema.Boolean,
}));
export type PluginSkillsChange = typeof PluginSkillsChange.Type;

export class PluginProviderToolError extends Schema.TaggedError<
  PluginProviderToolError,
  { readonly brand: unique symbol }
>()("PluginProviderToolError", {
  reason: Schema.Literals(["disabled", "unknown-provider", "missing-vault", "cannot-save"]),
}) {
  override get message(): string {
    switch (this.reason) {
      case "disabled":
        return "This plugin capability is disabled.";
      case "unknown-provider":
        return "Choose a configured provider account.";
      case "missing-vault":
        return "Configure the referenced secret provider on the destination.";
      case "cannot-save":
        return "The requested settings could not be saved.";
    }
  }
}
