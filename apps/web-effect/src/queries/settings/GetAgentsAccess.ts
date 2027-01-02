import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Query from "effect/ui/Query";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { AgentsAccess, AgentsAccessTag } from "../../domain/settings/AgentsModel.ts";

export class GetAgentsAccess extends Query.Service<GetAgentsAccess>()(
  "settings-agents/GetAgentsAccess",
  {
    args: { environmentId: Schema.NullOr(EnvironmentId) },
    success: AgentsAccess,
    error: SettingsAgentsApi.SettingsAgentsError,
    staleTime: "30 seconds",
    tags: [AgentsAccessTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return () => api.access;
    }),
  );
}
