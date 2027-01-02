import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import { FilesApi, FilesRequestError, WorkspaceEntryList } from "../services/FilesApi.ts";
import { environmentRouter } from "./environment.ts";

/**
 * One folder's entries in a workspace on one environment. Kept 30 seconds, as apps/web's project
 * queries are, so a reopened folder shows at once and revalidates behind it. Supersedes
 * `ListDirectoryQuery` in components/files, whose key has no environment.
 */
export class ListDirectory extends Query.Service<ListDirectory>()("files/ListDirectory", {
  args: { environmentId: EnvironmentId, cwd: Schema.String, directoryPath: Schema.String },
  success: WorkspaceEntryList,
  error: FilesRequestError,
  staleTime: "30 seconds",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<FilesApi>();
      return ({ environmentId, cwd, directoryPath }) =>
        route.effect(
          environmentId,
          Effect.flatMap(FilesApi, (files) => files.listEntries({ cwd, directoryPath })),
        );
    }),
  );
}
