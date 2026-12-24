import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import { DataError, DataThreadHit, SettingsDataApi } from "../../services/SettingsDataApi.ts";
import { environmentRouter } from "../environment.ts";

/**
 * Threads on the environment whose titles match `query`, optionally in one project, for the
 * scheduled-task thread picker. Declare it with a `debounce`.
 */
export class SearchSettingsThreads extends Query.Service<SearchSettingsThreads>()(
  "settingsData/SearchSettingsThreads",
  {
    args: {
      environmentId: EnvironmentId,
      query: Schema.String,
      projectId: Schema.NullOr(ProjectId),
    },
    success: Schema.Array(DataThreadHit),
    error: DataError,
    staleTime: "30 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<SettingsDataApi>();
      return ({ environmentId, query, projectId }) =>
        route.effect(
          environmentId,
          Effect.flatMap(SettingsDataApi, (api) => api.searchThreads({ query, projectId })),
        );
    }),
  );
}
