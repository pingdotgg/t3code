import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProjectListIgnoredFilesResult } from "@t3tools/contracts/project";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import * as T3Rpc from "../services/T3Rpc.ts";
import { environmentRouter } from "./environment.ts";

export class IgnoredFilesError extends Schema.TaggedError<IgnoredFilesError>()(
  "IgnoredFilesError",
  { cwd: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not list the ignored files of ${this.cwd}.`;
  }
}

/**
 * The untracked files git ignores in a project folder, as apps/web's
 * `projectEnvironment.listIgnoredFiles`; `query` filters on servers that support it.
 */
export class ListIgnoredFiles extends Query.Service<ListIgnoredFiles>()(
  "newThread/ListIgnoredFiles",
  {
    args: {
      environmentId: EnvironmentId,
      cwd: Schema.String,
      query: Schema.optional(Schema.String),
    },
    success: ProjectListIgnoredFilesResult,
    error: IgnoredFilesError,
    staleTime: "30 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<T3Rpc.T3Rpc>();
      return ({ environmentId, cwd, query }) =>
        route.effect(
          environmentId,
          Effect.flatMap(T3Rpc.T3Rpc, (rpc) => rpc.client).pipe(
            Effect.flatMap((client) =>
              client[WS_METHODS.projectsListIgnoredFiles]({
                cwd,
                ...(query === undefined ? {} : { query }),
              }),
            ),
            Effect.mapError((cause) => new IgnoredFilesError({ cwd, cause })),
          ),
        );
    }),
  );
}
