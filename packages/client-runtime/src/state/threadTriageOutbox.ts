import {
  CommandId,
  type EnvironmentId,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadFamily,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { Atom, type AtomRegistry } from "effect/reactivity";

import {
  type PendingThreadTriage,
  type PendingThreadTriages,
  ThreadTriageOutboxStore,
} from "../platform/threadTriageOutboxStore.ts";
import { EnvironmentRpcUnavailableError, isRpcClientError } from "../rpc/client.ts";
import type { EnvironmentShellStatus } from "./shell.ts";
import { type AtomCommand, provideAtomRuntime } from "./runtime.ts";
import { applyOnce } from "./threadShellUpdates.ts";

type Target<I> = { readonly environmentId: EnvironmentId; readonly input: I };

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
function seenState(thread: OrchestrationV2ThreadShell) {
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

/**
 * Settle and snooze for an environment that is not connected: the change is stored on the
 * device, shown at once, and sent when the environment's shell is synchronized again.
 */
export function createThreadTriageOutbox<R, E, SendError, RE>(input: {
  readonly runtime: Atom.AtomRuntime<SecureRandom.SecureRandom | R, E>;
  readonly sourceSnapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>;
  readonly shellStatusAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellStatus>;
  /** Returns the thread itself when the action cannot apply to it. */
  readonly apply: (
    thread: OrchestrationV2ThreadShell,
    action: PendingThreadTriage["action"],
    queuedAt: DateTime.Utc,
  ) => OrchestrationV2ThreadShell;
  /** Sends the action under its command id, which the server answers only once. */
  readonly send: (
    registry: AtomRegistry.AtomRegistry,
    entry: PendingThreadTriage,
  ) => Effect.Effect<unknown, SendError>;
  readonly readFamily: AtomCommand<Target<{ threadId: ThreadId }>, OrchestrationV2ThreadFamily, RE>;
}) {
  const entriesAtom = Atom.make<PendingThreadTriages>([]).pipe(Atom.keepAlive);
  // Storage is shared with other tabs, so memory takes each result in the order storage gave it.
  const order = Semaphore.makeUnsafe(1);
  // Untraced, like `replay`: both run on every shell status of every environment, mostly to read
  // an empty store, and a traced call captures a stack each time.
  const update = Effect.fnUntraced(function* (
    registry: AtomRegistry.AtomRegistry,
    change: (stored: PendingThreadTriages) => PendingThreadTriages,
  ) {
    const store = yield* ThreadTriageOutboxStore;
    return yield* store.update(change).pipe(
      Effect.tap((entries) =>
        Effect.sync(() => {
          const current = registry.get(entriesAtom);
          if (!sameEntries(current, entries)) {
            registry.set(entriesAtom, reuseEntries(current, entries));
          }
        }),
      ),
      order.withPermit,
    );
  });
  const read = (registry: AtomRegistry.AtomRegistry) => update(registry, (stored) => stored);

  const pendingFor = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) =>
    registry
      .get(entriesAtom)
      .find((entry) => entry.environmentId === environmentId && entry.threadId === threadId);
  /** Never fails: a change that stays stored is judged again on the next synchronized shell. */
  const forget = (registry: AtomRegistry.AtomRegistry, commandId: CommandId | undefined) =>
    commandId === undefined
      ? Effect.void
      : update(registry, (stored) =>
          stored.some((entry) => entry.commandId === commandId)
            ? stored.filter((entry) => entry.commandId !== commandId)
            : stored,
        ).pipe(provideAtomRuntime(registry, input.runtime), Effect.ignore);

  // What the current live replay read first; a change stored after that needs a new replay.
  const replayed = new Map<EnvironmentId, ReadonlySet<CommandId>>();
  // The live shell is the server's state: it wins over a change made against an older one.
  const replay = Effect.fnUntraced(function* (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
  ) {
    const entries = yield* read(registry);
    replayed.set(environmentId, new Set(entries.map((entry) => entry.commandId)));
    for (const entry of entries) {
      if (entry.environmentId !== environmentId) continue;
      const find = (rows: OrchestrationV2ThreadFamily | null) =>
        rows?.threads.find((candidate) => candidate.id === entry.threadId);
      const shell = () => registry.get(input.sourceSnapshotAtom(environmentId));
      const target = { environmentId, input: { threadId: entry.threadId } };
      const family =
        find(shell()) === undefined && shell()?.olderSettled !== undefined
          ? yield* Effect.exit(input.readFamily.run(registry, target))
          : undefined;
      if (family?._tag === "Failure") continue;
      // Read again: this or another tab may have cancelled or replaced it while an earlier
      // change was being sent.
      const stored = yield* read(registry);
      if (!stored.some((current) => current.commandId === entry.commandId)) continue;
      // A shell past the host's read may have changed or removed the row: replay with a new read.
      if (family && (shell()?.snapshotSequence ?? 0) > family.value.snapshotSequence)
        return void registry.refresh(syncAtom(environmentId));
      // The shell may have trimmed the row while storage was read; the host may still have it.
      if (!family && find(shell()) === undefined && shell()?.olderSettled !== undefined)
        return void registry.refresh(syncAtom(environmentId));
      const thread = find(family?.value ?? shell());
      if (
        thread !== undefined &&
        seenState(thread) === entry.seen &&
        input.apply(thread, entry.action, DateTime.nowUnsafe()) !== thread
      ) {
        let present = false;
        yield* update(registry, (currentStored) => {
          const stored = currentStored.find((candidate) => candidate.commandId === entry.commandId);
          if (stored === undefined) return currentStored;
          present = true;
          return stored.attempted === true
            ? currentStored
            : currentStored.map((candidate) =>
                candidate.commandId === entry.commandId
                  ? { ...candidate, attempted: true }
                  : candidate,
              );
        });
        if (!present) continue;
        const sent = yield* Effect.exit(input.send(registry, entry));
        if (Exit.isFailure(sent) && isTransient(sent.cause)) continue;
      }
      yield* forget(registry, entry.commandId);
    }
  });
  // Rebuilt on each shell status, which stops a replay when the shell is no longer synchronized
  // and so keeps one replay per environment. Any other status only loads what is stored.
  const syncAtom = Atom.family((environmentId: EnvironmentId) =>
    input.runtime.atom((get) => {
      get.addFinalizer(() => replayed.delete(environmentId));
      return get(input.shellStatusAtom(environmentId)) === "live"
        ? replay(get.registry, environmentId)
        : Effect.asVoid(read(get.registry));
    }),
  );
  // Another tab's change arrives only through storage; the next shell status would be too late.
  const storeChangesAtom = input.runtime.atom((get) =>
    Effect.gen(function* () {
      const store = yield* ThreadTriageOutboxStore;
      yield* Stream.runForEach(store.changes, () =>
        read(get.registry).pipe(
          Effect.map((entries) => {
            for (const { environmentId, commandId } of entries) {
              const seen = replayed.get(environmentId);
              if (seen && !seen.has(commandId)) get.registry.refresh(syncAtom(environmentId));
            }
          }),
          Effect.ignore,
        ),
      );
    }),
  );
  const environmentEntriesAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      get.mount(syncAtom(environmentId));
      get.mount(storeChangesAtom);
      return get(entriesAtom).filter((entry) => entry.environmentId === environmentId);
    }),
  );

  const snapshotAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const snapshot = get(input.sourceSnapshotAtom(environmentId));
      const entries = get(environmentEntriesAtom(environmentId));
      if (snapshot === null || entries.length === 0) return snapshot;
      const byThread = new Map(entries.map((entry) => [entry.threadId, entry]));
      return {
        ...snapshot,
        threads: snapshot.threads.map((thread) => {
          const entry = byThread.get(thread.id);
          if (entry === undefined) return thread;
          return applyOnce(entry, thread, (row) => input.apply(row, entry.action, entry.queuedAt));
        }),
      };
    }),
  );

  const pendingSyncAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get): ReadonlySet<ThreadId> =>
        new Set(get(environmentEntriesAtom(environmentId)).map((entry) => entry.threadId)),
    ),
  );

  const queue = Effect.fn("ThreadTriageOutbox.queue")(function* (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    thread: OrchestrationV2ThreadShell,
    action: PendingThreadTriage["action"],
    queuedAt: DateTime.Utc,
  ) {
    const random = yield* SecureRandom.SecureRandom;
    const commandId = CommandId.make(yield* random.uuidV4());
    const stored = yield* update(registry, (current) => {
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
              attempted: current.some(
                (entry) =>
                  sameThread(entry) &&
                  entry.action.type === action.type &&
                  entry.attempted !== false,
              ),
            },
          ];
    });
    return stored.some((entry) => entry.commandId === commandId);
  });

  /** Queues the action on the device when its environment is not connected. */
  function queueWhenOffline<I extends { readonly threadId: ThreadId }, CE>(
    command: AtomCommand<Target<I>, { readonly sequence: number }, CE>,
    toAction: (input: I) => PendingThreadTriage["action"],
  ): typeof command {
    return {
      label: command.label,
      run: (registry, target) =>
        Effect.suspend(() => {
          const { environmentId } = target;
          const { threadId } = target.input;
          // Read before sending: the change is judged against what the user saw when acting.
          const snapshot = registry.get(input.sourceSnapshotAtom(environmentId));
          const thread = snapshot?.threads.find((candidate) => candidate.id === threadId);
          return command.run(registry, target).pipe(
            // The server now has a newer decision than the queued one.
            Effect.tap(() =>
              forget(registry, pendingFor(registry, environmentId, threadId)?.commandId),
            ),
            Effect.catchIf(isUnavailable, (unavailable) => {
              const action = toAction(target.input);
              const queuedAt = DateTime.nowUnsafe();
              if (
                snapshot == null ||
                thread === undefined ||
                input.apply(thread, action, queuedAt) === thread
              ) {
                return Effect.fail(unavailable);
              }
              return queue(registry, environmentId, thread, action, queuedAt).pipe(
                provideAtomRuntime(registry, input.runtime),
                Effect.exit,
                Effect.flatMap((queued) =>
                  Exit.isSuccess(queued) && queued.value
                    ? Effect.succeed({ sequence: snapshot.snapshotSequence })
                    : Effect.fail(unavailable),
                ),
              );
            }),
          );
        }),
    };
  }

  /**
   * Removes matching queued changes from storage first so replay skips them; offline, a change
   * never attempted on the wire returns `cancelledOnDevice`. Once attempted or while live, the
   * server is asked too (after any send already in its lane).
   */
  function cancelQueued<I extends { readonly threadId: ThreadId }, CE>(
    command: AtomCommand<Target<I>, { readonly sequence: number }, CE>,
    cancels: PendingThreadTriage["action"]["type"],
  ) {
    const cancelled = { sequence: 0, cancelledOnDevice: true } as const;
    return {
      label: command.label,
      run: (registry: AtomRegistry.AtomRegistry, target: Target<I>) =>
        Effect.suspend(() => {
          const { environmentId } = target;
          const { threadId } = target.input;
          const live = registry.get(input.shellStatusAtom(environmentId)) === "live";
          const isTarget = (entry: PendingThreadTriage) =>
            entry.environmentId === environmentId &&
            entry.threadId === threadId &&
            entry.action.type === cancels;
          let cancelledOnDevice = false;
          const remove = update(registry, (stored) => {
            const matching = stored.filter(isTarget);
            if (matching.length === 0) return stored;
            cancelledOnDevice = matching.every((entry) => entry.attempted === false);
            return stored.filter((entry) => !isTarget(entry));
          }).pipe(provideAtomRuntime(registry, input.runtime));
          const sent = command.run(registry, target).pipe(
            Effect.tap(() =>
              forget(registry, pendingFor(registry, environmentId, threadId)?.commandId),
            ),
            // Only a never-sent entry can be treated as cancelled when the send cannot reach the server.
            Effect.catchIf(isUnavailable, (unavailable) =>
              cancelledOnDevice ? Effect.succeed(cancelled) : Effect.fail(unavailable),
            ),
          );
          return remove.pipe(
            Effect.flatMap(() => (cancelledOnDevice && !live ? Effect.succeed(cancelled) : sent)),
          );
        }),
    };
  }

  return { snapshotAtom, pendingSyncAtom, queueWhenOffline, cancelQueued };
}
