import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Query from "effect/ui/Query";

import {
  DataError,
  DataProcessDiagnostics,
  SettingsDataApi,
} from "../../services/SettingsDataApi.ts";
import { environmentRouter } from "../environment.ts";

/**
 * The environment's server process tree with CPU and memory, for Diagnostics. Read again on each
 * visit; `Query.invalidate` refreshes it.
 */
export class GetProcessDiagnostics extends Query.Service<GetProcessDiagnostics>()(
  "settingsData/GetProcessDiagnostics",
  {
    args: { environmentId: EnvironmentId },
    success: DataProcessDiagnostics,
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
          Effect.flatMap(SettingsDataApi, (api) => api.processDiagnostics),
        );
    }),
  );
}
