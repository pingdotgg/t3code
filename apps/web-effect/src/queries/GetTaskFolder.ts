import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { TaskFolder } from "@t3tools/contracts/workspaceFolders";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import { DetailsActionError } from "../domain/thread/detailsData.ts";
import { ThreadApi } from "../services/ThreadApi.ts";
import { environmentRouter } from "./environment.ts";

/**
 * The task folder a thread's worktree belongs to, or null for a single worktree. Adding a
 * repository changes it, so that invalidates the entry.
 */
export class GetTaskFolder extends Query.Service<GetTaskFolder>()("workspace/GetTaskFolder", {
  args: { environmentId: EnvironmentId, worktreePath: Schema.String },
  success: Schema.NullOr(TaskFolder),
  error: DetailsActionError,
  staleTime: 0,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ThreadApi>();
      return ({ environmentId, worktreePath }) =>
        route.effect(
          environmentId,
          Effect.flatMap(ThreadApi, (api) => api.taskFolder(worktreePath)),
        );
    }),
  );
}
