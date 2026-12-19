import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Query } from "effect/ui";

import {
  DataError,
  DataWebhookDelivery,
  ScopedTaskRef,
  SettingsDataApi,
} from "../../services/SettingsDataApi.ts";
import { environmentRouter } from "../environment.ts";

/**
 * A scheduled task's recent webhook deliveries, newest first.
 */
export class GetWebhookDeliveries extends Query.Service<GetWebhookDeliveries>()(
  "settingsData/GetWebhookDeliveries",
  {
    args: { environmentId: EnvironmentId, task: ScopedTaskRef },
    success: Schema.Array(DataWebhookDelivery),
    error: DataError,
    staleTime: "0 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<SettingsDataApi>();
      return ({ environmentId, task }) =>
        route.effect(
          environmentId,
          Effect.flatMap(SettingsDataApi, (api) => api.webhookDeliveries(task)),
        );
    }),
  );
}
