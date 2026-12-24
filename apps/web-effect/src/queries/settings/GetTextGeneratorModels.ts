import * as Query from "effect/ui/Query";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { AgentsTextGeneratorModel } from "../../domain/settings/AgentsProvidersModel.ts";

export class GetTextGeneratorModels extends Query.Service<GetTextGeneratorModels>()(
  "settings-agents/GetTextGeneratorModels",
  {
    args: { environmentId: Schema.NullOr(EnvironmentId), id: ProviderInstanceId },
    success: Schema.Array(AgentsTextGeneratorModel),
    error: SettingsAgentsApi.SettingsAgentsError,
    staleTime: "5 minutes",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ id }) => api.listTextGeneratorModels({ id, refresh: false });
    }),
  );
}
