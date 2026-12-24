import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Query from "effect/ui/Query";

import {
  DataError,
  DataTraceDiagnostics,
  SettingsDataApi,
} from "../../services/SettingsDataApi.ts";
import { environmentRouter } from "../environment.ts";

/**
 * The environment's recent trace summary (slow and failed spans), for Diagnostics. Read again on
 * each visit; `Query.invalidate` refreshes it.
 */
export class GetTraceDiagnostics extends Query.Service<GetTraceDiagnostics>()(
  "settingsData/GetTraceDiagnostics",
  {
    args: { environmentId: EnvironmentId },
    success: DataTraceDiagnostics,
    error: DataError,
    staleTime: "0 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<SettingsDataApi>();
      return ({ environmentId }) =>
        route.effect(
          environmentId,
          Effect.flatMap(SettingsDataApi, (api) => api.traceDiagnostics),
        );
    }),
  );
}
