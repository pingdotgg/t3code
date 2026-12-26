import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { GetAgentsProviderSettings } from "../../queries/settings/GetAgentsProviderSettings.ts";
import { GetAgentsEnvironment } from "../../queries/settings/GetAgentsEnvironment.ts";
import { GetAgentsPeerLinks } from "../../queries/settings/GetAgentsPeerLinks.ts";
import { GetAgentsSourceControl } from "../../queries/settings/GetAgentsSourceControl.ts";
import { GetIssueTrackers } from "../../queries/settings/GetIssueTrackers.ts";
import { GetSourceControlSettings } from "../../queries/settings/GetSourceControlSettings.ts";

type SectionQueries =
  | GetAgentsEnvironment
  | GetAgentsProviderSettings
  | GetAgentsSourceControl
  | GetAgentsPeerLinks
  | GetSourceControlSettings
  | GetIssueTrackers;

/**
 * apps/web's useSettingsSectionPrefetch: hovering or focusing a section starts the reads it
 * opens with, so the cache is warm when the click mounts it.
 */
export class PrefetchSettingsSection extends Command.Service<PrefetchSettingsSection>()(
  "settings/PrefetchSettingsSection",
  {
    args: { section: Schema.String, environmentId: Schema.NullOr(EnvironmentId) },
    success: Component.Noop,
    mode: "switch",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const context = yield* Effect.context<SectionQueries>();
      return ({ section, environmentId }) => {
        const args = { environmentId };
        const reads =
          section === "providers"
            ? [GetAgentsEnvironment.prefetch(args), GetAgentsProviderSettings.prefetch(args)]
            : section === "source-control"
              ? [
                  GetAgentsSourceControl.prefetch(args),
                  GetAgentsEnvironment.prefetch(args),
                  GetSourceControlSettings.prefetch(args),
                  GetIssueTrackers.prefetch(args),
                ]
              : section === "connections"
                ? [GetAgentsPeerLinks.prefetch(args)]
                : [];
        return Effect.all(reads, { discard: true }).pipe(
          Effect.provide(context),
          Effect.as(Component.noop),
        );
      };
    }),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        GetAgentsEnvironment.layer,
        GetAgentsProviderSettings.layer,
        GetAgentsSourceControl.layer,
        GetAgentsPeerLinks.layer,
        GetSourceControlSettings.layer,
        GetIssueTrackers.layer,
      ),
    ),
  );
}
