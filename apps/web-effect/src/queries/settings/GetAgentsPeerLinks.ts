import { EnvironmentId } from "@t3tools/contracts";
import { Query } from "effect/ui";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { AgentsPeerLink, AgentsPeerLinksTag } from "../../domain/settings/AgentsModel.ts";

export class GetAgentsPeerLinks extends Query.Service<GetAgentsPeerLinks>()(
  "settings-agents/GetAgentsPeerLinks",
  {
    args: { environmentId: Schema.NullOr(EnvironmentId) },
    success: Schema.Array(AgentsPeerLink),
    error: Schema.String,
    staleTime: "30 seconds",
    tags: [AgentsPeerLinksTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return () => api.peerLinks.pipe(Effect.mapError(SettingsAgentsApi.settingsAgentsErrorText));
    }),
  );
}
