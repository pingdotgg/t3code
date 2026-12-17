// oxlint-disable effecttsgo/node-builtin-import -- randomUUID only makes dispatch command ids unique; nothing replays or seeds them
import * as NodeCrypto from "node:crypto";

import {
  CommandId,
  sameThreadGroup,
  type OrchestrationV2ThreadShell,
  type ThreadGroup,
  type ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { canShareGroup, newGroupFor } from "../orchestration-v2/threadGroups.ts";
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

type InlineSpawnGroupParent = Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "group"
  | "lineage"
  | "delegatedFrom"
  | "workflowRun"
  | "archivedAt"
  | "settledAt"
  | "settledOverride"
  | "snoozedUntil"
>;

/**
 * The group a new thread can carry on its own create command, when its parent already has one.
 * Undefined when the parent must still claim a new group after the child is created, or when
 * snooze inheritance or a pending undo requires the full `thread.group.set` path.
 */
export const existingSpawnGroup = (
  scope: Pick<McpInvocationScope, "threadGroups">,
  parent: InlineSpawnGroupParent | undefined,
): ThreadGroup | undefined =>
  scope.threadGroups === true &&
  parent !== undefined &&
  parent.group != null &&
  canShareGroup(parent) &&
  parent.archivedAt === null &&
  parent.settledAt === null &&
  parent.settledOverride !== "settled" &&
  parent.snoozedUntil == null &&
  batches.get(parent.id)?.undoing === undefined &&
  !undoneGroupIds.has(parent.group.id)
    ? parent.group
    : undefined;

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
const UNDONE_GROUP_IDS_LIMIT = 256;
const undoneGroupIds = new Set<string>();

const recordUndoneGroup = (groupId: string) => {
  undoneGroupIds.delete(groupId);
  undoneGroupIds.add(groupId);
  if (undoneGroupIds.size > UNDONE_GROUP_IDS_LIMIT) {
    const oldest = undoneGroupIds.values().next().value;
    if (oldest !== undefined) undoneGroupIds.delete(oldest);
  }
};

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
    for (const group of empty) recordUndoneGroup(group.id);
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

const reconcileInlineGroup = Effect.fnUntraced(function* <A>(
  scope: Pick<McpInvocationScope, "threadGroups">,
  threads: Threads,
  parentId: ThreadId,
  candidate: ThreadGroup,
  result: A,
  appliedChildId: (result: A, group: ThreadGroup) => ThreadId | undefined,
) {
  const childId = appliedChildId(result, candidate);
  if (childId === undefined) return { result, inlineGroup: candidate, kept: false };
  const afterParent = yield* threads
    .getThreadShell(parentId)
    .pipe(Effect.orElseSucceed(() => null));
  if (existingSpawnGroup(scope, afterParent ?? undefined)?.id === candidate.id) {
    return { result, inlineGroup: candidate, kept: true };
  }
  // Parent moved, ungrouped, or snoozed during launch. Clear the stale group only while the
  // child still holds it so any user move on the child survives; retry transient dispatch errors.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const cleared = yield* threads
      .dispatch({
        type: "thread.group.set",
        commandId: CommandId.make(`spawn-group:reconcile:${NodeCrypto.randomUUID()}`),
        threadId: childId,
        group: null,
        expectedGroup: candidate,
      })
      .pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
    if (cleared) {
      return { result, inlineGroup: undefined as ThreadGroup | undefined, kept: false };
    }
    const currentChild = yield* threads
      .getThreadShell(childId)
      .pipe(Effect.orElseSucceed(() => null));
    if (currentChild !== null && currentChild.group?.id !== candidate.id) {
      return { result, inlineGroup: candidate as ThreadGroup | undefined, kept: true };
    }
  }
  return { result, inlineGroup: undefined as ThreadGroup | undefined, kept: false };
});

/**
 * Refreshes the parent's shell right before thread creation, revalidates its group, tracks it
 * inside any pending batch for `parent`, and reconciles after creation if the parent moved,
 * ungrouped, or snoozed while `run` was in flight.
 */
export const withInlineSpawnGroup = <A, E, R>(
  scope: Pick<McpInvocationScope, "threadGroups">,
  threads: Threads,
  parent: InlineSpawnGroupParent | undefined,
  run: (group: ThreadGroup | undefined) => Effect.Effect<A, E, R>,
  appliedChildId: (result: A, group: ThreadGroup) => ThreadId | undefined,
): Effect.Effect<{ readonly result: A; readonly inlineGroup: ThreadGroup | undefined }, E, R> => {
  const runUngrouped = () =>
    run(undefined).pipe(
      Effect.map((result) => ({ result, inlineGroup: undefined as ThreadGroup | undefined })),
    );
  const runReconciled = (parentId: ThreadId, candidate: ThreadGroup) =>
    run(candidate).pipe(
      Effect.flatMap((result) =>
        reconcileInlineGroup(scope, threads, parentId, candidate, result, appliedChildId),
      ),
    );
  return Effect.suspend(() => {
    if (scope.threadGroups !== true || parent === undefined) return runUngrouped();
    return threads.getThreadShell(parent.id).pipe(
      Effect.orElseSucceed(() => null),
      Effect.flatMap((currentParent) => {
        const candidate = existingSpawnGroup(scope, currentParent ?? undefined);
        if (candidate === undefined) return runUngrouped();
        if (!batches.has(parent.id)) {
          return runReconciled(parent.id, candidate).pipe(
            Effect.map(({ result, inlineGroup }) => ({ result, inlineGroup })),
          );
        }
        return Effect.acquireUseRelease(
          enterBatch(parent.id),
          (batch) =>
            Effect.suspend(() => {
              if (batch.undoing !== undefined || undoneGroupIds.has(candidate.id)) {
                return runUngrouped();
              }
              return runReconciled(parent.id, candidate).pipe(
                Effect.onExit((exit) =>
                  Effect.sync(() => {
                    if ((Exit.isSuccess(exit) && exit.value.kept) || Exit.hasInterrupts(exit)) {
                      batch.joined.add(candidate.id);
                    }
                  }),
                ),
                Effect.map(({ result, inlineGroup }) => ({ result, inlineGroup })),
              );
            }),
          (batch) => leaveBatch(threads, parent.id, batch),
        );
      }),
    );
  });
};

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
      const current = yield* threads.getThreadShell(parentId).pipe(
        Effect.map((shell) => shell?.group ?? undefined),
        Effect.orElseSucceed(() => undefined),
      );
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
