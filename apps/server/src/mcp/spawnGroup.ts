// oxlint-disable effecttsgo/node-builtin-import -- randomUUID only makes ids unique; nothing replays or seeds them
import * as NodeCrypto from "node:crypto";

import { CommandId, type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell, ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import {
  canShareGroup,
  type LaunchBatch,
  launchBatches,
  newGroupFor,
} from "../orchestration-v2/threadGroups.ts";
import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { isPeerTransportFailure } from "../peer/PeerMcpClient.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";

type Threads = ThreadManagement.ThreadManagementService["Service"];

const inBatch = <A, E, R>(
  parentId: ThreadId,
  launch: (batch: LaunchBatch) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const batch = launchBatches.get(parentId) ?? {
        launches: 0,
        groupId: NodeCrypto.randomUUID(),
        used: new Set<string>(),
      };
      launchBatches.set(parentId, batch);
      batch.launches += 1;
      return batch;
    }),
    launch,
    (batch) =>
      Effect.sync(() => {
        batch.launches -= 1;
        if (batch.launches === 0) launchBatches.delete(parentId);
      }),
  );

/** The parent has been in this group, so a launch that starts after the user takes it out needs a new one. */
const retireGroupId = (batch: LaunchBatch, groupId: string) => {
  batch.used.add(groupId);
  if (batch.groupId === groupId) batch.groupId = NodeCrypto.randomUUID();
};

/**
 * Runs a launch on this machine, whose `thread.create` groups the thread. Linked launches in
 * flight beside it share the group that it makes for an ungrouped parent.
 */
export const besideLinkedLaunches = <A, E, R>(
  parentId: ThreadId,
  launch: Effect.Effect<A, E, R>,
  joinedGroup: (result: A) => ThreadGroup | null | undefined,
) =>
  inBatch(parentId, (batch) =>
    launch.pipe(
      Effect.tap((result) =>
        Effect.sync(() => {
          const group = joinedGroup(result);
          if (group) retireGroupId(batch, group.id);
        }),
      ),
    ),
  );

const isLaunch = Schema.is(Schema.Struct({ threadId: ThreadId }));
const mayHaveLanded = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit) || Exit.hasInterrupts(exit)) return true;
  const error = Cause.squash(exit.cause);
  return (
    isPeerTransportFailure(error) &&
    (error.loss.kind === "replyLost" ||
      (error.loss.kind === "gateway" && error.loss.toolRequestSent))
  );
};

/** The launches in flight beside a linked one, and the group id reserved when it entered. */
export type Reservation = { readonly batch: LaunchBatch; readonly groupId: string };

/**
 * Reserves the group id that a linked launch uses for an ungrouped parent. Read the parent inside
 * it: a launch here that groups the parent after that read then used this same id.
 */
export const withReservedGroup = <A, E, R>(
  parentId: ThreadId,
  launch: (reservation: Reservation) => Effect.Effect<A, E, R>,
) => inBatch(parentId, (batch) => launch({ batch, groupId: batch.groupId }));

/**
 * Sends a launch to a linked machine with the parent's group. An ungrouped parent joins its new
 * group only once a worker is, or may be, in it, so a refused launch changes nothing here. An
 * older peer ignores the group and reports no membership, so its worker joins in a second call.
 */
export const launchLinked = Effect.fn("SpawnGroup.launchLinked")(function* <A, E, R, E2, R2>(
  scope: McpInvocationScope,
  threads: Threads,
  parent: Pick<
    OrchestrationV2ThreadShell,
    "id" | "title" | "group" | "lineage" | "delegatedFrom" | "workflowRun"
  >,
  { batch, groupId }: Reservation,
  environmentId: EnvironmentId,
  forward: (
    group?: ThreadGroup,
    report?: (joined: boolean | "unknown") => void,
  ) => Effect.Effect<A, E, R>,
  legacyJoin: (threadId: ThreadId, group: ThreadGroup) => Effect.Effect<unknown, E2, R2>,
) {
  if (!scope.threadGroups || !canShareGroup(parent)) return yield* forward();
  const made = newGroupFor(parent);
  const group = parent.group ?? (made && { ...made, id: groupId });
  if (!group) return yield* forward();
  // `expectedGroup` refuses the write when the user or another launch moved the parent.
  const groupParent = (to: ThreadGroup, from: ThreadGroup | null, commandId: string) =>
    threads
      .dispatch({
        type: "thread.group.set",
        commandId: CommandId.make(commandId),
        threadId: parent.id,
        group: to,
        expectedGroup: from,
      })
      .pipe(Effect.ensuring(Effect.sync(() => retireGroupId(batch, to.id))), Effect.ignore);

  let membership: boolean | "unknown" | undefined;
  const result = yield* forward(group, (joined) => {
    membership ??= joined;
  }).pipe(
    Effect.onExit((exit) =>
      !parent.group &&
      !batch.used.has(group.id) &&
      (membership === undefined ? Exit.isFailure(exit) && mayHaveLanded(exit) : membership)
        ? groupParent(group, null, `spawn-group:launch:${NodeCrypto.randomUUID()}`)
        : Effect.void,
    ),
  );
  if (membership !== undefined || !isLaunch(result)) return result;

  // A retry looks like a first launch, so the key is one per thread.
  const once = `spawn-group:launch:${environmentId}:${result.threadId}`;
  if (yield* threads.hasReceipt(CommandId.make(once))) return result;
  const wasGrouped = parent.group || batch.used.has(group.id);
  const current = yield* threads.getThreadShell(parent.id).pipe(
    Effect.map((shell) => shell?.group ?? null),
    Effect.orElseSucceed(() => parent.group ?? null),
  );
  // The user took the parent out of the group while the launch ran.
  if (!current && wasGrouped) return result;
  const joined = current ?? group;
  yield* legacyJoin(result.threadId, joined).pipe(
    Effect.timeoutOption("3 seconds"),
    Effect.onExit((exit) =>
      mayHaveLanded(exit) ? groupParent(joined, current, once) : Effect.void,
    ),
    Effect.ignore,
  );
  return result;
});
