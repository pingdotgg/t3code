// oxlint-disable effecttsgo/node-builtin-import -- randomUUID only makes dispatch command ids unique; nothing replays or seeds them
import * as NodeCrypto from "node:crypto";

import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { sameThreadGroup, type ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import type * as Cause from "effect/Cause";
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
export const launchKey = (once: string) => CommandId.make(`spawn-group:launch:${once}`);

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
        // A launch here can save its thread and still fail, so `joined` may miss one.
        threads.getShellSnapshot({ groupId: group.id }).pipe(
          Effect.flatMap(({ threads: members }) =>
            members.some((member) => member.id !== parentId)
              ? Effect.void
              : threads.dispatch({
                  type: "thread.group.set",
                  commandId: CommandId.make(`spawn-group:undo:${NodeCrypto.randomUUID()}`),
                  threadId: parentId,
                  group: null,
                  expectedGroup: group,
                  // A thread can join after the read above.
                  onlyIfAlone: true,
                }),
          ),
          Effect.ignore,
        ),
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
 * Runs a launch whose `thread.create` can group the thread. It counts as in flight,
 * so a linked launch that fails meanwhile cannot take the parent out of the group this one joins.
 */
export const besideLinkedLaunches = <A, E, R>(
  threads: Threads,
  parentId: ThreadId,
  launch: Effect.Effect<A, E, R>,
  joinedGroup: (result: A) => ThreadGroup | null | undefined,
  uncertainGroup?: (cause: Cause.Cause<E>) => ThreadGroup | undefined,
) =>
  Effect.acquireUseRelease(
    enterBatch(parentId),
    (batch) =>
      (batch.undoing === undefined
        ? launch
        : Deferred.await(batch.undoing).pipe(Effect.andThen(launch))
      ).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            const group = Exit.isSuccess(exit)
              ? joinedGroup(exit.value)
              : uncertainGroup?.(exit.cause);
            if (group) batch.joined.add(group.id);
          }),
        ),
      ),
    (batch) => leaveBatch(threads, parentId, batch),
  );

/**
 * Groups a thread launched on a linked machine. An ungrouped parent joins a new group first, so
 * racing launches share it. A retry looks like a first launch, so `once` is one key per thread.
 */
export const groupSpawnedThread = Effect.fn("SpawnGroup.groupSpawnedThread")(function* <E, R>(
  scope: McpInvocationScope,
  threads: Threads,
  parentId: ThreadId,
  joinChild: (group: ThreadGroup) => Effect.Effect<unknown, E, R>,
  once?: string,
) {
  if (scope.threadGroups !== true) return;
  yield* Effect.acquireUseRelease(
    enterBatch(parentId),
    (batch) => groupInBatch(batch, threads, parentId, joinChild, once),
    (batch) => leaveBatch(threads, parentId, batch),
  );
});

const groupInBatch = Effect.fnUntraced(function* <E, R>(
  batch: Batch,
  threads: Threads,
  parentId: ThreadId,
  joinChild: (group: ThreadGroup) => Effect.Effect<unknown, E, R>,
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
        commandId: launchKey(once ?? NodeCrypto.randomUUID()),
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
    if (group === undefined) return;
  }
  const used = group;
  yield* joinChild(used).pipe(
    Effect.onExit((exit) =>
      Effect.sync(() => {
        if (Exit.isSuccess(exit) || Exit.hasInterrupts(exit)) batch.joined.add(used.id);
      }),
    ),
    Effect.ignore,
  );
});
