import * as Query from "effect/ui/Query";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { AgentsAcpConfigurableProvider } from "../../domain/settings/AgentsProvidersModel.ts";

export const AgentsAcpProvidersTag = Query.Tag("settings-agents/acp-providers");

/** An ACP agent's configurable model providers for one project. */
export class ListAcpProviders extends Query.Service<ListAcpProviders>()(
  "settings-agents/ListAcpProviders",
  {
    args: {
      environmentId: Schema.NullOr(EnvironmentId),
      instanceId: ProviderInstanceId,
      projectId: ProjectId,
    },
    success: Schema.Array(AgentsAcpConfigurableProvider),
    error: SettingsAgentsApi.SettingsAgentsError,
    staleTime: "30 seconds",
    tags: [AgentsAcpProvidersTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ instanceId, projectId }) => api.listAcpProviders({ instanceId, projectId });
    }),
  );
}
