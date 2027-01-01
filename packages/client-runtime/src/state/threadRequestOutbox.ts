import {
  CommandId,
  type EnvironmentId,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SecureRandom from "effect/crypto/SecureRandom";

import {
  type PendingThreadRequestAction,
  type PendingThreadRequestResponse,
  type PendingThreadRequestResponses,
  ThreadRequestOutboxStore,
} from "../platform/threadRequestOutboxStore.ts";
import {
  EnvironmentRpcUnavailableError,
  isLostTransportCause,
  isRpcClientError,
} from "../rpc/client.ts";
import { EMPTY_SHELL_STATE, type EnvironmentShells } from "./environmentShells.ts";
import * as ThreadShellUpdates from "./threadShellUpdates.ts";

const isUnavailable = Schema.is(EnvironmentRpcUnavailableError);

const isTransient = (cause: Cause.Cause<unknown>) =>
  isLostTransportCause(cause) ||
  cause.reasons.some(
    (reason) =>
      Cause.isInterruptReason(reason) ||
      (Cause.isFailReason(reason) &&
        (isUnavailable(reason.error) || isRpcClientError(reason.error))),
  );

const sameEntries = (a: PendingThreadRequestResponses, b: PendingThreadRequestResponses) =>
  a.length === b.length &&
  a.every(
    (entry, index) =>
      entry.commandId === b[index]!.commandId && entry.attempted === b[index]!.attempted,
  );

function reuseEntries(
  current: PendingThreadRequestResponses,
  stored: PendingThreadRequestResponses,
) {
  const held = new Map(current.map((entry) => [entry.commandId, entry]));
  return stored.map((entry) => {
    const same = held.get(entry.commandId);
    return same !== undefined && same.attempted === entry.attempted ? same : entry;
  });
}

const sameRequest = (
  entry: PendingThreadRequestResponse,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  requestId: RuntimeRequestId,
) =>
  entry.environmentId === environmentId &&
  entry.threadId === threadId &&
  entry.requestId === requestId;

const clearPendingRequest = (thread: OrchestrationV2ThreadShell): OrchestrationV2ThreadShell =>
  thread.pendingRuntimeRequest === null ? thread : { ...thread, pendingRuntimeRequest: null };

/** Hides a thread row's pending runtime request badge once a response for it is queued offline. */
export function applyQueuedRequestResponses(
  snapshot: OrchestrationV2ShellSnapshot,
  entries: PendingThreadRequestResponses,
): OrchestrationV2ShellSnapshot {
  if (entries.length === 0) return snapshot;
  const byThreadAndRequest = new Map<string, PendingThreadRequestResponse>();
  for (const entry of entries) {
    byThreadAndRequest.set(`${entry.threadId}:${entry.requestId}`, entry);
  }
  let changed = false;
  const threads = snapshot.threads.map((thread) => {
    const requestId = thread.pendingRuntimeRequest?.id;
    if (!requestId) return thread;
    const entry = byThreadAndRequest.get(`${thread.id}:${requestId}`);
    if (entry === undefined) return thread;
    const next = ThreadShellUpdates.applyOnce(entry, thread, clearPendingRequest);
    if (next !== thread) changed = true;
    return next;
  });
  return changed ? { ...snapshot, threads } : snapshot;
}

export interface QueuedRequestResponseResult {
  readonly sequence: number;
  readonly queuedOffline: true;
}

/**
 * Queues responses to pending questions, question dismissals, and approvals when an environment is
 * disconnected or loses transport mid-flight, then replays each under its original `commandId` once
 * the environment's shell is live again.
 */
export const makeThreadRequestOutbox = Effect.fn("ThreadRequestOutbox.make")(function* <
  SendError,
>(input: {
  readonly shells: EnvironmentShells["Service"];
  readonly runInLane: <A, E, R>(
    thread: ScopedThreadRef,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly send: (entry: PendingThreadRequestResponse) => Effect.Effect<unknown, SendError>;
}) {
  const store = yield* ThreadRequestOutboxStore;
  const random = yield* SecureRandom.SecureRandom;
  const entries = yield* SubscriptionRef.make<PendingThreadRequestResponses>([]);
  const order = yield* Semaphore.make(1);
  const update = (
    change: (stored: PendingThreadRequestResponses) => PendingThreadRequestResponses,
  ) =>
    store.update(change).pipe(
      Effect.tap((stored) =>
        SubscriptionRef.update(entries, (current) =>
          sameEntries(current, stored) ? current : reuseEntries(current, stored),
        ),
      ),
      order.withPermit,
    );
  const read = update((stored) => stored);
  const shellState = (environmentId: EnvironmentId) =>
    input.shells
      .changes(environmentId)
      .pipe(Stream.runHead, Effect.map(Option.getOrElse(() => EMPTY_SHELL_STATE)));

  const forget = (commandId: CommandId) =>
    update((stored) =>
      stored.some((entry) => entry.commandId === commandId)
        ? stored.filter((entry) => entry.commandId !== commandId)
        : stored,
    ).pipe(Effect.ignore);

  const forgetRequest = (thread: ScopedThreadRef, requestId: RuntimeRequestId) =>
    update((stored) =>
      stored.some((entry) => sameRequest(entry, thread.environmentId, thread.threadId, requestId))
        ? stored.filter(
            (entry) => !sameRequest(entry, thread.environmentId, thread.threadId, requestId),
          )
        : stored,
    ).pipe(Effect.ignore);

  const replayed = new Map<EnvironmentId, ReadonlySet<CommandId>>();
  const replayOnce = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    const pending = yield* read;
    replayed.set(environmentId, new Set(pending.map((entry) => entry.commandId)));
    for (const entry of pending) {
      if (entry.environmentId !== environmentId) continue;
      yield* input.runInLane(
        { environmentId, threadId: entry.threadId },
        Effect.gen(function* () {
          const stored = yield* read;
          if (!stored.some((current) => current.commandId === entry.commandId)) return;
          let present = false;
          yield* update((currentStored) => {
            const target = currentStored.find(
              (candidate) => candidate.commandId === entry.commandId,
            );
            if (target === undefined) return currentStored;
            present = true;
            return target.attempted === true
              ? currentStored
              : currentStored.map((candidate) =>
                  candidate.commandId === entry.commandId
                    ? { ...candidate, attempted: true }
                    : candidate,
                );
          });
          if (!present) return;
          const sent = yield* Effect.exit(input.send(entry));
          if (Exit.isFailure(sent) && isTransient(sent.cause)) return;
          // Accepted, already resolved on another client, expired, or rejected: retire the entry.
          yield* forget(entry.commandId);
        }),
      );
    }
  });

  const logFailure = <E>(sync: Effect.Effect<void, E>) =>
    Stream.fromEffect(
      sync.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Queued thread request responses could not sync", cause),
        ),
      ),
    );

  const replayRestarts = new Map<EnvironmentId, SubscriptionRef.SubscriptionRef<number>>();
  const syncs = yield* RcMap.make({
    lookup: Effect.fnUntraced(function* (environmentId: EnvironmentId) {
      const restarts = yield* SubscriptionRef.make(0);
      replayRestarts.set(environmentId, restarts);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          replayRestarts.delete(environmentId);
          replayed.delete(environmentId);
        }),
      );
      return yield* input.shells.changes(environmentId).pipe(
        Stream.map((state) => state.status),
        Stream.changesWith((a, b) => a === b),
        Stream.switchMap((status) =>
          status === "live"
            ? SubscriptionRef.changes(restarts).pipe(
                Stream.switchMap(() => logFailure(replayOnce(environmentId))),
              )
            : logFailure(
                Effect.suspend(() => {
                  replayed.delete(environmentId);
                  return Effect.asVoid(read);
                }),
              ),
        ),
        Stream.runDrain,
        Effect.forkScoped,
      );
    }),
  });

  yield* Stream.runForEach(store.changes, () =>
    read.pipe(
      Effect.flatMap((stored) =>
        Effect.forEach(
          new Set(
            stored
              .filter((entry) => replayed.get(entry.environmentId)?.has(entry.commandId) === false)
              .map((entry) => entry.environmentId),
          ),
          (environmentId) => {
            const restarts = replayRestarts.get(environmentId);
            return restarts === undefined
              ? Effect.void
              : SubscriptionRef.update(restarts, (count) => count + 1);
          },
          { discard: true },
        ),
      ),
      Effect.ignore,
    ),
  ).pipe(Effect.forkScoped);

  const queueEntry = Effect.fn("ThreadRequestOutbox.queue")(function* (
    thread: ScopedThreadRef,
    requestId: RuntimeRequestId,
    commandId: CommandId,
    action: PendingThreadRequestAction,
    attempted: boolean,
  ) {
    const queuedAt = yield* DateTime.now;
    const stored = yield* update((current) => [
      ...current.filter(
        (entry) => !sameRequest(entry, thread.environmentId, thread.threadId, requestId),
      ),
      {
        environmentId: thread.environmentId,
        threadId: thread.threadId,
        requestId,
        commandId,
        action,
        queuedAt,
        ...(attempted ? { attempted: true } : {}),
      },
    ]);
    return stored.some((entry) => entry.commandId === commandId) ? commandId : undefined;
  });

  /**
   * Sends the response under a stable `commandId`, or persists it on the device when the
   * environment is disconnected or drops the transport mid-flight.
   */
  const queueWhenOffline = Effect.fn("ThreadRequestOutbox.queueWhenOffline")(function* <
    A extends { readonly sequence: number },
    E,
    R,
  >(
    thread: ScopedThreadRef,
    requestId: RuntimeRequestId,
    action: PendingThreadRequestAction,
    send: (commandId: CommandId) => Effect.Effect<A, E, R>,
    existingCommandId?: CommandId,
  ) {
    const commandId = existingCommandId ?? CommandId.make(yield* random.uuidV4());
    return yield* send(commandId).pipe(
      Effect.tap(() => forgetRequest(thread, requestId)),
      Effect.catchCauseIf(
        (cause) =>
          isLostTransportCause(cause) ||
          cause.reasons.some((reason) => Cause.isFailReason(reason) && isUnavailable(reason.error)),
        (cause) =>
          Effect.gen(function* () {
            const definitelyUnsent = cause.reasons.every(
              (reason) =>
                Cause.isFailReason(reason) &&
                isUnavailable(reason.error) &&
                reason.error.outcomeUnknown !== true,
            );
            const queued = yield* Effect.exit(
              queueEntry(thread, requestId, commandId, action, !definitelyUnsent),
            );
            if (Exit.isFailure(queued) || queued.value === undefined) {
              return yield* Effect.failCause(cause);
            }
            const restarts = replayRestarts.get(thread.environmentId);
            if (
              restarts !== undefined &&
              replayed.get(thread.environmentId)?.has(queued.value) !== true
            ) {
              yield* SubscriptionRef.update(restarts, (count) => count + 1);
            }
            const snapshot = Option.getOrNull((yield* shellState(thread.environmentId)).snapshot);
            return {
              sequence: snapshot?.snapshotSequence ?? 0,
              queuedOffline: true as const,
            };
          }),
      ),
    );
  });

  /** Removes a queued response that has not yet been attempted on the wire. */
  const cancelQueued = Effect.fn("ThreadRequestOutbox.cancelQueued")(function* (
    thread: ScopedThreadRef,
    requestId: RuntimeRequestId,
  ) {
    let removed = false;
    yield* update((stored) => {
      const target = stored.find((entry) =>
        sameRequest(entry, thread.environmentId, thread.threadId, requestId),
      );
      if (target === undefined || target.attempted === true) return stored;
      removed = true;
      return stored.filter((entry) => entry.commandId !== target.commandId);
    });
    return removed;
  });

  const queued = (environmentId: EnvironmentId) =>
    Stream.unwrap(
      Effect.as(
        RcMap.get(syncs, environmentId),
        SubscriptionRef.changes(entries).pipe(
          Stream.map((current) => current.filter((entry) => entry.environmentId === environmentId)),
          Stream.changesWith(sameEntries),
        ),
      ),
    );

  return { queueWhenOffline, cancelQueued, queued };
});
