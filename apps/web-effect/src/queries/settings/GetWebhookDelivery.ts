import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ScheduledTaskWebhookDeliveryId } from "@t3tools/contracts/scheduledTask";
import * as Effect from "effect/Effect";
import * as Query from "effect/ui/Query";

import {
  DataError,
  DataWebhookDeliveryDetail,
  ScopedTaskRef,
  SettingsDataApi,
} from "../../services/SettingsDataApi.ts";
import { environmentRouter } from "../environment.ts";

/**
 * One webhook delivery in full: request, response and timing. A delivery never changes once read.
 */
export class GetWebhookDelivery extends Query.Service<GetWebhookDelivery>()(
  "settingsData/GetWebhookDelivery",
  {
    args: {
      environmentId: EnvironmentId,
      task: ScopedTaskRef,
      deliveryId: ScheduledTaskWebhookDeliveryId,
    },
    success: DataWebhookDeliveryDetail,
    error: DataError,
    staleTime: "Infinity",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<SettingsDataApi>();
      return ({ environmentId, task, deliveryId }) =>
        route.effect(
          environmentId,
          Effect.flatMap(SettingsDataApi, (api) => api.webhookDelivery({ task, deliveryId })),
        );
    }),
  );
}
