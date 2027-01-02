import {
  CommandId,
  type EnvironmentId,
  type RuntimeRequestId,
} from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SecureRandom from "effect/crypto/SecureRandom";

import {
  type PendingThreadRequestResponse,
  type PendingThreadRequestResponses,
  ThreadRequestOutboxStore,
} from "../platform/threadRequestOutboxStore.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import type { EnvironmentShells } from "./environmentShells.ts";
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

const sameEntries = (a: PendingThreadRequestResponses, b: PendingThreadRequestResponses) =>
  a.length === b.length &&
  a.every(
    (entry, index) =>
      entry.commandId === b[index]!.commandId && entry.attempted === b[index]!.attempted,
  );

export interface QueuedThreadRequests {
  readonly responses: PendingThreadRequestResponses;
  /**
   * The server's sequence for each sent answer that carries a model, by request. It is set before
   * the response leaves `responses`, so its reader can wait for the shell to reach it.
   */
  readonly sentSequences: ReadonlyMap<RuntimeRequestId, number>;
}
export const NO_QUEUED_THREAD_REQUESTS: QueuedThreadRequests = {
  responses: [],
  sentSequences: new Map(),
};

const isFor =
  (thread: ScopedThreadRef, requestId: RuntimeRequestId) => (entry: PendingThreadRequestResponse) =>
    entry.environmentId === thread.environmentId &&
    entry.threadId === thread.threadId &&
    entry.requestId === requestId;

/**
 * Answers, dismissals and approval decisions given while their environment has no session: the
 * response is stored on the device and sent once it has one. Each is handed to a session at most
 * once. When its reply is lost the user decides again, since the server may have acted on it.
 */
export const makeThreadRequestOutbox = Effect.fn("ThreadRequestOutbox.make")(function* <
  SendError,
  SessionError,
>(input: {
  readonly shells: EnvironmentShells["Service"];
  /**
   * Checked while storage is written. Removing an environment unregisters it before its data is
   * cleared, so a response is either refused here or cleared after.
   */
  readonly isRegistered: (environmentId: EnvironmentId) => boolean;
  /** Runs the stored-entry recheck and send inside the thread's command lane so cancel cannot race. */
  readonly runInLane: <A, E, R>(
    thread: ScopedThreadRef,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  /** The shell can synchronize on a socket that is still opening; this waits for its session. */
  readonly awaitSession: (environmentId: EnvironmentId) => Effect.Effect<void, SessionError>;
  readonly send: (
    entry: PendingThreadRequestResponse,
  ) => Effect.Effect<{ readonly sequence: number }, SendError>;
}) {
  const store = yield* ThreadRequestOutboxStore;
  const random = yield* SecureRandom.SecureRandom;
  const queued = yield* SubscriptionRef.make(NO_QUEUED_THREAD_REQUESTS);
  const setResponses = (
    change: (current: PendingThreadRequestResponses) => PendingThreadRequestResponses,
  ) =>
    SubscriptionRef.update(queued, (current) => {
      const responses = change(current.responses);
      return responses === current.responses ? current : { ...current, responses };
    });
  // Storage is shared with other tabs, so memory takes each result in the order storage gave it.
  const order = yield* Semaphore.make(1);
  // What this runtime is sending. Another attempted entry is another tab's, or was left by an app
  // that closed while sending: it is neither shown nor sent, and does not block a new response.
  const sending = new Set<CommandId>();
  const isOpen = (entry: PendingThreadRequestResponse) =>
    !entry.attempted || sending.has(entry.commandId);
  const update = (
    change: (stored: PendingThreadRequestResponses) => PendingThreadRequestResponses,
  ) =>
    store.update(change).pipe(
      Effect.tap((stored) => {
        const open = stored.filter(isOpen);
        return setResponses((current) => (sameEntries(current, open) ? current : open));
      }),
      order.withPermit,
    );
  const without = (commandId: CommandId) => (stored: PendingThreadRequestResponses) =>
    stored.filter((entry) => entry.commandId !== commandId);
  const forget = (commandId: CommandId) =>
    Effect.suspend(() => {
      sending.delete(commandId);
      return update(without(commandId));
    }).pipe(Effect.catch(() => setResponses(without(commandId))));
  /** Stores a claimed entry that was not sent; a tab that started meanwhile dropped it as sent. */
  const release = (entry: PendingThreadRequestResponse) =>
    update((stored) => {
      const others = without(entry.commandId)(stored);
      if (!input.isRegistered(entry.environmentId)) return others;
      // Dropped, the request could be answered again, and that answer stands.
      return others.some(isFor(entry, entry.requestId)) ? others : [...others, entry];
    }).pipe(
      Effect.andThen(Effect.sync(() => sending.delete(entry.commandId))),
      // Not stored, it stays this runtime's own and is tried again with the next live shell.
      Effect.ignore,
    );
  const noteSequence = (entry: PendingThreadRequestResponse, sequence: number) =>
    entry.action.type === "user-input.respond" && entry.action.modelSelection !== undefined
      ? SubscriptionRef.update(queued, (current) => ({
          ...current,
          sentSequences: new Map(current.sentSequences).set(entry.requestId, sequence),
        }))
      : Effect.void;
  /** False when it was cancelled or another tab took it. */
  const claim = Effect.fnUntraced(function* (commandId: CommandId) {
    let claimed = false;
    yield* update((stored) => {
      claimed = stored.some((entry) => entry.commandId === commandId && isOpen(entry));
      if (!claimed) return stored;
      sending.add(commandId);
      return stored.map((entry) =>
        entry.commandId === commandId ? { ...entry, attempted: true } : entry,
      );
    });
    if (!claimed) sending.delete(commandId);
    return claimed;
  });

  /** Whether the entry is settled; otherwise it waits for the next live shell. */
  const attempt = Effect.fnUntraced(function* (entry: PendingThreadRequestResponse) {
    yield* input.awaitSession(entry.environmentId);
    return yield* input.runInLane(
      entry,
      Effect.gen(function* () {
        if (!(yield* claim(entry.commandId))) return true;
        const sent = yield* input.send(entry).pipe(
          Effect.tap(({ sequence }) => noteSequence(entry, sequence)),
          Effect.onExit((exit) =>
            Exit.isFailure(exit) && isUnsent(exit.cause) ? release(entry) : forget(entry.commandId),
          ),
          Effect.exit,
        );
        if (Exit.isSuccess(sent)) return true;
        if (isUnsent(sent.cause)) return false;
        yield* Effect.logWarning("A queued response was not confirmed", sent.cause);
        return true;
      }),
    );
  });
  const deliver = (entry: PendingThreadRequestResponse) =>
    input.shells.changes(entry.environmentId).pipe(
      Stream.map((state) => state.status),
      Stream.changesWith((a, b) => a === b),
      Stream.filter((status) => status === "live"),
      Stream.mapEffect(() => attempt(entry).pipe(Effect.orElseSucceed(() => false))),
      Stream.takeUntil((settled) => settled),
      Stream.runDrain,
    );

  // Shells are watched only for what is stored, which is almost always nothing.
  const deliveries = yield* FiberMap.make<CommandId>();
  yield* Stream.runForEach(SubscriptionRef.changes(queued), (current) =>
    Effect.forEach(
      current.responses.filter((entry) => !entry.attempted),
      (entry) => FiberMap.run(deliveries, entry.commandId, deliver(entry), { onlyIfMissing: true }),
      { discard: true },
    ),
  ).pipe(Effect.forkScoped);
  // Left by an app that closed while sending: the server may have them.
  const load = update((stored) =>
    stored.some((entry) => entry.attempted) ? stored.filter((entry) => !entry.attempted) : stored,
  );
  const loading = yield* load.pipe(Effect.ignore, Effect.forkScoped);
  yield* Stream.runForEach(store.changes, () => Effect.ignore(update((stored) => stored))).pipe(
    Effect.forkScoped,
  );

  /**
   * Sends the response, or stores it when its environment has no session to send it on. A null
   * `action` is never stored: it fails like any command.
   */
  const queueWhenOffline = Effect.fn("ThreadRequestOutbox.queueWhenOffline")(function* <A, E, R>(
    thread: ScopedThreadRef,
    requestId: RuntimeRequestId,
    action: PendingThreadRequestResponse["action"] | null,
    send: (commandId: CommandId) => Effect.Effect<A, E, R>,
  ) {
    const isTarget = isFor(thread, requestId);
    // Only right after launch: an older response to this request may still be read from storage.
    yield* Fiber.join(loading);
    // The stored response stands until it is cancelled.
    if (action !== null && (yield* SubscriptionRef.get(queued)).responses.some(isTarget)) {
      return QUEUED_OFFLINE;
    }
    const commandId = CommandId.make(yield* random.uuidV4());
    return yield* send(commandId).pipe(
      Effect.catchCauseIf(
        (cause) => action !== null && isUnsent(cause),
        (cause) =>
          Effect.gen(function* () {
            if (action === null) return yield* Effect.failCause(cause);
            let removed = false;
            const stored = yield* Effect.exit(
              update((current) => {
                removed = !input.isRegistered(thread.environmentId);
                return removed || current.some((entry) => isTarget(entry) && isOpen(entry))
                  ? current
                  : [
                      ...current.filter((entry) => !isTarget(entry)),
                      {
                        environmentId: thread.environmentId,
                        threadId: thread.threadId,
                        requestId,
                        commandId,
                        action,
                        attempted: false,
                      },
                    ];
              }),
            );
            if (removed || Exit.isFailure(stored)) return yield* Effect.failCause(cause);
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
    yield* update((stored) => {
      removed = stored.some((entry) => isTarget(entry) && !entry.attempted);
      return removed ? stored.filter((entry) => !isTarget(entry)) : stored;
    });
    return removed;
  });

  return { queueWhenOffline, cancelQueued, queued: SubscriptionRef.changes(queued) };
});
