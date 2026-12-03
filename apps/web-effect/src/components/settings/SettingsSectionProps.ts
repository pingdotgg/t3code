import { EnvironmentId, EnvironmentMachineKind } from "@t3tools/contracts";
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
  /** The row a settings search jumped to, so a fold around it can open as the page mounts. */
  searchTarget: Schema.optional(Schema.String),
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
