import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import { DataError, DataResourceHistory, SettingsDataApi } from "../../services/SettingsDataApi.ts";
import { environmentRouter } from "../environment.ts";

/**
 * The environment's sampled CPU and memory over `windowMs`, in `bucketMs` buckets, for the
 * Diagnostics chart.
 */
export class GetResourceHistory extends Query.Service<GetResourceHistory>()(
  "settingsData/GetResourceHistory",
  {
    args: { environmentId: EnvironmentId, windowMs: Schema.Number, bucketMs: Schema.Number },
    success: DataResourceHistory,
    error: DataError,
    staleTime: "0 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<SettingsDataApi>();
      return ({ environmentId, windowMs, bucketMs }) =>
        route.effect(
          environmentId,
          Effect.flatMap(SettingsDataApi, (api) => api.resourceHistory({ windowMs, bucketMs })),
        );
    }),
  );
}
