import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Query from "effect/ui/Query";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { AgentsSourceControl, AgentsSourceControlTag } from "../../domain/settings/AgentsModel.ts";

export class GetAgentsSourceControl extends Query.Service<GetAgentsSourceControl>()(
  "settings-agents/GetAgentsSourceControl",
  {
    args: { environmentId: Schema.NullOr(EnvironmentId) },
    success: AgentsSourceControl,
    error: SettingsAgentsApi.SettingsAgentsError,
    staleTime: "30 seconds",
    tags: [AgentsSourceControlTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return () => api.sourceControl;
    }),
  );
}
