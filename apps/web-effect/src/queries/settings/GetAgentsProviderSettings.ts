import * as Query from "effect/ui/Query";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { AgentsEnvironmentTag } from "../../domain/settings/AgentsModel.ts";
import { AgentsProviderSettings } from "../../domain/settings/AgentsProvidersModel.ts";

export class GetAgentsProviderSettings extends Query.Service<GetAgentsProviderSettings>()(
  "settings-agents/GetAgentsProviderSettings",
  {
    args: { environmentId: Schema.NullOr(EnvironmentId) },
    success: AgentsProviderSettings,
    error: SettingsAgentsApi.SettingsAgentsError,
    staleTime: "30 seconds",
    tags: [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return () => api.providerSettings;
    }),
  );
}
