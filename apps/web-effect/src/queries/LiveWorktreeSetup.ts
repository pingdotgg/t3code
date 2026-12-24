import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import { WorktreeSetupState } from "../domain/thread/worktreeSetup.ts";
import { ClientError } from "../services/Environments.ts";
import { ThreadApi } from "../services/ThreadApi.ts";
import { environmentRouter } from "./environment.ts";

/** A thread's worktree setup as its timeline shows it; null while it has none. */
export class LiveWorktreeSetup extends Query.StreamService<LiveWorktreeSetup>()(
  "thread/LiveWorktreeSetup",
  {
    args: { environmentId: EnvironmentId, threadId: ThreadId },
    success: Schema.NullOr(WorktreeSetupState),
    error: ClientError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ThreadApi>();
      return ({ environmentId, threadId }) =>
        route.stream(
          environmentId,
          Stream.unwrap(Effect.map(ThreadApi, (api) => api.worktreeSetup(threadId))),
        );
    }),
  );
}
