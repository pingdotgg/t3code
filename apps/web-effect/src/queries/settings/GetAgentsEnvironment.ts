import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Query from "effect/ui/Query";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { AgentsEnvironment, AgentsEnvironmentTag } from "../../domain/settings/AgentsModel.ts";

export class GetAgentsEnvironment extends Query.Service<GetAgentsEnvironment>()(
  "settings-agents/GetAgentsEnvironment",
  {
    args: { environmentId: Schema.NullOr(EnvironmentId) },
    success: AgentsEnvironment,
    error: SettingsAgentsApi.SettingsAgentsError,
    staleTime: "30 seconds",
    tags: [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return () => api.environment;
    }),
  );
}
