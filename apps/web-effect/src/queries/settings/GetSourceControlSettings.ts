import { Query } from "effect/ui";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import {
  AgentsSourceControlSettings,
  AgentsSourceControlSettingsTag,
} from "../../domain/settings/AgentsSourceControlModel.ts";

export class GetSourceControlSettings extends Query.Service<GetSourceControlSettings>()(
  "settings-agents/GetSourceControlSettings",
  {
    args: { environmentId: Schema.NullOr(EnvironmentId) },
    success: AgentsSourceControlSettings,
    error: Schema.String,
    staleTime: "30 seconds",
    tags: [AgentsSourceControlSettingsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return () =>
        api.sourceControlSettings.pipe(Effect.mapError(SettingsAgentsApi.settingsAgentsErrorText));
    }),
  );
}
