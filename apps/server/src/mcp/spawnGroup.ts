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
import * as Fiber from "effect/Fiber";

import { canShareGroup, newGroupFor } from "../orchestration-v2/threadGroups.ts";
import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type { LaunchGroup, LaunchGroupStep } from "../peer/PeerMcpClient.ts";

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
  /** The new group that launches which found the parent ungrouped send, until one of them claims it. */
  reserved: ThreadGroup | undefined;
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
      reserved: undefined,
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
    batch.reserved = undefined;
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
  key: string,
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
          if (claim !== "claimed" || expected !== null) return;
          batch.made.push(group);
          // A launch that finds the parent ungrouped after this found it taken out of the group.
          if (batch.reserved?.id === group.id) batch.reserved = undefined;
        }),
      ),
      Effect.uninterruptible,
    );

const groupOfParent = (threads: Threads, parentId: ThreadId) =>
  threads.getThreadShell(parentId).pipe(
    Effect.map((parent) => parent?.group ?? undefined),
    Effect.orElseSucceed(() => undefined),
  );

/** The group a launch sends with its request, given the parent as the launch just read it. */
export type GroupFor = (
  parent: OrchestrationV2ThreadShell,
) => ((retryKey: string | undefined) => LaunchGroup) | undefined;

/**
 * Starts a thread on a linked machine in its parent's group: `launch` sends the group with its
 * request. An ungrouped parent joins a new one as the request leaves, never before, and racing
 * launches share it. `regroup` is `t3_thread_group` there (null ungroups), for an older machine
 * that ignores the group it was sent; `once` keys that per thread, as a retry looks like a launch.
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
  const sent: {
    group?: ThreadGroup;
    step?: LaunchGroupStep;
    claim?: Fiber.Fiber<"claimed" | "seen" | "lost">;
  } = {};
  const groupFor: GroupFor = (parent) => {
    // A subagent made before subagents stopped inheriting groups still carries its parent's.
    if (!canShareGroup(parent)) return undefined;
    const made = parent.group ? undefined : (batch.reserved ??= newGroupFor(parent));
    const group = parent.group ?? made;
    if (group === undefined) return undefined;
    return (retryKey) => ({
      group,
      progress: (step) =>
        Effect.suspend(() => {
          const leaving = sent.step === undefined;
          sent.group = group;
          sent.step = step;
          if (!leaving || made === undefined) return Effect.void;
          return claimGroup(
            batch,
            threads,
            parentId,
            made,
            null,
            retryKey ?? NodeCrypto.randomUUID(),
          ).pipe(
            Effect.forkDetach,
            Effect.map((claim) => {
              sent.claim = claim;
            }),
          );
        }),
    });
  };
  const launched = yield* launch(groupFor).pipe(
    Effect.onExit(() =>
      Effect.suspend(() => {
        // No answer to a request that left: the thread may be there, in the group.
        if (sent.group !== undefined && sent.step === "sent") batch.joined.add(sent.group.id);
        return sent.claim === undefined ? Effect.void : Fiber.await(sent.claim);
      }),
    ),
  );
  const { group, step } = sent;
  if (group === undefined) return launched;
  if (step === "older") {
    yield* groupInBatch(batch, threads, parentId, (to) => regroup(launched, to), once(launched));
    return launched;
  }
  if (step !== "joined") return launched;
  let claim = sent.claim === undefined ? "claimed" : yield* Fiber.join(sent.claim);
  // A retry whose first try never started the thread: this one did, so the parent joins now.
  if (claim === "seen")
    claim = yield* claimGroup(batch, threads, parentId, group, null, NodeCrypto.randomUUID());
  const current = claim === "lost" ? yield* groupOfParent(threads, parentId) : group;
  if (current?.id === group.id) {
    batch.joined.add(group.id);
    return launched;
  }
  // Another launch or the user changed the parent's group as the request left. The new thread
  // follows it, and leaves the group when the parent has none.
  yield* regroup(launched, null).pipe(
    Effect.andThen(current === undefined ? Effect.void : regroup(launched, current)),
    Effect.tap(() =>
      Effect.sync(() => {
        if (current !== undefined) batch.joined.add(current.id);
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
  const parent = yield* threads.getThreadShell(parentId).pipe(Effect.orElseSucceed(() => null));
  if (parent === null || !canShareGroup(parent)) return;
  const made = parent.group ? undefined : newGroupFor(parent);
  let group = parent.group ?? made;
  if (group === undefined) return;
  const claim = yield* claimGroup(batch, threads, parentId, group, parent.group ?? null, once);
  if (claim === "seen") return;
  if (claim === "lost") {
    // Another launch or the user changed the parent's group first. The new thread follows it.
    // An unchanged group was refused for another reason, such as Thread groups turned off.
    const current = yield* groupOfParent(threads, parentId);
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
