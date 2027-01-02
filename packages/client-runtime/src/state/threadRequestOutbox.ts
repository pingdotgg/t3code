import {
  CommandId,
  type EnvironmentId,
  type RuntimeRequestId,
} from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SecureRandom from "effect/crypto/SecureRandom";

import {
  type PendingThreadRequestResponse,
  ThreadRequestOutboxStore,
} from "../platform/threadRequestOutboxStore.ts";
import { EnvironmentRpcUnavailableError, isLostTransportCause } from "../rpc/client.ts";
import type { EnvironmentShells } from "./environmentShells.ts";
import { makeOutboxEntries, makeOutboxReplay } from "./outboxSync.ts";
import { QUEUED_OFFLINE } from "./threadRequests.ts";

const isUnavailable = Schema.is(EnvironmentRpcUnavailableError);

/** No session took the command, so the server cannot have it. */
const isUnsent = (cause: Cause.Cause<unknown>) =>
  cause.reasons.every(
    (reason) =>
      Cause.isFailReason(reason) &&
      isUnavailable(reason.error) &&
      reason.error.outcomeUnknown !== true,
  );

/** The failure says nothing about whether the server would accept the response. */
const isTransient = (cause: Cause.Cause<unknown>) =>
  isLostTransportCause(cause) ||
  cause.reasons.some(
    (reason) =>
      Cause.isInterruptReason(reason) ||
      (Cause.isFailReason(reason) && isUnavailable(reason.error)),
  );

/**
 * Answers, dismissals and approval decisions for an environment that is not connected: the
 * response is stored on the device and sent under the same command id, which the server answers
 * only once, when the environment's shell is synchronized again.
 */
export const makeThreadRequestOutbox = Effect.fn("ThreadRequestOutbox.make")(function* <
  SendError,
  SessionError,
>(input: {
  readonly shells: EnvironmentShells["Service"];
  /** Runs the stored-entry recheck and send inside the thread's command lane so cancel cannot race. */
  readonly runInLane: <A, E, R>(
    thread: ScopedThreadRef,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  /** The shell can synchronize on a socket that is still opening; this waits for its session. */
  readonly awaitSession: (environmentId: EnvironmentId) => Effect.Effect<void, SessionError>;
  readonly send: (entry: PendingThreadRequestResponse) => Effect.Effect<unknown, SendError>;
}) {
  const store = yield* ThreadRequestOutboxStore;
  const random = yield* SecureRandom.SecureRandom;
  const outbox = yield* makeOutboxEntries(store, (a, b) => a.attempted === b.attempted);
  const sync = yield* makeOutboxReplay({
    shells: input.shells,
    outbox,
    replay: Effect.fnUntraced(function* (environmentId, pending) {
      const entries = yield* pending;
      if (entries.length === 0) return;
      yield* input.awaitSession(environmentId);
      for (const entry of entries) {
        yield* input.runInLane(
          entry,
          Effect.gen(function* () {
            // False when cancel or another tab removed it while this waited for the lane.
            if (!(yield* outbox.setAttempted(entry.commandId, true))) return;
            const sent = yield* Effect.exit(input.send(entry));
            if (Exit.isFailure(sent) && isTransient(sent.cause)) {
              if (!entry.attempted && isUnsent(sent.cause)) {
                yield* outbox.setAttempted(entry.commandId, false);
              }
              return;
            }
            if (Exit.isFailure(sent)) {
              yield* Effect.logWarning("The server rejected a queued response", sent.cause);
            }
            yield* outbox.forget(entry.commandId);
          }),
        );
      }
    }),
  });

  const isFor =
    (thread: ScopedThreadRef, requestId: RuntimeRequestId) =>
    (entry: PendingThreadRequestResponse) =>
      entry.environmentId === thread.environmentId &&
      entry.threadId === thread.threadId &&
      entry.requestId === requestId;

  /**
   * Sends the response, or stores it when its environment is not connected or drops the
   * connection before replying. A null `action` is never stored: it fails like any command.
   */
  const queueWhenOffline = Effect.fn("ThreadRequestOutbox.queueWhenOffline")(function* <A, E, R>(
    thread: ScopedThreadRef,
    requestId: RuntimeRequestId,
    action: PendingThreadRequestResponse["action"] | null,
    send: (commandId: CommandId) => Effect.Effect<A, E, R>,
  ) {
    const isTarget = isFor(thread, requestId);
    // The stored response stands until it is cancelled: the server may already have it.
    if ((yield* SubscriptionRef.get(outbox.entries)).some(isTarget)) return QUEUED_OFFLINE;
    const commandId = CommandId.make(yield* random.uuidV4());
    return yield* send(commandId).pipe(
      Effect.catchCauseIf(
        (cause) => action !== null && isTransient(cause),
        (cause) =>
          Effect.gen(function* () {
            if (action === null) return yield* Effect.failCause(cause);
            const stored = yield* Effect.exit(
              outbox.update((current) =>
                current.some(isTarget)
                  ? current
                  : [
                      ...current,
                      {
                        environmentId: thread.environmentId,
                        threadId: thread.threadId,
                        requestId,
                        commandId,
                        action,
                        attempted: !isUnsent(cause),
                      },
                    ],
              ),
            );
            if (Exit.isFailure(stored)) return yield* Effect.failCause(cause);
            yield* sync.wake(thread.environmentId, commandId);
            return QUEUED_OFFLINE;
          }),
      ),
    );
  });

  /** Removes a stored response the server cannot have; false when there is none. */
  const cancelQueued = Effect.fn("ThreadRequestOutbox.cancelQueued")(function* (
    thread: ScopedThreadRef,
    requestId: RuntimeRequestId,
  ) {
    const isTarget = isFor(thread, requestId);
    let removed = false;
    yield* outbox.update((stored) => {
      removed = stored.some((entry) => isTarget(entry) && !entry.attempted);
      return removed ? stored.filter((entry) => !isTarget(entry)) : stored;
    });
    return removed;
  });

  return { queueWhenOffline, cancelQueued, queued: sync.queued };
});
