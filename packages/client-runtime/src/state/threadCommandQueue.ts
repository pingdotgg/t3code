import type {
  CommandId,
  EnvironmentId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as EnvironmentRegistry from "../connection/registry.ts";
import {
  dismissThreadUserInput,
  respondToThreadApproval,
  respondToThreadUserInput,
  settleThread,
  snoozeThread,
  withCommandDispatch,
} from "../operations/commands.ts";
import type {
  PendingThreadRequestAction,
  PendingThreadRequestResponses,
  ThreadRequestOutboxStorageError,
} from "../platform/threadRequestOutboxStore.ts";
import type {
  PendingThreadTriage,
  PendingThreadTriages,
  ThreadTriageOutboxStorageError,
} from "../platform/threadTriageOutboxStore.ts";
import { request } from "../rpc/client.ts";
import * as EnvironmentShells from "./environmentShells.ts";
import { type ShellCommandDispatch, shellCommandHistoryInvalidated } from "./environmentShells.ts";
import {
  applyQueuedRequestResponses,
  makeThreadRequestOutbox,
  type QueuedRequestResponseResult,
} from "./threadRequestOutbox.ts";
import {
  applyQueuedTriages,
  type CANCELLED_ON_DEVICE,
  makeThreadTriageOutbox,
} from "./threadTriageOutbox.ts";
import * as ThreadShellUpdates from "./threadShellUpdates.ts";

/** What a command does to its thread's row; `accepted` once the server has taken it. */
export type ThreadShellUpdate = (
  thread: OrchestrationV2ThreadShell,
  now: DateTime.Utc,
  accepted: boolean,
) => OrchestrationV2ThreadShell;

export interface PendingThreadUpdate {
  readonly threadId: ThreadId;
  readonly apply: (thread: OrchestrationV2ThreadShell) => OrchestrationV2ThreadShell;
  /** The command's sequence, once the server accepted it. */
  readonly sequence: number | undefined;
}

const EMPTY_PENDING: ReadonlyArray<PendingThreadUpdate> = [];

const isShown = (update: PendingThreadUpdate, snapshot: OrchestrationV2ShellSnapshot) =>
  update.sequence === undefined || update.sequence > snapshot.snapshotSequence;

/** The snapshot with the updates it does not reflect yet; the snapshot itself when there are none. */
export function applyPendingThreadUpdates(
  snapshot: OrchestrationV2ShellSnapshot,
  pending: ReadonlyArray<PendingThreadUpdate>,
): OrchestrationV2ShellSnapshot {
  const byThread = new Map<ThreadId, PendingThreadUpdate[]>();
  for (const update of pending) {
    if (!isShown(update, snapshot)) continue;
    const updates = byThread.get(update.threadId) ?? [];
    updates.push(update);
    byThread.set(update.threadId, updates);
  }
  if (byThread.size === 0) return snapshot;
  return {
    ...snapshot,
    threads: snapshot.threads.map((thread) =>
      (byThread.get(thread.id) ?? []).reduce(
        (current, update) => ThreadShellUpdates.applyOnce(update, current, update.apply),
        thread,
      ),
    ),
  };
}

/** Threads whose shown row an update not yet in the snapshot can still replace. */
export function pendingThreadIds(
  snapshot: OrchestrationV2ShellSnapshot | null,
  pending: ReadonlyArray<PendingThreadUpdate>,
): ReadonlySet<ThreadId> {
  if (snapshot === null) return new Set();
  return new Set(
    pending.filter((update) => isShown(update, snapshot)).map((update) => update.threadId),
  );
}

/**
 * Runs each thread's commands in order and shows what they do before the server answers, for
 * every client of the environment's shell. Settle and snooze made while the environment is
 * unreachable wait on the device and are sent once its shell is live again.
 */
export class ThreadCommandQueue extends Context.Service<
  ThreadCommandQueue,
  {
    /** Runs `effect` after the commands already started for the thread. */
    readonly serial: <A, E, R>(
      thread: ScopedThreadRef,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /**
     * Shows `update` on the thread while `effect` runs. A failure removes it; an accepted command
     * keeps it until the environment's shell reaches the command's sequence, or the shell rewinds
     * (a restored backup) past the event log the reply refers to.
     */
    readonly optimistic: <A extends { readonly sequence: number }, E, R>(
      thread: ScopedThreadRef,
      update: ThreadShellUpdate,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /**
     * Sends a settle or snooze, or keeps it on the device while the environment is unreachable;
     * it then succeeds with the shell's sequence and shows until it is sent.
     */
    readonly queueWhenOffline: <A extends { readonly sequence: number }, E, R>(
      thread: ScopedThreadRef,
      action: PendingThreadTriage["action"],
      send: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A | { readonly sequence: number }, E | ThreadTriageOutboxStorageError, R>;
    /** Undoes a settle or snooze; one still on the device is dropped without asking the server. */
    readonly cancelQueued: <A extends { readonly sequence: number }, E, R>(
      thread: ScopedThreadRef,
      cancels: PendingThreadTriage["action"]["type"],
      send: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A | typeof CANCELLED_ON_DEVICE, E | ThreadTriageOutboxStorageError, R>;
    /** The environment's changes kept on the device, then each change. */
    readonly queued: (environmentId: EnvironmentId) => Stream.Stream<PendingThreadTriages>;
    /**
     * Sends a runtime request response, or queues it on the device while the environment is
     * disconnected or loses transport mid-flight; replays under the same command id on reconnect.
     */
    readonly queueRequestWhenOffline: <A extends { readonly sequence: number }, E, R>(
      thread: ScopedThreadRef,
      requestId: RuntimeRequestId,
      action: PendingThreadRequestAction,
      send: (commandId: CommandId) => Effect.Effect<A, E, R>,
      existingCommandId?: CommandId,
    ) => Effect.Effect<A | QueuedRequestResponseResult, E | ThreadRequestOutboxStorageError, R>;
    /** Cancels a queued runtime request response that has not yet been attempted on the wire. */
    readonly cancelQueuedRequest: (
      thread: ScopedThreadRef,
      requestId: RuntimeRequestId,
    ) => Effect.Effect<boolean, ThreadRequestOutboxStorageError>;
    /** The environment's queued runtime request responses, then each change. */
    readonly queuedRequests: (
      environmentId: EnvironmentId,
    ) => Stream.Stream<PendingThreadRequestResponses>;
    /** The environment's updates its shell may not reflect yet, then each change. */
    readonly pending: (
      environmentId: EnvironmentId,
    ) => Stream.Stream<ReadonlyArray<PendingThreadUpdate>>;
    /** The environment's shell snapshot with its queued and pending updates, then each change. */
    readonly snapshots: (
      environmentId: EnvironmentId,
    ) => Stream.Stream<Option.Option<OrchestrationV2ShellSnapshot>>;
  }
>()("@t3tools/client-runtime/state/threadCommandQueue") {}

const make = Effect.gen(function* () {
  const shells = yield* EnvironmentShells.EnvironmentShells;
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const random = yield* SecureRandom.SecureRandom;
  // Watches that outlive their command: each forgets an accepted update once the shell has it.
  const confirmations = yield* FiberSet.make();
  const lanes = new Map<string, { readonly semaphore: Semaphore.Semaphore; users: number }>();
  const pendingByEnvironment = yield* SubscriptionRef.make<
    ReadonlyMap<EnvironmentId, ReadonlyArray<PendingThreadUpdate>>
  >(new Map());

  const updatePending = (
    environmentId: EnvironmentId,
    change: (pending: ReadonlyArray<PendingThreadUpdate>) => ReadonlyArray<PendingThreadUpdate>,
  ) =>
    SubscriptionRef.update(pendingByEnvironment, (current) => {
      const next = change(current.get(environmentId) ?? EMPTY_PENDING);
      const updated = new Map(current);
      if (next.length === 0) updated.delete(environmentId);
      else updated.set(environmentId, next);
      return updated;
    });

  const serial = <A, E, R>(thread: ScopedThreadRef, effect: Effect.Effect<A, E, R>) => {
    const key = JSON.stringify([thread.environmentId, thread.threadId]);
    return Effect.acquireUseRelease(
      Effect.sync(() => {
        const lane = lanes.get(key) ?? { semaphore: Semaphore.makeUnsafe(1), users: 0 };
        lanes.set(key, lane);
        lane.users++;
        return lane;
      }),
      (lane) => lane.semaphore.withPermit(effect),
      (lane) =>
        Effect.sync(() => {
          if (--lane.users === 0) lanes.delete(key);
        }),
    );
  };

  const optimistic = Effect.fn("ThreadCommandQueue.optimistic")(function* <
    A extends { readonly sequence: number },
    E,
    R,
  >(thread: ScopedThreadRef, update: ThreadShellUpdate, effect: Effect.Effect<A, E, R>) {
    const now = yield* DateTime.now;
    const shown: PendingThreadUpdate = {
      threadId: thread.threadId,
      apply: (row) => update(row, now, false),
      sequence: undefined,
    };
    const remove = (entry: PendingThreadUpdate) =>
      updatePending(thread.environmentId, (pending) => pending.filter((item) => item !== entry));
    yield* updatePending(thread.environmentId, (pending) => [...pending, shown]);
    let shell = EnvironmentShells.EMPTY_SHELL_STATE;
    let latestSequence = -Infinity;
    // Followed from before the send: the reply is judged against the history it was sent under.
    const sendFollowingShell = Effect.gen(function* () {
      const followed = yield* Deferred.make<void>();
      const follower = yield* shells.changes(thread.environmentId).pipe(
        Stream.runForEach((state) =>
          Effect.sync(() => {
            shell = state;
          }).pipe(Effect.andThen(Deferred.succeed(followed, undefined))),
        ),
        Effect.forkChild,
      );
      return yield* Deferred.await(followed).pipe(
        Effect.andThen(
          Effect.sync(() => {
            latestSequence = Option.getOrUndefined(shell.snapshot)?.snapshotSequence ?? -Infinity;
          }),
        ),
        Effect.andThen(
          withCommandDispatch(effect, (session) => ({ session, history: shell.commandHistory })),
        ),
        Effect.ensuring(Fiber.interrupt(follower)),
      );
    });
    const confirm = Effect.fn("ThreadCommandQueue.confirm")(function* (
      sequence: number,
      dispatched: ShellCommandDispatch | undefined,
    ) {
      const accepted: PendingThreadUpdate = {
        threadId: thread.threadId,
        apply: (row) => update(row, now, true),
        sequence,
      };
      yield* updatePending(thread.environmentId, (pending) =>
        pending.map((item) => (item === shown ? accepted : item)),
      );
      // Readers already skip it once the shell reaches the sequence; this only forgets it. A
      // rewound history never reaches it, so the update is dropped there.
      yield* shells.changes(thread.environmentId).pipe(
        Stream.filter((state) => {
          const snapshot = Option.getOrNull(state.snapshot);
          if (
            shellCommandHistoryInvalidated(dispatched, state.commandHistory) ||
            snapshot === null ||
            snapshot.snapshotSequence >= sequence ||
            (state.commandHistory === undefined && snapshot.snapshotSequence < latestSequence)
          ) {
            return true;
          }
          latestSequence = snapshot.snapshotSequence;
          return false;
        }),
        Stream.runHead,
        Effect.andThen(remove(accepted)),
        FiberSet.run(confirmations),
      );
    });
    return yield* sendFollowingShell.pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit)
          ? confirm(exit.value.value.sequence, exit.value.dispatched)
          : remove(shown),
      ),
      Effect.map(({ value }) => value),
    );
  });

  const outbox = yield* makeThreadTriageOutbox({
    shells,
    runInLane: serial,
    send: ({ environmentId, threadId, commandId, action }) => {
      const thread = { environmentId, threadId };
      const [update, operation] =
        action.type === "settle"
          ? [ThreadShellUpdates.settle, settleThread({ threadId, commandId })]
          : [
              ThreadShellUpdates.snooze(action),
              snoozeThread({ threadId, commandId, snoozedUntil: action.snoozedUntil }),
            ];
      return optimistic(
        thread,
        update,
        registry.run(
          environmentId,
          Effect.provideService(operation, SecureRandom.SecureRandom, random),
        ),
      );
    },
    readFamily: ({ environmentId, threadId }) =>
      registry.run(
        environmentId,
        request(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, { threadId }),
      ),
  });

  const requestOutbox = yield* makeThreadRequestOutbox({
    shells,
    runInLane: serial,
    send: (entry) => {
      const operation = (() => {
        switch (entry.action.type) {
          case "user-input.respond":
            return respondToThreadUserInput({
              threadId: entry.threadId,
              requestId: entry.requestId,
              commandId: entry.commandId,
              answers: entry.action.answers,
              ...(entry.action.modelSelection === undefined
                ? {}
                : { modelSelection: entry.action.modelSelection }),
              ...(entry.action.attachmentsByQuestionId === undefined
                ? {}
                : { attachmentsByQuestionId: entry.action.attachmentsByQuestionId }),
            });
          case "user-input.dismiss":
            return dismissThreadUserInput({
              threadId: entry.threadId,
              requestId: entry.requestId,
              commandId: entry.commandId,
            });
          case "approval.respond":
            return respondToThreadApproval({
              threadId: entry.threadId,
              requestId: entry.requestId,
              commandId: entry.commandId,
              decision: entry.action.decision,
              ...(entry.action.feedback === undefined ? {} : { feedback: entry.action.feedback }),
            });
        }
      })();
      return registry.run(
        entry.environmentId,
        Effect.provideService(operation, SecureRandom.SecureRandom, random),
      );
    },
  });

  const pending = (environmentId: EnvironmentId) =>
    SubscriptionRef.changes(pendingByEnvironment).pipe(
      Stream.map((current) => current.get(environmentId) ?? EMPTY_PENDING),
      Stream.changesWith((a, b) => a === b),
    );

  return ThreadCommandQueue.of({
    serial,
    optimistic,
    queueWhenOffline: outbox.queueWhenOffline,
    cancelQueued: outbox.cancelQueued,
    queued: outbox.queued,
    queueRequestWhenOffline: requestOutbox.queueWhenOffline,
    cancelQueuedRequest: requestOutbox.cancelQueued,
    queuedRequests: requestOutbox.queued,
    pending,
    snapshots: (environmentId) =>
      shells.changes(environmentId).pipe(
        Stream.map((state) => Option.getOrNull(state.snapshot)),
        Stream.changesWith((a, b) => a === b),
        Stream.zipLatest(outbox.queued(environmentId)),
        Stream.zipLatest(requestOutbox.queued(environmentId)),
        Stream.zipLatest(pending(environmentId)),
        Stream.map(([[[snapshot, queued], queuedRequests], updates]) =>
          snapshot === null
            ? Option.none()
            : Option.some(
                applyPendingThreadUpdates(
                  applyQueuedRequestResponses(applyQueuedTriages(snapshot, queued), queuedRequests),
                  updates,
                ),
              ),
        ),
      ),
  });
});

export const layer = Layer.effect(ThreadCommandQueue, make);
