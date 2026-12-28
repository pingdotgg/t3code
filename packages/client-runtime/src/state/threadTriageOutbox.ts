import { CommandId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadFamily,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SecureRandom from "effect/crypto/SecureRandom";

import {
  type PendingThreadTriage,
  type PendingThreadTriages,
  ThreadTriageOutboxStore,
} from "../platform/threadTriageOutboxStore.ts";
import { EnvironmentRpcUnavailableError, isRpcClientError } from "../rpc/client.ts";
import {
  EMPTY_SHELL_STATE,
  type EnvironmentShells,
  type EnvironmentShellState,
} from "./environmentShells.ts";
import * as ThreadShellUpdates from "./threadShellUpdates.ts";

const isUnavailable = Schema.is(EnvironmentRpcUnavailableError);

/** Failures that say nothing about whether the server would accept the change. */
const isTransient = (cause: Cause.Cause<unknown>) =>
  cause.reasons.some(
    (reason) =>
      Cause.isInterruptReason(reason) ||
      (Cause.isFailReason(reason) &&
        (isUnavailable(reason.error) || isRpcClientError(reason.error))),
  );

/**
 * What the user acted on: the thread's work and every triage decision with its time. A rename,
 * tag change or visit is left out, so it does not drop the queued change.
 */
function seenState(thread: OrchestrationV2ThreadShell, withOrder = true) {
  return JSON.stringify([
    thread.latestRunId,
    thread.status,
    thread.itemCount,
    thread.pendingRuntimeRequest?.id ?? null,
    thread.settledOverride,
    ...[
      thread.settledAt,
      thread.unsettledAt,
      thread.snoozedUntil,
      thread.snoozedAt,
      thread.pinnedAt,
    ].map((time) => (time == null ? null : DateTime.toEpochMillis(time))),
    ...(withOrder ? [[thread.pinOrderKey ?? null, thread.activeOrderKey ?? null]] : []),
  ]);
}

const sameEntries = (a: PendingThreadTriages, b: PendingThreadTriages) =>
  a.length === b.length && a.every((entry, index) => entry.commandId === b[index]!.commandId);

/** The queued action as seen before the server took it; the thread itself when it cannot apply. */
const applyQueuedTriage = (
  thread: OrchestrationV2ThreadShell,
  action: PendingThreadTriage["action"],
  queuedAt: DateTime.Utc,
) =>
  (action.type === "settle" ? ThreadShellUpdates.settle : ThreadShellUpdates.snooze(action))(
    thread,
    queuedAt,
    false,
  );

/** The snapshot with the environment's queued changes; the snapshot itself when there are none. */
export function applyQueuedTriages(
  snapshot: OrchestrationV2ShellSnapshot,
  entries: PendingThreadTriages,
): OrchestrationV2ShellSnapshot {
  if (entries.length === 0) return snapshot;
  const byThread = new Map(entries.map((entry) => [entry.threadId, entry]));
  return {
    ...snapshot,
    threads: snapshot.threads.map((thread) => {
      const entry = byThread.get(thread.id);
      return entry === undefined ? thread : applyQueuedTriage(thread, entry.action, entry.queuedAt);
    }),
  };
}

export const CANCELLED_ON_DEVICE = { sequence: 0, cancelledOnDevice: true } as const;

/**
 * Settle and snooze for an environment that is not connected: the change is stored on the
 * device, shown at once, and sent when the environment's shell is synchronized again.
 */
export const makeThreadTriageOutbox = Effect.fn("ThreadTriageOutbox.make")(function* <
  SendError,
  ReadError,
>(input: {
  readonly shells: EnvironmentShells["Service"];
  /** Runs the stored-entry recheck and send inside the thread's command lane so undo cannot race. */
  readonly runInLane: <A, E, R>(
    thread: ScopedThreadRef,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  /** Sends the action under its command id, which the server answers only once. */
  readonly send: (entry: PendingThreadTriage) => Effect.Effect<unknown, SendError>;
  /** The host's rows for the thread's family, for a thread the shell left out as older settled. */
  readonly readFamily: (
    thread: ScopedThreadRef,
  ) => Effect.Effect<OrchestrationV2ThreadFamily, ReadError>;
}) {
  const store = yield* ThreadTriageOutboxStore;
  const random = yield* SecureRandom.SecureRandom;
  const entries = yield* SubscriptionRef.make<PendingThreadTriages>([]);
  // Storage is shared with other tabs, so memory takes each result in the order storage gave it.
  const order = yield* Semaphore.make(1);
  const update = (change: (stored: PendingThreadTriages) => PendingThreadTriages) =>
    store.update(change).pipe(
      Effect.tap((stored) =>
        SubscriptionRef.update(entries, (current) =>
          sameEntries(current, stored) ? current : stored,
        ),
      ),
      order.withPermit,
    );
  const read = update((stored) => stored);
  const shellState = (environmentId: EnvironmentId) =>
    input.shells
      .changes(environmentId)
      .pipe(Stream.runHead, Effect.map(Option.getOrElse(() => EMPTY_SHELL_STATE)));
  const pendingFor = (thread: ScopedThreadRef) =>
    SubscriptionRef.get(entries).pipe(
      Effect.map((current) =>
        current.find(
          (entry) =>
            entry.environmentId === thread.environmentId && entry.threadId === thread.threadId,
        ),
      ),
    );
  /** Never fails: a change that stays stored is judged again on the next synchronized shell. */
  const forget = (commandId: CommandId | undefined) =>
    commandId === undefined
      ? Effect.void
      : update((stored) =>
          stored.some((entry) => entry.commandId === commandId)
            ? stored.filter((entry) => entry.commandId !== commandId)
            : stored,
        ).pipe(Effect.ignore);

  // Counts each thread's settles and snoozes that the server may have taken.
  const sends = new Map<string, number>();
  const sendsKey = (thread: ScopedThreadRef, type: PendingThreadTriage["action"]["type"]) =>
    JSON.stringify([thread.environmentId, thread.threadId, type]);
  /** Sends, then forgets `commandId`, and only then counts: an undo sees the entry or the count. */
  const sendAndCount = <A, E, R>(
    thread: ScopedThreadRef,
    type: PendingThreadTriage["action"]["type"],
    commandId: CommandId | undefined,
    send: Effect.Effect<A, E, R>,
  ) =>
    send.pipe(
      Effect.tap(() => forget(commandId)),
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (Exit.isSuccess(exit) || !isUnavailable(Cause.squash(exit.cause))) {
            const key = sendsKey(thread, type);
            sends.set(key, (sends.get(key) ?? 0) + 1);
          }
        }),
      ),
    );

  // What the current live replay read first; a change stored after that needs a new replay.
  const replayed = new Map<EnvironmentId, ReadonlySet<CommandId>>();
  // The live shell is the server's state: it wins over a change made against an older one.
  // Returns true when the shell moved past a read of the host, so the replay runs again.
  // Untraced: it runs on every shell status of every environment, mostly to read an empty store,
  // and a traced call captures a stack each time.
  const replayOnce = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    const pending = yield* read;
    replayed.set(environmentId, new Set(pending.map((entry) => entry.commandId)));
    for (const entry of pending) {
      if (entry.environmentId !== environmentId) continue;
      const find = (rows: OrchestrationV2ThreadFamily | null | undefined) =>
        rows?.threads.find((candidate) => candidate.id === entry.threadId);
      const shell = () =>
        shellState(environmentId).pipe(Effect.map((state) => Option.getOrNull(state.snapshot)));
      const before = yield* shell();
      const family =
        find(before) === undefined && before?.olderSettled !== undefined
          ? yield* Effect.exit(input.readFamily({ environmentId, threadId: entry.threadId }))
          : undefined;
      if (family?._tag === "Failure") continue;
      const outcome = yield* input.runInLane(
        { environmentId, threadId: entry.threadId },
        Effect.gen(function* () {
          // Read again inside the lane: undo or another tab may have cancelled or replaced it.
          const stored = yield* read;
          if (!stored.some((current) => current.commandId === entry.commandId)) {
            return "skip" as const;
          }
          const current = yield* shell();
          // A shell past the host's read may have changed or removed the row: replay with a new read.
          if (family && (current?.snapshotSequence ?? 0) > family.value.snapshotSequence) {
            return "restart" as const;
          }
          // The shell may have trimmed the row while storage was read; the host may still have it.
          if (!family && find(current) === undefined && current?.olderSettled !== undefined) {
            return "restart" as const;
          }
          const thread = find(family?.value ?? current);
          if (
            thread !== undefined &&
            // A change stored before order keys were compared has none, so it matches without them.
            (seenState(thread) === entry.seen || seenState(thread, false) === entry.seen) &&
            applyQueuedTriage(thread, entry.action, yield* DateTime.now) !== thread
          ) {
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
            if (!present) return "skip" as const;
            const sent = yield* Effect.exit(
              sendAndCount(entry, entry.action.type, entry.commandId, input.send(entry)),
            );
            if (Exit.isSuccess(sent) || isTransient(sent.cause)) return "done" as const;
          }
          yield* forget(entry.commandId);
          return "done" as const;
        }),
      );
      if (outcome === "restart") return true;
    }
    return false;
  });
  const replay = (environmentId: EnvironmentId) =>
    replayOnce(environmentId).pipe(Effect.repeat({ while: (again) => again }), Effect.asVoid);
  const logFailure = <E>(sync: Effect.Effect<void, E>) =>
    Stream.fromEffect(
      sync.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Queued thread changes could not sync", cause),
        ),
      ),
    );
  // Bumped to restart an environment's live replay.
  const replayRestarts = new Map<EnvironmentId, SubscriptionRef.SubscriptionRef<number>>();
  // Restarted on each shell status, which stops a replay when the shell is no longer synchronized
  // and so keeps one replay per environment. Any other status only loads what is stored.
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
                Stream.switchMap(() => logFailure(replay(environmentId))),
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
  // Another tab's change arrives only through storage; the next shell status would be too late.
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

  // An earlier press can still be waiting for the lane when undo runs. Its
  // command ID is only allocated if the send fails offline.
  type PendingWrite = { commandId?: CommandId };
  const pendingWrites = new Set<PendingWrite>();

  const queue = Effect.fn("ThreadTriageOutbox.queue")(function* (
    environmentId: EnvironmentId,
    thread: OrchestrationV2ThreadShell,
    action: PendingThreadTriage["action"],
    queuedAt: DateTime.Utc,
    maybeSent: boolean,
    write: PendingWrite,
  ) {
    const commandId = CommandId.make(yield* random.uuidV4());
    write.commandId = commandId;
    const stored = yield* update((current) => {
      const sameThread = (entry: PendingThreadTriage) =>
        entry.environmentId === environmentId && entry.threadId === thread.id;
      // One change per thread. A snooze cannot replace a settle, which online it keeps.
      return action.type === "snooze" && current.find(sameThread)?.action.type === "settle"
        ? current
        : [
            ...current.filter((entry) => !sameThread(entry)),
            {
              environmentId,
              threadId: thread.id,
              commandId,
              action,
              queuedAt,
              seen: seenState(thread),
              attempted:
                maybeSent ||
                current.some(
                  (entry) =>
                    sameThread(entry) &&
                    entry.action.type === action.type &&
                    entry.attempted !== false,
                ),
            },
          ];
    });
    return stored.some((entry) => entry.commandId === commandId) ? commandId : undefined;
  });

  /** Joins the thread's lane at the press, so a later press stays behind it while `first` runs. */
  const joinLane = <A, E, R, B, E2, R2>(
    thread: ScopedThreadRef,
    first: Effect.Effect<A, E, R>,
    inLane: (value: A) => Effect.Effect<B, E2, R2>,
  ) =>
    Effect.flatMap(Effect.forkChild(first, { startImmediately: true }), (fiber) =>
      input.runInLane(thread, Effect.flatMap(Fiber.join(fiber), inLane)),
    );

  const sendOrQueue = Effect.fn("ThreadTriageOutbox.sendOrQueue")(function* <
    A extends { readonly sequence: number },
    E,
    R,
  >(
    thread: ScopedThreadRef,
    action: PendingThreadTriage["action"],
    send: Effect.Effect<A, E, R>,
    seen: EnvironmentShellState,
    sendsAtPress: number | undefined,
    write: PendingWrite,
  ) {
    const snapshot = Option.getOrNull(seen.snapshot);
    const row = snapshot?.threads.find((candidate) => candidate.id === thread.threadId);
    const priorCommandId = (yield* pendingFor(thread))?.commandId;
    // Once sent, the server has a newer decision than the action queued before.
    return yield* sendAndCount(thread, action.type, priorCommandId, send).pipe(
      Effect.catchIf(
        (error): error is E & EnvironmentRpcUnavailableError => isUnavailable(error),
        (unavailable) =>
          Effect.gen(function* () {
            const queuedAt = yield* DateTime.now;
            if (
              snapshot === null ||
              row === undefined ||
              applyQueuedTriage(row, action, queuedAt) === row
            ) {
              return yield* unavailable;
            }
            // A replay ahead in the lane may have sent the same change since the press.
            const maybeSent = sends.get(sendsKey(thread, action.type)) !== sendsAtPress;
            const queued = yield* Effect.exit(
              queue(thread.environmentId, row, action, queuedAt, maybeSent, write),
            );
            if (Exit.isFailure(queued) || queued.value === undefined) return yield* unavailable;
            // If the shell turned live before this local write landed, wake its replay now.
            const restarts = replayRestarts.get(thread.environmentId);
            if (
              restarts !== undefined &&
              replayed.get(thread.environmentId)?.has(queued.value) !== true
            ) {
              yield* SubscriptionRef.update(restarts, (count) => count + 1);
            }
            return { sequence: snapshot.snapshotSequence };
          }),
      ),
    );
  });

  /** Sends `send`, or queues the action on the device when its environment is not connected. */
  const queueWhenOffline = <A extends { readonly sequence: number }, E, R>(
    thread: ScopedThreadRef,
    action: PendingThreadTriage["action"],
    send: Effect.Effect<A, E, R>,
  ) =>
    Effect.suspend(() => {
      const sendsAtPress = sends.get(sendsKey(thread, action.type));
      const write = {};
      pendingWrites.add(write);
      // The shell is read at the press: the change is judged against what the user saw when acting.
      return joinLane(thread, shellState(thread.environmentId), (seen) =>
        sendOrQueue(thread, action, send, seen, sendsAtPress, write),
      ).pipe(Effect.ensuring(Effect.sync(() => pendingWrites.delete(write))));
    });

  /**
   * Removes matching queued changes at the press, so neither a replay ahead in the lane nor a
   * reload can send them. The lane decides the rest: offline, a change never attempted on the wire
   * returns `cancelledOnDevice`. Once attempted or while live, the server is asked too.
   */
  const cancelQueued = Effect.fn("ThreadTriageOutbox.cancelQueued")(function* <
    A extends { readonly sequence: number },
    E,
    R,
  >(
    thread: ScopedThreadRef,
    cancels: PendingThreadTriage["action"]["type"],
    send: Effect.Effect<A, E, R>,
  ) {
    const earlier = [...pendingWrites];
    let priorCommandId: CommandId | undefined;
    let removed = false;
    let attempted = false;
    const remove = (atPress: boolean) =>
      update((stored) => {
        // After the first read, only an earlier local press can add an eligible ID.
        // Another tab's later write must survive both removal and successful send.
        const eligible = stored.filter(
          (entry) =>
            entry.environmentId === thread.environmentId &&
            entry.threadId === thread.threadId &&
            (atPress || earlier.some((write) => write.commandId === entry.commandId)),
        );
        const matching = eligible.filter((entry) => entry.action.type === cancels);
        if (matching.length === 0) {
          priorCommandId = eligible[0]?.commandId ?? priorCommandId;
          return stored;
        }
        removed = true;
        // An entry stored by an older version has no mark and may have been sent.
        attempted ||= matching.some((entry) => entry.attempted !== false);
        return stored.filter((entry) => !matching.includes(entry));
      });
    const key = sendsKey(thread, cancels);
    const sendsAtPress = sends.get(key);
    const cancelInLane = Effect.gen(function* () {
      yield* remove(false);
      const live = (yield* shellState(thread.environmentId)).status === "live";
      const cancelledOnDevice = removed && !attempted && sends.get(key) === sendsAtPress;
      if (cancelledOnDevice && !live) return CANCELLED_ON_DEVICE;
      return yield* send.pipe(
        Effect.tap(() => forget(priorCommandId)),
        // Only a never-sent entry can be treated as cancelled when the send cannot reach the server.
        Effect.catchIf(
          (error): error is E & EnvironmentRpcUnavailableError => isUnavailable(error),
          (unavailable) =>
            cancelledOnDevice ? Effect.succeed(CANCELLED_ON_DEVICE) : Effect.fail(unavailable),
        ),
      );
    });
    return yield* joinLane(thread, remove(true), () => cancelInLane);
  });

  /** The environment's queued changes, then each change; they are sent while its shell is live. */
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

/** Thread ids with a change queued on the device. */
export const queuedThreadIds = (entries: PendingThreadTriages): ReadonlySet<ThreadId> =>
  new Set(entries.map((entry) => entry.threadId));
