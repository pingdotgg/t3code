import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { EnvironmentShells } from "@t3tools/client-runtime/state/shell";
import { collectChildThreadInputs } from "@t3tools/client-runtime/state/threads";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import { Environments } from "../services/Environments.ts";

/** A subagent or side chat under a thread that waits on the user. */
export const ChildThreadInput = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: Schema.String,
  sideChat: Schema.Boolean,
  /** It asks for an approval rather than an answer. */
  approval: Schema.Boolean,
});
export type ChildThreadInput = typeof ChildThreadInput.Type;

const sameInputs = (
  left: ReadonlyArray<ChildThreadInput>,
  right: ReadonlyArray<ChildThreadInput>,
) =>
  left.length === right.length &&
  left.every(
    (child, index) =>
      child.environmentId === right[index]?.environmentId &&
      child.threadId === right[index]?.threadId &&
      child.title === right[index]?.title &&
      child.sideChat === right[index]?.sideChat &&
      child.approval === right[index]?.approval,
  );

/**
 * apps/web's child thread inputs: the subagents and side chats under a thread, at any depth and
 * across the enabled environments (a delegated task is a child too), that wait on the user. Read
 * from their shell summaries, so no child transcript is synced.
 */
export class LiveChildThreadInputs extends Query.StreamService<LiveChildThreadInputs>()(
  "thread/LiveChildThreadInputs",
  {
    args: { environmentId: EnvironmentId, threadId: ThreadId },
    success: Schema.Array(ChildThreadInput),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments;
      // A host without client-runtime's shells, such as a test app, has no children to report.
      const shellsOption = yield* Effect.serviceOption(EnvironmentShells.EnvironmentShells);
      return ({ environmentId, threadId }) => {
        if (Option.isNone(shellsOption)) return Stream.make([]);
        const shells = shellsOption.value;
        const parent = threadKey({ environmentId, threadId });
        return environments.entries.pipe(
          Stream.map((entries) =>
            entries.filter((entry) => entry.enabled !== false).map((entry) => entry.environmentId),
          ),
          Stream.changesWith(
            (left, right) =>
              left.length === right.length && left.every((id, index) => id === right[index]),
          ),
          Stream.switchMap((ids) =>
            Stream.zipLatestAll(
              ...ids.map((id) =>
                shells.changes(id).pipe(
                  Stream.map(
                    (state) =>
                      [
                        id,
                        Option.match(state.snapshot, {
                          onNone: () => [],
                          onSome: (snapshot) => snapshot.threads,
                        }),
                      ] as const,
                  ),
                ),
              ),
            ),
          ),
          Stream.map((threadsByEnvironment) =>
            collectChildThreadInputs(threadsByEnvironment, parent).map(
              ({ environmentId: childEnvironment, thread }) => ({
                environmentId: childEnvironment,
                threadId: thread.id,
                title: thread.title,
                sideChat: thread.lineage.sideChat === true,
                // apps/web's hasPendingApprovals: a sign-in refresh is no approval.
                approval:
                  thread.pendingRuntimeRequest !== undefined &&
                  thread.pendingRuntimeRequest !== null &&
                  thread.pendingRuntimeRequest.kind !== "user_input" &&
                  thread.pendingRuntimeRequest.kind !== "auth_refresh",
              }),
            ),
          ),
          Stream.changesWith(sameInputs),
        );
      };
    }),
  );
}
