import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import { FilesApi, FilesRequestError, WorkspaceFileContents } from "../services/FilesApi.ts";
import { environmentRouter } from "./environment.ts";

/**
 * One file of a workspace on one environment. Kept 30 seconds, as apps/web's project queries
 * are, so a reopened file tab shows at once and revalidates behind it.
 */
export class ReadFile extends Query.Service<ReadFile>()("files/ReadFile", {
  args: { environmentId: EnvironmentId, cwd: Schema.String, relativePath: Schema.String },
  success: WorkspaceFileContents,
  error: FilesRequestError,
  staleTime: "30 seconds",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<FilesApi>();
      return ({ environmentId, cwd, relativePath }) =>
        route.effect(
          environmentId,
          Effect.flatMap(FilesApi, (files) => files.readFile({ cwd, relativePath })),
        );
    }),
  );
}
