// oxlint-disable effecttsgo/node-builtin-import -- randomUUID only makes dispatch command ids unique; nothing replays or seeds them
import * as NodeCrypto from "node:crypto";

import { CommandId, type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { isPeerTransportFailure } from "../peer/PeerMcpClient.ts";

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
  readonly pending: Map<CommandId, ThreadGroup>;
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
      pending: new Map<CommandId, ThreadGroup>(),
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
    batch.pending.clear();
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
        Effect.tap((result) =>
          Effect.sync(() => {
            const group = joinedGroup(result);
            if (group) batch.joined.add(group.id);
          }),
        ),
      ),
    (batch) => leaveBatch(threads, parentId, batch),
  );

const isLaunch = Schema.is(Schema.Struct({ threadId: ThreadId }));
const mayHaveLanded = (error: unknown) =>
  isPeerTransportFailure(error) &&
  (error.loss.kind === "replyLost" ||
    (error.loss.kind === "gateway" && error.loss.toolRequestSent));

// Select membership before sending. After that point neither a late response nor a retry
// gets to move either thread. Only older peers need a separate, best-effort join.
export const launchLinked = Effect.fn("SpawnGroup.launchLinked")(function* <A, E, R, E2, R2>(
  scope: McpInvocationScope,
  threads: Threads,
  parentId: ThreadId,
  environmentId: EnvironmentId,
  forward: (
    group?: ThreadGroup,
    report?: (joined: boolean | "unknown") => void,
  ) => Effect.Effect<A, E, R>,
  legacyJoin: (threadId: ThreadId, group: ThreadGroup) => Effect.Effect<unknown, E2, R2>,
  requestId?: string,
) {
  if (!scope.threadGroups) return yield* forward();
  const once = requestId
    ? CommandId.make(`spawn-group:request:${environmentId}:${requestId}`)
    : undefined;
  return yield* Effect.acquireUseRelease(
    enterBatch(parentId),
    (batch) =>
      Effect.gen(function* () {
        if (batch.undoing) yield* Deferred.await(batch.undoing);
        const readParent = threads.getThreadShell(parentId).pipe(Effect.orElseSucceed(() => null));
        const parent = yield* readParent;
        if (!parent || !canShareGroup(parent)) return yield* forward();
        const replay = once !== undefined && (yield* threads.hasReceipt(once));
        if (replay && !parent.group) return yield* forward();
        const pending = !replay && once ? batch.pending.get(once) : undefined;
        const group =
          pending ??
          parent.group ??
          (yield* claimGroup(threads, parentId, batch, newGroupFor(parent)));
        if (!group) return yield* forward();
        if (once && !replay) batch.pending.set(once, group);
        // A legacy join should follow a rename or icon edit, never a move.
        const legacyGroup = readParent.pipe(
          Effect.map((shell) => (shell?.group?.id === group.id ? shell.group : group)),
        );
        const missed = once && CommandId.make(`${once}:missed:${group.id}`);
        let membership: boolean | "unknown" | undefined;
        const result = yield* forward(group, (joined) => {
          membership ??= joined;
        }).pipe(
          Effect.onExit((exit) =>
            Effect.gen(function* () {
              if (
                Exit.isFailure(exit) &&
                membership === undefined &&
                !Exit.hasInterrupts(exit) &&
                !mayHaveLanded(Cause.squash(exit.cause))
              ) {
                if (!replay && once) batch.pending.delete(once);
                return;
              }
              if (membership === true || (Exit.isFailure(exit) && membership !== false))
                batch.joined.add(group.id);
              if (once && !replay) {
                yield* remember(threads, parentId, group, once);
                // A lost reply can precede the first legacy join. Resume it only in the
                // original group, never one the parent joined after a manual removal.
                if (missed && Exit.isFailure(exit) && typeof membership !== "boolean")
                  yield* remember(threads, parentId, yield* legacyGroup, missed);
              }
            }),
          ),
        );
        if (membership === undefined && isLaunch(result)) {
          if (replay && (!missed || !(yield* threads.hasAcceptedReceipt(missed)))) return result;
          // Legacy senders recorded this key even on launches with a client request id.
          const key = CommandId.make(`spawn-group:launch:${environmentId}:${result.threadId}`);
          const current = yield* legacyGroup;
          if (yield* remember(threads, parentId, current, key)) {
            yield* legacyJoin(result.threadId, current).pipe(
              Effect.timeoutOption("3 seconds"),
              Effect.onExit((exit) =>
                Effect.sync(() => {
                  if (
                    Exit.isSuccess(exit) ||
                    Exit.hasInterrupts(exit) ||
                    mayHaveLanded(Cause.squash(exit.cause))
                  )
                    batch.joined.add(group.id);
                }),
              ),
              Effect.ignore,
            );
          }
        }
        return result;
      }),
    (batch) => leaveBatch(threads, parentId, batch),
  );
});

// A successful launch consumes its key even if the user removed the parent while it ran.
// The expected group prevents the receipt write from ever changing membership.
const remember = (threads: Threads, threadId: ThreadId, group: ThreadGroup, commandId: CommandId) =>
  threads
    .dispatch({ type: "thread.group.set", commandId, threadId, group, expectedGroup: group })
    .pipe(
      Effect.map((result) => !result.replayed),
      Effect.orElseSucceed(() => false),
    );

const claimGroup = Effect.fnUntraced(function* (
  threads: Threads,
  threadId: ThreadId,
  batch: Batch,
  group: ThreadGroup | undefined,
) {
  if (!group) return;
  const won = yield* threads
    .dispatch({
      type: "thread.group.set",
      commandId: CommandId.make(`spawn-group:launch:${NodeCrypto.randomUUID()}`),
      threadId,
      group,
      expectedGroup: null,
    })
    .pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          batch.made.push(group);
        }),
      ),
      Effect.isSuccess,
      Effect.uninterruptible,
    );
  if (won) return group;
  // A local launch or another linked launch can have claimed the parent first.
  return yield* threads.getThreadShell(threadId).pipe(
    Effect.map((shell) => shell?.group),
    Effect.orElseSucceed(() => undefined),
  );
});
