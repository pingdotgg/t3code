// oxlint-disable effecttsgo/node-builtin-import -- randomUUID only makes dispatch command ids unique; nothing replays or seeds them
import * as NodeCrypto from "node:crypto";

import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { sameThreadGroup, type ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { canShareGroup, newGroupFor } from "../orchestration-v2/threadGroups.ts";
import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";

type Threads = ThreadManagement.ThreadManagementService["Service"];

/**
 * The launches in flight for one parent. A launch enters before it reads the parent, so one that
 * still waits on its claim counts. The parent leaves a group made here only when the last launch
 * ends and no thread joined that group. A launch that succeeds beside one that fails keeps the
 * parent with its thread. A cancelled join may have landed, so it counts as one that did.
 */
type Batch = {
  launches: number;
  made: ThreadGroup[];
  readonly joined: Set<string>;
  /** Set while the parent leaves an empty group. A launch that starts meanwhile waits for it. */
  undoing: Deferred.Deferred<void> | undefined;
};
const batches = new Map<ThreadId, Batch>();

const enterBatch = (parentId: ThreadId) =>
  Effect.sync(() => {
    const batch: Batch = batches.get(parentId) ?? {
      launches: 0,
      made: [],
      joined: new Set<string>(),
      undoing: undefined,
    };
    batches.set(parentId, batch);
    batch.launches += 1;
    return batch;
  });

const leaveBatch = (threads: Threads, parentId: ThreadId, batch: Batch) =>
  Effect.suspend(() => {
    batch.launches -= 1;
    if (batch.launches > 0 || batch.undoing !== undefined) return Effect.void;
    const empty = batch.made.filter((group) => !batch.joined.has(group.id));
    batch.made = [];
    batch.joined.clear();
    if (empty.length === 0) {
      batches.delete(parentId);
      return Effect.void;
    }
    const undoing = Deferred.makeUnsafe<void>();
    batch.undoing = undoing;
    // `expectedGroup` refuses the undo when the user or a later launch moved the parent.
    return Effect.forEach(
      empty,
      (group) =>
        threads
          .dispatch({
            type: "thread.group.set",
            commandId: CommandId.make(`spawn-group:undo:${NodeCrypto.randomUUID()}`),
            threadId: parentId,
            group: null,
            expectedGroup: group,
          })
          .pipe(Effect.ignore),
      { discard: true },
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          batch.undoing = undefined;
          if (batch.launches === 0) batches.delete(parentId);
          Deferred.doneUnsafe(undoing, Effect.void);
        }),
      ),
    );
  });

/**
 * An ungrouped parent joins a new group before the launch, so racing launches share it. Pass no
 * `parentId` for a retry. A linked launch cannot tell, so it passes `once`, one key per thread.
 */
export const withSpawnGroup = Effect.fn("SpawnGroup.withSpawnGroup")(function* <A, E, R>(
  scope: McpInvocationScope,
  threads: Threads,
  parentId: ThreadId | undefined,
  target: { readonly threadId: ThreadId } | { readonly once: string | undefined },
  launch: (group: ThreadGroup | undefined) => Effect.Effect<A, E, R>,
  joined: (result: A, group: ThreadGroup) => boolean,
) {
  if (scope.threadGroups !== true || parentId === undefined) return yield* launch(undefined);
  return yield* Effect.acquireUseRelease(
    enterBatch(parentId),
    (batch) =>
      Effect.gen(function* () {
        const group = yield* claimGroup(
          batch,
          threads,
          parentId,
          "once" in target ? target.once : undefined,
        );
        if (group === undefined) return yield* launch(undefined);
        return yield* launch(group).pipe(
          Effect.onExit((exit) =>
            Effect.gen(function* () {
              if (Exit.isSuccess(exit)) {
                if (joined(exit.value, group)) batch.joined.add(group.id);
                return;
              }
              // A launch can save the worker and then fail to read it back, so the parent
              // leaves only when the worker is known not to have joined.
              const keep =
                "threadId" in target
                  ? yield* threads.getThreadShell(target.threadId).pipe(
                      Effect.map((worker) => worker?.group?.id === group.id),
                      Effect.orElseSucceed(() => true),
                    )
                  : Exit.hasInterrupts(exit);
              if (keep) batch.joined.add(group.id);
            }),
          ),
        );
      }),
    (batch) => leaveBatch(threads, parentId, batch),
  );
});

/** Groups a thread that a linked machine already launched. */
export const groupSpawnedThread = Effect.fn("SpawnGroup.groupSpawnedThread")(function* <E, R>(
  scope: McpInvocationScope,
  threads: Threads,
  parentId: ThreadId,
  joinChild: (group: ThreadGroup) => Effect.Effect<unknown, E, R>,
  once?: string,
) {
  yield* withSpawnGroup(
    scope,
    threads,
    parentId,
    { once },
    (group) => (group === undefined ? Effect.void : joinChild(group)),
    () => true,
  ).pipe(Effect.ignore);
});

const claimGroup = Effect.fnUntraced(function* (
  batch: Batch,
  threads: Threads,
  parentId: ThreadId,
  once: string | undefined,
) {
  if (batch.undoing !== undefined) yield* Deferred.await(batch.undoing);
  const groupOfParent = threads.getThreadShell(parentId).pipe(
    Effect.map((parent) => parent?.group ?? undefined),
    Effect.orElseSucceed(() => undefined),
  );
  const parent = yield* threads.getThreadShell(parentId).pipe(Effect.orElseSucceed(() => null));
  // A subagent made before subagents stopped inheriting groups still carries its parent's.
  if (parent === null || !canShareGroup(parent)) return;
  const made = parent.group ? undefined : newGroupFor(parent);
  let group = parent.group ?? made;
  if (group === undefined) return;
  if (made !== undefined || once !== undefined) {
    // Not interruptible, so a cancelled launch still records the group that it made.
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
        Effect.tap((claim) =>
          Effect.sync(() => {
            if (claim === "claimed" && made !== undefined) batch.made.push(made);
          }),
        ),
        Effect.uninterruptible,
      );
    if (claim === "seen") return;
    if (claim === "lost") {
      // Another launch or the user changed the parent's group first. The new thread follows it.
      // An unchanged group was refused for another reason, such as Thread groups turned off.
      const current = yield* groupOfParent;
      if (sameThreadGroup(current, parent.group)) return;
      group = current;
    }
  }
  return group;
});
