import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import { FilesApi, FilesRequestError, WorkspaceEntryList } from "../services/FilesApi.ts";
import { environmentRouter } from "./environment.ts";

/**
 * Files and folders in a workspace whose paths match `query`, on one environment. Declare it
 * with a `debounce`, and disable it for an empty query.
 */
export class SearchEntries extends Query.Service<SearchEntries>()("files/SearchEntries", {
  args: { environmentId: EnvironmentId, cwd: Schema.String, query: Schema.String },
  success: WorkspaceEntryList,
  error: FilesRequestError,
  staleTime: "30 seconds",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<FilesApi>();
      return ({ environmentId, cwd, query }) =>
        route.effect(
          environmentId,
          Effect.flatMap(FilesApi, (files) => files.searchEntries({ cwd, query })),
        );
    }),
  );
}
