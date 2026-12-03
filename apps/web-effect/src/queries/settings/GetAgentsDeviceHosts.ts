import { Query } from "effect/ui";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import {
  AgentsDeviceHosts,
  AgentsDeviceHostsTag,
} from "../../domain/settings/AgentsDevicesModel.ts";

export class GetAgentsDeviceHosts extends Query.Service<GetAgentsDeviceHosts>()(
  "settings-agents/GetAgentsDeviceHosts",
  {
    args: { environmentId: Schema.NullOr(EnvironmentId) },
    success: AgentsDeviceHosts,
    error: Schema.String,
    staleTime: "30 seconds",
    tags: [AgentsDeviceHostsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return () => api.deviceHosts.pipe(Effect.mapError(SettingsAgentsApi.settingsAgentsErrorText));
    }),
  );
}
