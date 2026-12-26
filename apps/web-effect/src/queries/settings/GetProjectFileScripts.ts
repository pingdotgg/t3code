import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ScopedProjectRef } from "@t3tools/contracts/environment";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import { DataError, DataT3FileScripts, SettingsDataApi } from "../../services/SettingsDataApi.ts";
import { environmentRouter } from "../environment.ts";

/**
 * The scripts a project's `.t3` file declares, read from the checkout at `cwd`.
 */
export class GetProjectFileScripts extends Query.Service<GetProjectFileScripts>()(
  "settingsData/GetProjectFileScripts",
  {
    args: {
      environmentId: EnvironmentId,
      cwd: Schema.String,
      project: Schema.optional(ScopedProjectRef),
    },
    success: DataT3FileScripts,
    error: DataError,
    staleTime: "30 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<SettingsDataApi>();
      return ({ environmentId, cwd, project }) =>
        route.effect(
          environmentId,
          Effect.flatMap(SettingsDataApi, (api) => api.projectFileScripts(cwd, project)),
        );
    }),
  );
}
