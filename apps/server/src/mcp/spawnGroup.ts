// oxlint-disable effecttsgo/node-builtin-import -- randomUUID only makes dispatch command ids unique; nothing replays or seeds them
import * as NodeCrypto from "node:crypto";

import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  sameThreadGroup,
  type OrchestrationV2ThreadShell,
  type ThreadGroup,
} from "@t3tools/contracts/orchestrationV2";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import {
  canShareGroup,
  holdLaunchGroup,
  newGroupFor,
  releaseLaunchGroup,
} from "../orchestration-v2/threadGroups.ts";
import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type { LaunchGroup, LaunchGroupAnswer } from "../peer/PeerMcpClient.ts";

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
    // Launches here and on linked machines that find the parent ungrouped make one group.
    holdLaunchGroup(parentId);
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
      releaseLaunchGroup(parentId);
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
                }),
          ),
          Effect.ignore,
        ),
      { discard: true },
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          batch.undoing = undefined;
          if (batch.launches === 0) {
            batches.delete(parentId);
            releaseLaunchGroup(parentId);
          }
          Deferred.doneUnsafe(undoing, Effect.void);
        }),
      ),
    );
  });

/**
 * Runs a launch on this machine, whose `thread.create` groups the thread. It counts as in flight,
 * so a linked launch that fails meanwhile cannot take the parent out of the group this one joins.
 */
export const besideLinkedLaunches = <A, E, R>(
  threads: Threads,
  parentId: ThreadId,
  launch: Effect.Effect<A, E, R>,
  joinedGroup: (result: A) => ThreadGroup | null | undefined,
) =>
  Effect.acquireUseRelease(
    enterBatch(parentId),
    (batch) =>
      (batch.undoing === undefined
        ? launch
        : Deferred.await(batch.undoing).pipe(Effect.andThen(launch))
      ).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            const group = joinedGroup(result);
            if (group) batch.joined.add(group.id);
          }),
        ),
      ),
    (batch) => leaveBatch(threads, parentId, batch),
  );

/**
 * Puts the parent in `group` if its group is still `expected`. `seen` is a `key` used before: a
 * retried launch, which changes nothing. Not interruptible, so a cancelled launch still records
 * the group that it made.
 */
const claimGroup = (
  batch: Batch,
  threads: Threads,
  parentId: ThreadId,
  group: ThreadGroup,
  expected: ThreadGroup | null,
  key: string = NodeCrypto.randomUUID(),
) =>
  threads
    .dispatch({
      type: "thread.group.set",
      commandId: CommandId.make(`spawn-group:launch:${key}`),
      threadId: parentId,
      group,
      expectedGroup: expected,
    })
    .pipe(
      Effect.match({
        onSuccess: (result) => (result.replayed ? ("seen" as const) : ("claimed" as const)),
        onFailure: (error) =>
          error._tag === "OrchestratorCommandPreviouslyRejectedError"
            ? ("seen" as const)
            : ("lost" as const),
      }),
      Effect.tap((claim) =>
        Effect.sync(() => {
          if (claim === "claimed" && expected === null) batch.made.push(group);
        }),
      ),
      Effect.uninterruptible,
    );

const readParent = (threads: Threads, parentId: ThreadId) =>
  threads.getThreadShell(parentId).pipe(Effect.orElseSucceed(() => null));

/** The group a launch sends with its request, given the parent as the launch just read it. */
export type GroupFor = (parent: OrchestrationV2ThreadShell) => LaunchGroup | undefined;

/**
 * Starts a thread on a linked machine in its parent's group: `launch` sends the group with its
 * request. The parent is written only once the machine there answers that the thread is in it,
 * so a launch that fails or is refused changes nothing. `regroup` is `t3_thread_group` there
 * (null ungroups); `once` keys it per thread for an older machine, which ignores the group sent.
 */
export const launchLinked = <A, E, R, E2, R2>(
  threads: Threads,
  parentId: ThreadId,
  launch: (groupFor: GroupFor) => Effect.Effect<A, E, R>,
  regroup: (launched: A, group: ThreadGroup | null) => Effect.Effect<unknown, E2, R2>,
  once: (launched: A) => string,
) =>
  Effect.acquireUseRelease(
    enterBatch(parentId),
    (batch) => launchInBatch(batch, threads, parentId, launch, regroup, once),
    (batch) => leaveBatch(threads, parentId, batch),
  );

const launchInBatch = Effect.fnUntraced(function* <A, E, R, E2, R2>(
  batch: Batch,
  threads: Threads,
  parentId: ThreadId,
  launch: (groupFor: GroupFor) => Effect.Effect<A, E, R>,
  regroup: (launched: A, group: ThreadGroup | null) => Effect.Effect<unknown, E2, R2>,
  once: (launched: A) => string,
) {
  if (batch.undoing !== undefined) yield* Deferred.await(batch.undoing);
  const sent: { group?: ThreadGroup; made?: boolean; answer?: LaunchGroupAnswer } = {};
  const groupFor: GroupFor = (parent) => {
    // A subagent made before subagents stopped inheriting groups still carries its parent's.
    if (!canShareGroup(parent)) return undefined;
    const group = parent.group ?? newGroupFor(parent);
    if (group === undefined) return undefined;
    sent.group = group;
    sent.made = !parent.group;
    return { group, answered: (answer) => Effect.sync(() => void (sent.answer = answer)) };
  };
  const launched = yield* launch(groupFor);
  const { group, made, answer } = sent;
  if (group === undefined || answer === undefined || answer === "notJoined") return launched;
  if (answer === "older") {
    yield* groupInBatch(batch, threads, parentId, (to) => regroup(launched, to), once(launched));
    return launched;
  }
  // The thread there is in the group, so an ungrouped parent joins it now.
  const claimed =
    made === true && (yield* claimGroup(batch, threads, parentId, group, null)) === "claimed";
  const parent = claimed ? null : yield* readParent(threads, parentId);
  let current = claimed ? group : (parent?.group ?? undefined);
  if (current?.id === group.id) {
    batch.joined.add(group.id);
    return launched;
  }
  // The parent's group changed while the request was on its way, so the new thread follows it.
  // A parent the user took out of its group joins a new one with the thread, as for any launch.
  if (current === undefined && made !== true && parent !== null) {
    const fresh = newGroupFor(parent);
    if (fresh && (yield* claimGroup(batch, threads, parentId, fresh, null)) === "claimed")
      current = fresh;
  }
  const followed = current;
  yield* regroup(launched, null).pipe(
    Effect.andThen(followed === undefined ? Effect.void : regroup(launched, followed)),
    Effect.tap(() =>
      Effect.sync(() => {
        if (followed !== undefined) batch.joined.add(followed.id);
      }),
    ),
    Effect.ignore,
  );
  return launched;
});

/** Groups a thread that an older linked machine started outside its parent's group. */
const groupInBatch = Effect.fnUntraced(function* <E, R>(
  batch: Batch,
  threads: Threads,
  parentId: ThreadId,
  joinChild: (group: ThreadGroup) => Effect.Effect<unknown, E, R>,
  once: string,
) {
  if (batch.undoing !== undefined) yield* Deferred.await(batch.undoing);
  const parent = yield* readParent(threads, parentId);
  if (parent === null || !canShareGroup(parent)) return;
  const made = parent.group ? undefined : newGroupFor(parent);
  let group = parent.group ?? made;
  if (group === undefined) return;
  const claim = yield* claimGroup(batch, threads, parentId, group, parent.group ?? null, once);
  if (claim === "seen") return;
  if (claim === "lost") {
    // Another launch or the user changed the parent's group first. The new thread follows it.
    // An unchanged group was refused for another reason, such as Thread groups turned off.
    const current = (yield* readParent(threads, parentId))?.group ?? undefined;
    if (sameThreadGroup(current, parent.group)) return;
    group = current;
  }
  if (group === undefined) return;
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
