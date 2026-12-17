import {
  CommandId,
  type EnvironmentId,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadFamily,
  type OrchestrationV2ThreadShell,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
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
  type PendingThreadTriage,
  type PendingThreadTriages,
  ThreadTriageOutboxStore,
} from "../platform/threadTriageOutboxStore.ts";
import { EnvironmentRpcUnavailableError, isRpcClientError } from "../rpc/client.ts";
import { EMPTY_SHELL_STATE, type EnvironmentShells } from "./environmentShells.ts";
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
export function queuedTriageUpdate(action: PendingThreadTriage["action"]) {
  switch (action.type) {
    case "settle": return ThreadShellUpdates.settle;
    case "snooze": return ThreadShellUpdates.snooze(action);
    case "unsettle": return ThreadShellUpdates.unsettle(action);
    case "unsnooze": return ThreadShellUpdates.unsnooze;
    case "pin": return ThreadShellUpdates.pin(action);
    case "unpin": return ThreadShellUpdates.unpin;
    case "reorderPin": return ThreadShellUpdates.reorderPin(action);
    case "reorderActive": return ThreadShellUpdates.reorderActive(action);
  }
}
const applyQueuedTriage = (thread: OrchestrationV2ThreadShell, action: PendingThreadTriage["action"], queuedAt: DateTime.Utc) => queuedTriageUpdate(action)(thread, queuedAt, false);

/** The snapshot with the environment's queued changes; the snapshot itself when there are none. */
export function applyQueuedTriages(
  snapshot: OrchestrationV2ShellSnapshot,
  entries: PendingThreadTriages,
): OrchestrationV2ShellSnapshot {
  if (entries.length === 0) return snapshot;
  const byThread = new Map<ThreadId, PendingThreadTriage[]>();
  for (const entry of entries) {
    const queued = byThread.get(entry.threadId) ?? [];
    queued.push(entry);
    byThread.set(entry.threadId, queued);
  }
  return {
    ...snapshot,
    threads: snapshot.threads.map((thread) => {
      const entry = byThread.get(thread.id);
      return entry === undefined ? thread : entry.reduce((row, change) => applyQueuedTriage(row, change.action, change.queuedAt), thread);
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
  readonly send: (entry: PendingThreadTriage) => Effect.Effect<{ readonly sequence: number }, SendError>;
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

  // What the current live replay read first; a change stored after that needs a new replay.
  const replayed = new Map<EnvironmentId, ReadonlySet<CommandId>>();
  // The live shell is the server's state: it wins over a change made against an older one.
  // Returns true when the shell moved past a read of the host, so the replay runs again.
  // Untraced: it runs on every shell status of every environment, mostly to read an empty store,
  // and a traced call captures a stack each time.
  const replayOnce = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    const pending = yield* read;
    replayed.set(environmentId, new Set(pending.map((entry) => entry.commandId)));
    const advancedThreads = new Set<ThreadId>();
    for (let entry of pending) {
      if (entry.environmentId !== environmentId) continue;
      const find = (rows: OrchestrationV2ThreadFamily | null | undefined) =>
        rows?.threads.find((candidate) => candidate.id === entry.threadId);
      const shell = () =>
        shellState(environmentId).pipe(Effect.map((state) => Option.getOrNull(state.snapshot)));
      const before = yield* shell();
      const family =
        advancedThreads.has(entry.threadId) || (find(before) === undefined && before?.olderSettled !== undefined)
          ? yield* Effect.exit(input.readFamily({ environmentId, threadId: entry.threadId }))
          : undefined;
      if (family?._tag === "Failure") continue;
      const outcome = yield* input.runInLane(
        { environmentId, threadId: entry.threadId },
        Effect.gen(function* () {
          // Read again inside the lane: undo or another tab may have cancelled or replaced it.
          const stored = yield* read;
          const saved = stored.find((current) => current.commandId === entry.commandId);
          if (saved === undefined) return "skip" as const;
          entry = saved;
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
            const sent = yield* Effect.exit(input.send(entry));
            if (Exit.isFailure(sent) && isTransient(sent.cause)) return "skip" as const;
            if (Exit.isSuccess(sent) && stored.some((other) => other.threadId === entry.threadId && other.environmentId === environmentId && other.commandId !== entry.commandId)) {
              const confirmed = yield* Effect.exit(input.readFamily({ environmentId, threadId: entry.threadId }));
              // Only this command's exact revision can advance the remaining actions' baseline.
              if (Exit.isSuccess(confirmed) && confirmed.value.snapshotSequence === sent.value.sequence) {
                const accepted = find(confirmed.value);
                if (accepted !== undefined) advancedThreads.add(entry.threadId);
                if (accepted !== undefined) yield* update((current) => current.map((other) => other.environmentId === environmentId && other.threadId === entry.threadId && other.seen === entry.seen && other.commandId !== entry.commandId ? { ...other, seen: seenState(accepted) } : other));
              }
            }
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

  const queue = Effect.fn("ThreadTriageOutbox.queue")(function* (
    environmentId: EnvironmentId,
    thread: OrchestrationV2ThreadShell,
    action: PendingThreadTriage["action"],
    queuedAt: DateTime.Utc,
  ) {
    const commandId = CommandId.make(yield* random.uuidV4());
    const stored = yield* update((current) => {
      const sameThread = (entry: PendingThreadTriage) =>
        entry.environmentId === environmentId && entry.threadId === thread.id;
      return action.type === "snooze" && current.some((entry) => sameThread(entry) && entry.action.type === "settle")
        ? current
        : [
            ...current.filter((entry) => !sameThread(entry) || entry.action.type !== action.type),
            {
              environmentId,
              threadId: thread.id,
              commandId,
              action,
              queuedAt,
              seen: seenState(thread),
            },
          ];
    });
    return stored.some((entry) => entry.commandId === commandId) ? commandId : undefined;
  });

  /** Sends `send`, or queues the action on the device when its environment is not connected. */
  const queueWhenOffline = Effect.fn("ThreadTriageOutbox.queueWhenOffline")(function* <
    A extends { readonly sequence: number },
    E,
    R,
  >(thread: ScopedThreadRef, action: PendingThreadTriage["action"], send: Effect.Effect<A, E, R>) {
    // Read before sending: the change is judged against what the user saw when acting.
    const snapshot = Option.getOrNull((yield* shellState(thread.environmentId)).snapshot);
    const row = snapshot?.threads.find((candidate) => candidate.id === thread.threadId);
    const priorCommandId = (yield* pendingFor(thread))?.commandId;
    return yield* send.pipe(
      // The server now has a newer decision than the action queued before this send.
      Effect.tap(() => forget(priorCommandId)),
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
            const queued = yield* Effect.exit(queue(thread.environmentId, row, action, queuedAt));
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

  /**
   * Undo of a queued change removes it from storage first, so a replay that has not reached it
   * skips it; storage decides, so the change removed is the one stored now, also by another tab.
   * Offline that is the whole undo, reported as `cancelledOnDevice`. While the shell is
   * synchronized the environment is asked too, after any send already in its lane.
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
    const live = (yield* shellState(thread.environmentId)).status === "live";
    let removed = false;
    yield* update((stored) => {
      const kept = stored.filter(
        (entry) =>
          entry.environmentId !== thread.environmentId ||
          entry.threadId !== thread.threadId ||
          entry.action.type !== cancels,
      );
      removed = kept.length !== stored.length;
      return removed ? kept : stored;
    });
    if (removed && !live) return CANCELLED_ON_DEVICE;
    const priorCommandId = (yield* pendingFor(thread))?.commandId;
    return yield* send.pipe(
      Effect.tap(() => forget(priorCommandId)),
      // The connection dropped before the shell noticed, so nothing was sent.
      Effect.catchIf(
        (error): error is E & EnvironmentRpcUnavailableError => isUnavailable(error),
        (unavailable) => (removed ? Effect.succeed(CANCELLED_ON_DEVICE) : Effect.fail(unavailable)),
      ),
    );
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
