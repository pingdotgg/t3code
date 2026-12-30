// oxlint-disable effecttsgo/node-builtin-import -- randomUUID only makes dispatch command ids unique; nothing replays or seeds them
import * as NodeCrypto from "node:crypto";

import { CommandId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { sameThreadGroup, type ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import {
  canShareGroup,
  newGroupFor,
  LaunchGroupFactory,
} from "../orchestration-v2/threadGroups.ts";
import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { isPeerTransportFailure } from "../peer/PeerMcpClient.ts";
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
  proposal: { group?: ThreadGroup | undefined };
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
      proposal: {},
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
    batch.proposal = {};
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
        Effect.provideService(LaunchGroupFactory, (launcher) =>
          launcher.id === parentId
            ? (batch.proposal.group ??= newGroupFor(launcher))
            : newGroupFor(launcher),
        ),
        Effect.tap((result) =>
          Effect.sync(() => {
            const group = joinedGroup(result);
            if (group) {
              batch.joined.add(group.id);
              if (batch.proposal.group?.id === group.id) batch.proposal = {};
            }
          }),
        ),
      ),
    (batch) => leaveBatch(threads, parentId, batch),
  );

/**
 * A linked launch only reveals its retry key (the remote thread id) after it returns. Share
 * a proposed group with concurrent launches, but leave the parent alone until then.
 */
export const launchLinked = Effect.fn("SpawnGroup.launchLinked")(function* <
  A extends { readonly threadId: ThreadId },
  E,
  R,
  E2,
  R2,
>(
  scope: McpInvocationScope,
  threads: Threads,
  parentId: ThreadId,
  environmentId: EnvironmentId,
  forward: (group?: ThreadGroup) => Effect.Effect<A, E, R>,
  confirm: (threadId: ThreadId, group: ThreadGroup) => Effect.Effect<unknown, E2, R2>,
  readGroup: (threadId: ThreadId) => Effect.Effect<ThreadGroup | undefined, E2, R2>,
) {
  if (!scope.threadGroups) return yield* forward();
  return yield* Effect.acquireUseRelease(
    enterBatch(parentId),
    (batch) =>
      Effect.gen(function* () {
        if (batch.undoing !== undefined) yield* Deferred.await(batch.undoing);
        const proposal = batch.proposal;
        const parent = yield* threads
          .getThreadShell(parentId)
          .pipe(Effect.orElseSucceed(() => null));
        if (!parent || !canShareGroup(parent)) return yield* forward();
        const group = parent.group ?? (proposal.group ??= newGroupFor(parent));
        const result = yield* forward(group);
        // An older peer ignores the launch header. One with groups off refuses the confirmation.
        yield* groupSpawnedThread(
          scope,
          threads,
          parentId,
          (current) =>
            confirm(result.threadId, current).pipe(
              // A replay can return a worker created with an earlier proposal. Check what
              // landed before retrying only the guarded group change, never the launch.
              Effect.catchIf(isPeerTransportFailure, (loss) =>
                readGroup(result.threadId).pipe(
                  Effect.mapError(() => loss),
                  Effect.flatMap((actual) =>
                    sameThreadGroup(actual, current)
                      ? Effect.void
                      : confirm(result.threadId, current),
                  ),
                ),
              ),
              // An unreachable peer may already have saved the worker in this group.
              Effect.tapError((error) =>
                Effect.sync(() => {
                  if (isPeerTransportFailure(error) && current.id === group?.id)
                    batch.joined.add(current.id);
                }),
              ),
            ),
          `${environmentId}:${result.threadId}`,
          parent.group == null && batch.proposal === proposal,
        );
        return result;
      }),
    (batch) => leaveBatch(threads, parentId, batch),
  );
});

/** A linked peer already launched its thread. Claim its group only once across retries. */
export const groupSpawnedThread = Effect.fn("SpawnGroup.groupSpawnedThread")(function* <E, R>(
  scope: McpInvocationScope,
  threads: Threads,
  parentId: ThreadId,
  joinChild: (group: ThreadGroup) => Effect.Effect<unknown, E, R>,
  once?: string,
  canCreate = true,
) {
  if (scope.threadGroups !== true) return;
  yield* Effect.acquireUseRelease(
    enterBatch(parentId),
    (batch) => groupInBatch(batch, threads, parentId, joinChild, once, canCreate),
    (batch) => leaveBatch(threads, parentId, batch),
  );
});

const groupInBatch = Effect.fnUntraced(function* <E, R>(
  batch: Batch,
  threads: Threads,
  parentId: ThreadId,
  joinChild: (group: ThreadGroup) => Effect.Effect<unknown, E, R>,
  once: string | undefined,
  canCreate: boolean,
) {
  if (batch.undoing !== undefined) yield* Deferred.await(batch.undoing);
  const proposal = batch.proposal;
  const groupOfParent = threads.getThreadShell(parentId).pipe(
    Effect.map((parent) => parent?.group ?? undefined),
    Effect.orElseSucceed(() => undefined),
  );
  const parent = yield* threads.getThreadShell(parentId).pipe(Effect.orElseSucceed(() => null));
  // A subagent made before subagents stopped inheriting groups still carries its parent's.
  if (parent === null || !canShareGroup(parent)) return;
  // A delayed reply must not regroup a parent the user removed. Record the no-op
  // with the same command id so retrying this launch cannot regroup it either.
  const made = parent.group || !canCreate ? undefined : (proposal.group ??= newGroupFor(parent));
  let group = parent.group ?? made;
  let replay = false;
  if (made !== undefined || once !== undefined) {
    // Not interruptible, so a cancelled launch still records the group that it made.
    const claim = yield* threads
      .dispatch({
        type: "thread.group.set",
        commandId: CommandId.make(`spawn-group:launch:${once ?? NodeCrypto.randomUUID()}`),
        threadId: parentId,
        group: group ?? null,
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
            // Reads already in flight keep the proposal they started with. A later launch
            // after the user removes the parent must get a fresh group.
            if (made && claim !== "seen" && batch.proposal === proposal) batch.proposal = {};
            if (claim === "claimed" && made !== undefined) batch.made.push(made);
          }),
        ),
        Effect.uninterruptible,
      );
    if (claim === "seen") {
      if (!parent.group) return;
      replay = true;
    }
    if (claim === "lost") {
      // Another launch or the user changed the parent's group first. The new thread follows it.
      // An unchanged group was refused for another reason, such as Thread groups turned off.
      const current = yield* groupOfParent;
      if (sameThreadGroup(current, parent.group)) return;
      group = current;
    }
  }
  if (group === undefined) return;
  const used = group;
  const confirmation =
    once === undefined ? undefined : CommandId.make(`spawn-group:confirm:${once}:${used.id}`);
  // The parent claim is final. Only an interrupted confirmation for this same group can retry.
  if (replay && (!confirmation || !(yield* threads.needsGroupConfirmation(parentId, confirmation))))
    return;
  const finish = (answered: boolean) =>
    confirmation && (replay || !answered)
      ? threads.recordGroupConfirmation(parentId, confirmation, answered)
      : Effect.void;
  yield* joinChild(used).pipe(
    Effect.onExit((exit) =>
      Effect.sync(() => {
        if (Exit.isSuccess(exit) || Exit.hasInterrupts(exit)) batch.joined.add(used.id);
      }),
    ),
    Effect.matchEffect({
      onFailure: (error) => finish(!isPeerTransportFailure(error)),
      onSuccess: () => finish(true),
    }),
    Effect.ignore,
  );
});
