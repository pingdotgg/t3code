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
import { withCommandDispatch } from "../operations/commands.ts";
import { EnvironmentRpcUnavailableError, isRpcClientError } from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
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

/** `stored` with the entries `current` already holds: storage decodes new objects on every read. */
function reuseEntries(current: PendingThreadTriages, stored: PendingThreadTriages) {
  const held = new Map(current.map((entry) => [entry.commandId, entry]));
  return stored.map((entry) => {
    const same = held.get(entry.commandId);
    return same !== undefined && same.attempted === entry.attempted ? same : entry;
  });
}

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
      if (entry === undefined) return thread;
      return ThreadShellUpdates.applyOnce(entry, thread, (row) =>
        applyQueuedTriage(row, entry.action, entry.queuedAt),
      );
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
  SessionError,
>(input: {
  readonly shells: EnvironmentShells["Service"];
  /** The environment's transport session, empty while it has none. */
  readonly session: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<SubscriptionRef.SubscriptionRef<Option.Option<RpcSession>>, SessionError>;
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
            const sent = yield* Effect.exit(input.send(entry));
            if (Exit.isFailure(sent) && isTransient(sent.cause)) return "skip" as const;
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
  // Whether the shell was synchronized by the session commands are sent on now. A replacement
  // session takes over while the shell is still live with the previous session's rows.
  const isShellCurrent = (environmentId: EnvironmentId) =>
    Stream.unwrap(
      Effect.map(input.session(environmentId), (session) =>
        input.shells.changes(environmentId).pipe(
          Stream.zipLatest(SubscriptionRef.changes(session)),
          Stream.map(([{ commandHistory }, current]) => {
            const synchronized = commandHistory?.synchronizedSession;
            return synchronized === undefined || synchronized === Option.getOrUndefined(current);
          }),
          Stream.changes,
        ),
      ),
    ).pipe(Stream.catch(() => Stream.empty));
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
                Stream.zipLatest(isShellCurrent(environmentId)),
                Stream.switchMap(([, current]) =>
                  current ? logFailure(replay(environmentId)) : Stream.empty,
                ),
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

  // Undos pressed so far. A send can be lost after its undo looked for a stored change.
  const undos = new Map<string, number>();
  const undoKey = (thread: ScopedThreadRef, type: PendingThreadTriage["action"]["type"]) =>
    JSON.stringify([thread.environmentId, thread.threadId, type]);

  /** Whether a command failed because `sentOn`, the session it was sent on, was lost. */
  const isLost = (
    session: SubscriptionRef.SubscriptionRef<Option.Option<RpcSession>>,
    sentOn: RpcSession | undefined,
    cause: Cause.Cause<unknown>,
  ) =>
    sentOn !== undefined && Cause.hasInterruptsOnly(cause)
      ? // The shell stays live while a dropped session reconnects, so only the session tells. A
        // replacement that is already connected takes its place just after the interrupt.
        SubscriptionRef.changes(session).pipe(
          Stream.filter((current) => Option.getOrUndefined(current) !== sentOn),
          Stream.runHead,
          Effect.timeoutOption("1 second"),
          Effect.map((ended) => Option.isSome(Option.flatten(ended))),
        )
      : Effect.succeed(
          cause.reasons.some(
            (reason) =>
              Cause.isFailReason(reason) &&
              isRpcClientError(reason.error) &&
              reason.error.reason._tag !== "RpcClientDefect",
          ),
        );

  const queue = Effect.fn("ThreadTriageOutbox.queue")(function* (
    environmentId: EnvironmentId,
    thread: OrchestrationV2ThreadShell,
    action: PendingThreadTriage["action"],
    queuedAt: DateTime.Utc,
    lostCommandId: CommandId | undefined,
    isUndone: () => boolean,
  ) {
    // The server answers a repeated id without applying it again. A wake leaves nothing in the row
    // to compare, so a new id would snooze a thread that was snoozed and woken in between.
    const commandId = lostCommandId ?? CommandId.make(yield* random.uuidV4());
    const stored = yield* update((current) => {
      const sameThread = (entry: PendingThreadTriage) =>
        entry.environmentId === environmentId && entry.threadId === thread.id;
      if (isUndone()) return current;
      // A change made after this one, such as in another tab, stays.
      const isNewer = (entry: PendingThreadTriage) =>
        sameThread(entry) && DateTime.isGreaterThan(entry.queuedAt, queuedAt);
      if (current.some(isNewer)) return current;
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
                lostCommandId !== undefined ||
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

  /**
   * Sends `send`, or queues the action on the device when its environment is not connected or the
   * connection drops before the reply. The server may have applied it then: replay compares first.
   */
  const queueWhenOffline = Effect.fn("ThreadTriageOutbox.queueWhenOffline")(function* <
    A extends { readonly sequence: number },
    E,
    R,
  >(thread: ScopedThreadRef, action: PendingThreadTriage["action"], send: Effect.Effect<A, E, R>) {
    const key = undoKey(thread, action.type);
    const undosBefore = undos.get(key);
    const queuedAt = yield* DateTime.now;
    // Read before sending: the change is judged against what the user saw when acting.
    const snapshot = Option.getOrNull((yield* shellState(thread.environmentId)).snapshot);
    const row = snapshot?.threads.find((candidate) => candidate.id === thread.threadId);
    const priorCommandId = (yield* pendingFor(thread))?.commandId;
    const session = yield* input.session(thread.environmentId);
    let sent: { readonly on: RpcSession; readonly commandId: CommandId } | undefined;
    return yield* withCommandDispatch(send, (on, commandId) => {
      sent = { on, commandId };
    }).pipe(
      Effect.map(({ value }) => value),
      // The server now has a newer decision than the action queued before this send.
      Effect.tap(() => forget(priorCommandId)),
      Effect.catchCauseIf(
        (cause) => isTransient(cause),
        (cause) =>
          Effect.gen(function* () {
            const lost = yield* isLost(session, sent?.on, cause);
            const unsent = Option.exists(Cause.findErrorOption(cause), isUnavailable);
            if (
              !(lost || unsent) ||
              snapshot === null ||
              row === undefined ||
              applyQueuedTriage(row, action, yield* DateTime.now) === row
            ) {
              return yield* Effect.failCause(cause);
            }
            const queued = yield* Effect.exit(
              queue(
                thread.environmentId,
                row,
                action,
                queuedAt,
                lost ? sent?.commandId : undefined,
                () => undos.get(key) !== undosBefore,
              ),
            );
            if (Exit.isFailure(queued) || queued.value === undefined)
              return yield* Effect.failCause(cause);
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
   * Removes matching queued changes from storage first so replay skips them; offline, a change
   * never attempted on the wire returns `cancelledOnDevice`. Once attempted or while live, the
   * server is asked too (after any send already in the thread's lane).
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
    const key = undoKey(thread, cancels);
    undos.set(key, (undos.get(key) ?? 0) + 1);
    const live = (yield* shellState(thread.environmentId)).status === "live";
    const isTarget = (entry: PendingThreadTriage) =>
      entry.environmentId === thread.environmentId &&
      entry.threadId === thread.threadId &&
      entry.action.type === cancels;
    let removed = false;
    let attempted = false;
    yield* update((stored) => {
      const matching = stored.filter(isTarget);
      if (matching.length === 0) return stored;
      removed = true;
      attempted = matching.some((entry) => entry.attempted !== false);
      return stored.filter((entry) => !isTarget(entry));
    });
    const cancelledOnDevice = removed && !attempted;
    if (cancelledOnDevice && !live) return CANCELLED_ON_DEVICE;
    const priorCommandId = (yield* pendingFor(thread))?.commandId;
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
