// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import { CommandId, type ThreadGroup, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { newGroupFor } from "../orchestration-v2/threadGroups.ts";
import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";

type Threads = ThreadManagement.ThreadManagementService["Service"];

/**
 * Puts a thread this machine just created in `group`. The command id is the thread's, so it joins
 * a launch group once, and never again after the user moves it.
 */
export const joinSpawnGroup = (threads: Threads, threadId: ThreadId, group: ThreadGroup) =>
  threads.dispatch({
    type: "thread.group.set",
    commandId: CommandId.make(`spawn-group:child:${threadId}`),
    threadId,
    group,
    expectedGroup: null,
  });

/**
 * New groups whose first thread has not joined yet, by group id. The parent leaves a new group
 * only when the last launch that uses it ends and none of them joined a thread. A launch that
 * succeeds beside one that fails keeps the parent with its thread. A cancelled launch may have
 * joined its thread, so it counts as one that did.
 */
const unjoinedGroups = new Map<string, { launches: number; joined: boolean }>();

/**
 * Groups a thread that `parentId` just launched, while Thread groups is on. An ungrouped parent
 * joins a new group first, so racing launches share it, and leaves it if no thread joins.
 * Never call it for a retry. A linked launch cannot tell, so it passes `once`, a key that lets
 * the parent's command run one time per launched thread.
 */
export const groupSpawnedThread = Effect.fn("SpawnGroup.groupSpawnedThread")(function* <E, R>(
  scope: McpInvocationScope,
  threads: Threads,
  parentId: ThreadId,
  joinChild: (group: ThreadGroup) => Effect.Effect<unknown, E, R>,
  once?: string,
) {
  if (scope.threadGroups !== true) return;
  const groupOfParent = threads.getThreadShell(parentId).pipe(
    Effect.map((parent) => parent?.group ?? undefined),
    Effect.orElseSucceed(() => undefined),
  );
  const parent = yield* threads.getThreadShell(parentId).pipe(Effect.orElseSucceed(() => null));
  if (parent === null) return;
  const made = parent.group ? undefined : newGroupFor(parent);
  let group = parent.group ?? made;
  if (group === undefined) return;
  let madeHere = false;
  if (made !== undefined || once !== undefined) {
    const claim = yield* threads
      .dispatch({
        type: "thread.group.set",
        commandId: CommandId.make(`spawn-group:launch:${once ?? NodeCrypto.randomUUID()}`),
        threadId: parentId,
        group,
        expectedGroup: parent.group ?? null,
      })
      .pipe(
        Effect.match({
          onSuccess: (result) => (result.replayed ? "seen" : "claimed"),
          onFailure: (error) =>
            error._tag === "OrchestratorCommandPreviouslyRejectedError" ? "seen" : "lost",
        }),
      );
    if (claim === "seen") return;
    if (claim === "lost") {
      // Another launch or the user changed the parent's group first. The new thread follows it.
      // An unchanged group was refused for another reason, such as Thread groups turned off.
      const current = yield* groupOfParent;
      if (current?.id === parent.group?.id && current?.name === parent.group?.name) return;
      group = current;
    }
    if (group === undefined) return;
    madeHere = claim === "claimed" && made !== undefined;
  }
  // The launch that made the group tracks it here, and each launch that uses it meanwhile counts.
  const use = madeHere ? { launches: 0, joined: false } : unjoinedGroups.get(group.id);
  if (use === undefined) {
    yield* joinChild(group).pipe(Effect.ignore);
    return;
  }
  if (madeHere) unjoinedGroups.set(group.id, use);
  use.launches += 1;
  const used = group;
  yield* joinChild(used).pipe(
    Effect.onExit((exit) =>
      Effect.suspend(() => {
        use.launches -= 1;
        use.joined ||= Exit.isSuccess(exit) || Exit.hasInterrupts(exit);
        if (use.launches > 0) return Effect.void;
        unjoinedGroups.delete(used.id);
        if (use.joined) return Effect.void;
        return threads
          .dispatch({
            type: "thread.group.set",
            commandId: CommandId.make(`spawn-group:undo:${NodeCrypto.randomUUID()}`),
            threadId: parentId,
            group: null,
            expectedGroup: used,
          })
          .pipe(Effect.ignore);
      }),
    ),
    Effect.ignore,
  );
});
