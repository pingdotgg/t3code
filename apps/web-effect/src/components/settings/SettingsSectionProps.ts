import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Schema from "effect/Schema";

import { ProjectItem, ServerSummary } from "../../model.ts";

/** Props every registered settings section receives; sections fetch the rest themselves. */
export const SettingsSectionProps = Schema.Struct({
  serverSummary: Schema.NullOr(ServerSummary),
  projects: Schema.Array(ProjectItem),
  /** The one environment in scope, the primary included; null when all of them are. */
  environmentId: Schema.NullOr(EnvironmentId),
  /** The project in scope (its grouping key), or null/absent for all projects. */
  projectScope: Schema.optional(Schema.NullOr(Schema.String)),
  /** One checkout (`projectKey`) of the project in scope, or null/absent for all of them. */
  checkoutScope: Schema.optional(Schema.NullOr(Schema.String)),
  /** The provider instance a link opens on Providers, as apps/web's `instanceId` search. */
  instanceId: Schema.optional(Schema.NullOr(ProviderInstanceId)),
  /** The row a settings search jumped to, so a fold around it can open as the page mounts. */
  searchTarget: Schema.optional(Schema.String),
  /** The environment whose projects and threads the Projects page offers to import. */
  importEnvironment: Schema.optional(
    Schema.NullOr(Schema.Struct({ environmentId: EnvironmentId, label: Schema.String })),
  ),
  /** The scoped environment's machine kind, for its icon. */
  machine: Schema.optional(Schema.NullOr(EnvironmentMachineKind)),
  /** The environments a page needing one can offer, as SettingsView's scope picker lists them. */
  environments: Schema.optional(
    Schema.Array(
      Schema.Struct({
        environmentId: EnvironmentId,
        label: Schema.String,
        machine: EnvironmentMachineKind,
        address: Schema.String,
      }),
    ),
  ),
});
export type SettingsSectionProps = typeof SettingsSectionProps.Type;
