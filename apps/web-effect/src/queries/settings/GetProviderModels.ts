import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import { DataError, DataModelOption, SettingsDataApi } from "../../services/SettingsDataApi.ts";
import { environmentRouter } from "../environment.ts";

/**
 * The environment's enabled provider models, for the settings model pickers (projects, threads,
 * scheduled tasks, voice cleanup).
 */
export class GetProviderModels extends Query.Service<GetProviderModels>()(
  "settingsData/GetProviderModels",
  {
    args: { environmentId: EnvironmentId },
    success: Schema.Array(DataModelOption),
    error: DataError,
    staleTime: "1 minute",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<SettingsDataApi>();
      return ({ environmentId }) =>
        route.effect(
          environmentId,
          Effect.flatMap(SettingsDataApi, (api) => api.providerModels),
        );
    }),
  );
}
