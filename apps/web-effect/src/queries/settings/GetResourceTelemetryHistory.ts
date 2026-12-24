import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ResourceTelemetryHistory,
  ResourceTelemetryHistoryInput,
} from "@t3tools/contracts/resourceTelemetry";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import { ClientError } from "../../services/Environments.ts";
import { SettingsDataApi } from "../../services/SettingsDataApi.ts";
import { ResourceMonitorRequestError } from "../../services/settings/DataResourceMonitorApi.ts";
import { environmentRouter } from "../environment.ts";

/** The resource monitor's stored samples for a time range, for the Diagnostics timeline. */
export class GetResourceTelemetryHistory extends Query.Service<GetResourceTelemetryHistory>()(
  "settingsData/GetResourceTelemetryHistory",
  {
    args: { environmentId: EnvironmentId, range: ResourceTelemetryHistoryInput },
    success: ResourceTelemetryHistory,
    error: Schema.Union([ResourceMonitorRequestError, ClientError]),
    staleTime: "0 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<SettingsDataApi>();
      return ({ environmentId, range }) =>
        route.effect(
          environmentId,
          Effect.flatMap(SettingsDataApi, (api) => api.resourceTelemetryHistory(range)),
        );
    }),
  );
}
