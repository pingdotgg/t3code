import { Query } from "effect/ui";
import { EnvironmentId, ProviderInstanceId, ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { AgentsAcpSessions } from "../../domain/settings/AgentsProvidersModel.ts";

export const AgentsAcpSessionsTag = Query.Tag("settings-agents/acp-sessions");

export class GetAcpSessions extends Query.Service<GetAcpSessions>()(
  "settings-agents/GetAcpSessions",
  {
    args: {
      environmentId: Schema.NullOr(EnvironmentId),
      instanceId: ProviderInstanceId,
      projectId: ProjectId,
    },
    success: AgentsAcpSessions,
    error: SettingsAgentsApi.SettingsAgentsError,
    staleTime: "30 seconds",
    tags: [AgentsAcpSessionsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ instanceId, projectId }) => api.listAcpSessions({ instanceId, projectId });
    }),
  );
}
