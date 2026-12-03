import { EnvironmentId } from "@t3tools/contracts";
import { Query } from "effect/ui";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { AgentsDevicesTag, AgentsDeviceState } from "../../domain/settings/AgentsModel.ts";

export class GetAgentsDevices extends Query.Service<GetAgentsDevices>()(
  "settings-agents/GetAgentsDevices",
  {
    args: { environmentId: Schema.NullOr(EnvironmentId) },
    success: AgentsDeviceState,
    error: Schema.String,
    staleTime: "30 seconds",
    tags: [AgentsDevicesTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return () => api.devices.pipe(Effect.mapError(SettingsAgentsApi.settingsAgentsErrorText));
    }),
  );
}
