import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import * as T3Rpc from "../services/T3Rpc.ts";
import { environmentRouter } from "./environment.ts";

/**
 * Whether a thread's task folder keeps the project folder itself as a worktree, as apps/web's
 * RevertConfirmHost reads it: only a task folder whose project is not one restores its
 * repositories when the thread's own snapshot is missing. Null without a task folder, or when
 * the read fails.
 */
export class GetTaskFolderProjectIsWorktree extends Query.Service<GetTaskFolderProjectIsWorktree>()(
  "thread/GetTaskFolderProjectIsWorktree",
  {
    args: { environmentId: EnvironmentId, worktreePath: Schema.String },
    success: Schema.NullOr(Schema.Boolean),
    staleTime: "30 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<T3Rpc.T3Rpc>();
      return ({ environmentId, worktreePath }) =>
        route.effect(
          environmentId,
          Effect.flatMap(T3Rpc.T3Rpc, (rpc) => rpc.client).pipe(
            Effect.flatMap((client) => client[WS_METHODS.workspaceTaskFolder]({ worktreePath })),
            Effect.map((result) => result.taskFolder?.projectIsWorktree ?? null),
            Effect.orElseSucceed(() => null),
          ),
        );
    }),
  );
}
