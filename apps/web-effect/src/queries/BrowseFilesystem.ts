import { EnvironmentId, FilesystemBrowseResult, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Query } from "effect/ui";

import { ClientError } from "../services/Environments.ts";
import { ProjectFoldersRequestError } from "../services/settings/DataProjectFoldersApi.ts";
import { T3Rpc } from "../services/T3Rpc.ts";
import { environmentRouter } from "./environment.ts";

/**
 * The folders under a typed path on one environment, as apps/web's filesystem browse. `cwd` is
 * the open project's folder that `./` and `../` start from; the server expands `~/`.
 */
export class BrowseFilesystem extends Query.Service<BrowseFilesystem>()("files/BrowseFilesystem", {
  args: {
    environmentId: EnvironmentId,
    partialPath: Schema.String,
    cwd: Schema.NullOr(Schema.String),
  },
  success: FilesystemBrowseResult,
  error: Schema.Union([ProjectFoldersRequestError, ClientError]),
  // A listing mirrors a directory that can change outside the app; the TTL only keeps the old
  // listing on screen while it refreshes.
  staleTime: 0,
  idleTimeToLive: "5 seconds",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<T3Rpc>();
      return ({ environmentId, partialPath, cwd }) =>
        route.effect(
          environmentId,
          Effect.gen(function* () {
            const client = yield* Effect.flatMap(T3Rpc, (rpc) => rpc.client);
            return yield* client[WS_METHODS.filesystemBrowse]({
              partialPath,
              ...(cwd === null ? {} : { cwd }),
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectFoldersRequestError({
                    operation: "browseFolders",
                    path: partialPath,
                    cause,
                  }),
              ),
            );
          }),
        );
    }),
  );
}
