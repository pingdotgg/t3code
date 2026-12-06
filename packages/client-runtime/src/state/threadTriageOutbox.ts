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
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { Atom, type AtomRegistry } from "effect/reactivity";

import {
  type PendingThreadTriage,
  type PendingThreadTriages,
  ThreadTriageOutboxStore,
  type ThreadTriageOutboxStorageError,
} from "../platform/threadTriageOutboxStore.ts";
import { EnvironmentRpcUnavailableError, isRpcClientError } from "../rpc/client.ts";
import type { EnvironmentShellStatus, ShellCommandReceipt } from "./shell.ts";
import { type AtomCommand, provideAtomRuntime } from "./runtime.ts";

type Target<I> = { readonly environmentId: EnvironmentId; readonly input: I };

const isUnavailable = Schema.is(EnvironmentRpcUnavailableError);
const ZERO_DELAY_RECHECK_BACKOFF_MS = 2_000;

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

function matchesHiddenWorkflow(thread: OrchestrationV2ThreadShell, seen: string): boolean {
  if (
    thread.lineage.workflowStep !== true ||
    thread.pinnedAt != null ||
    thread.pinOrderKey != null
  ) {
    return false;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(seen);
  } catch {
    return false;
  }
  if (!Array.isArray(parsed)) return false;
  const normalized = [...parsed];
  // Hiding a workflow thread clears pinnedAt/pinOrderKey while keeping snooze/settle intact.
  if (normalized.length === 11 && Array.isArray(normalized[10])) {
    normalized[9] = null;
    normalized[10] = [null, normalized[10][1] ?? null];
    return JSON.stringify(normalized) === seenState(thread);
  }
  if (normalized.length === 10) {
    normalized[9] = null;
    return JSON.stringify(normalized) === seenState(thread, false);
  }
  return false;
}

const matchesSeen = (thread: OrchestrationV2ThreadShell, seen: string) =>
  seenState(thread) === seen ||
  // Hiding a workflow thread preserves snooze/settle on the server; only promotion invalidates them.
  matchesHiddenWorkflow(thread, seen) ||
  seenState(thread, false) === seen;

const sameEntries = (a: PendingThreadTriages, b: PendingThreadTriages) =>
  a.length === b.length && a.every((entry, index) => entry.commandId === b[index]!.commandId);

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
  const syncEntries = (registry: AtomRegistry.AtomRegistry, entries: PendingThreadTriages) =>
    Effect.sync(() => {
      if (!sameEntries(registry.get(entriesAtom), entries)) {
        registry.set(entriesAtom, entries);
      }
    });
  // Untraced, like `replay`: both run on every shell status of every environment, mostly to read
  // an empty store, and a traced call captures a stack each time.
  const update = Effect.fnUntraced(function* (
    registry: AtomRegistry.AtomRegistry,
    change: (stored: PendingThreadTriages) => PendingThreadTriages,
  ) {
    const store = yield* ThreadTriageOutboxStore;
    return yield* store.update(change).pipe(
      Effect.tap((entries) => syncEntries(registry, entries)),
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
  const settleDecision = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    threadId: ThreadId,
    commandId: CommandId | undefined,
    holdTokens: ReadonlyArray<string>,
    commandIds: ReadonlyArray<CommandId> = [],
  ) =>
    commandId === undefined && holdTokens.length === 0 && commandIds.length === 0
      ? Effect.void
      : Effect.gen(function* () {
          const store = yield* ThreadTriageOutboxStore;
          return yield* store
            .settleDecision({ environmentId, threadId, commandId, commandIds, holdTokens })
            .pipe(
              Effect.tap((entries) => syncEntries(registry, entries)),
              order.withPermit,
            );
        }).pipe(provideAtomRuntime(registry, input.runtime), Effect.ignore);

  // The live shell is the server's state: it wins over a change made against an older one.
  const replay = Effect.fnUntraced(function* (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
  ) {
    const store = yield* ThreadTriageOutboxStore;
    const find = (rows: OrchestrationV2ThreadFamily | null, threadId: ThreadId) =>
      rows?.threads.find((candidate) => candidate.id === threadId);
    const shell = () => registry.get(input.sourceSnapshotAtom(environmentId));
    const loadThread = Effect.fnUntraced(function* (
      entry: PendingThreadTriage,
      stillPresent: () => Effect.Effect<boolean, ThreadTriageOutboxStorageError>,
    ) {
      const target = { environmentId, input: { threadId: entry.threadId } };
      const family =
        find(shell(), entry.threadId) === undefined && shell()?.olderSettled !== undefined
          ? yield* Effect.exit(input.readFamily.run(registry, target))
          : undefined;
      if (family?._tag === "Failure") return { _tag: "skip" as const };
      // Read again: this or another tab may have cancelled or replaced it while an earlier
      // change was being sent.
      if (!(yield* stillPresent())) return { _tag: "skip" as const };
      // A shell past the host's read may have changed or removed the row: replay with a new read.
      if (family && (shell()?.snapshotSequence ?? 0) > family.value.snapshotSequence)
        return { _tag: "refresh" as const };
      // The shell may have trimmed the row while storage was read; the host may still have it.
      if (
        !family &&
        find(shell(), entry.threadId) === undefined &&
        shell()?.olderSettled !== undefined
      )
        return { _tag: "refresh" as const };
      const thread = find(family?.value ?? shell(), entry.threadId);
      const applicable =
        thread !== undefined &&
        // Entries stored before order keys or workflowStep were tracked still match without them.
        matchesSeen(thread, entry.seen) &&
        input.apply(thread, entry.action, DateTime.nowUnsafe()) !== thread;
      return { _tag: "resolved" as const, applicable };
    });

    const isHeld = (entry: PendingThreadTriage) =>
      store.isCommandHeld({
        environmentId: entry.environmentId,
        threadId: entry.threadId,
        commandId: entry.commandId,
      });

    const replayEntry = Effect.fnUntraced(function* (entry: PendingThreadTriage) {
      if (yield* isHeld(entry)) return "skip" as const;
      const resolved = yield* loadThread(entry, () =>
        Effect.gen(function* () {
          const stored = yield* read(registry);
          if (!stored.some((current) => current.commandId === entry.commandId)) return false;
          return !(yield* isHeld(entry));
        }),
      );
      if (resolved._tag === "skip") return "skip" as const;
      if (resolved._tag === "refresh") {
        registry.refresh(syncAtom(environmentId));
        return "stop" as const;
      }
      if (resolved.applicable) {
        const sent = yield* Effect.exit(input.send(registry, entry));
        if (Exit.isFailure(sent) && isTransient(sent.cause)) return "skip" as const;
      }
      yield* forget(registry, entry.commandId);
      return "handled" as const;
    });

    let zeroDelayRetries = 0;
    while (true) {
      let handledEntry = false;
      for (const entry of yield* read(registry)) {
        if (entry.environmentId !== environmentId) continue;
        const outcome = yield* replayEntry(entry);
        if (outcome === "stop") return;
        if (outcome === "handled") handledEntry = true;
      }

      const abandoned = yield* store.listAbandonedHolds(environmentId);
      let skippedAbandoned = false;
      let handledAbandoned = false;
      for (const hold of abandoned) {
        const resolved = yield* loadThread(hold.entry, () => store.isAbandonedHold(hold.token));
        if (resolved._tag === "skip") {
          skippedAbandoned = true;
          continue;
        }
        if (resolved._tag === "refresh") return void registry.refresh(syncAtom(environmentId));
        if (resolved.applicable) {
          const { restored } = yield* store.restore({ token: hold.token }).pipe(
            Effect.tap(({ entries }) => syncEntries(registry, entries)),
            order.withPermit,
          );
          handledAbandoned = true;
          if (!restored) continue;
          // Revalidate against the live shell after restore completes so a decision that landed
          // during restore cannot be overwritten by the stale held entry.
          if ((yield* replayEntry(hold.entry)) === "stop") return;
        } else {
          const discarded = yield* store.discardHold(hold.token).pipe(
            Effect.tap((entries) => syncEntries(registry, entries)),
            order.withPermit,
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
          if (discarded) handledAbandoned = true;
          else skippedAbandoned = true;
        }
      }

      const recheckDelayMs = yield* store.nextHoldRecheckDelayMs(environmentId);
      if (recheckDelayMs === undefined) return;
      if (recheckDelayMs <= 0) {
        // Avoid spinning when abandoned holds could not be read or discarded.
        if (skippedAbandoned && !handledAbandoned) return;
        if (handledEntry || handledAbandoned) {
          zeroDelayRetries = 0;
          yield* Effect.yieldNow;
        } else if (zeroDelayRetries === 0) {
          zeroDelayRetries += 1;
          yield* Effect.yieldNow;
        } else {
          yield* Effect.sleep(Duration.millis(ZERO_DELAY_RECHECK_BACKOFF_MS));
        }
      } else {
        zeroDelayRetries = 0;
        yield* Effect.sleep(Duration.millis(recheckDelayMs));
      }
      if (registry.get(input.shellStatusAtom(environmentId)) !== "live") return;
    }
  });
  // Rebuilt on each shell status, which stops a replay when the shell is no longer synchronized
  // and so keeps one replay per environment. Any other status only loads what is stored.
  const syncAtom = Atom.family((environmentId: EnvironmentId) =>
    input.runtime.atom((get) =>
      get(input.shellStatusAtom(environmentId)) === "live"
        ? replay(get.registry, environmentId)
        : Effect.asVoid(read(get.registry)),
    ),
  );
  // Kept in a dependency-free atom so `entriesAtom` updates do not unmount and restart `syncAtom`.
  const syncMountAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      get.mount(syncAtom(environmentId));
      return null;
    }),
  );
  const environmentEntriesAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      get(syncMountAtom(environmentId));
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
          return entry === undefined ? thread : input.apply(thread, entry.action, entry.queuedAt);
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
            },
          ];
    });
    return stored.some((entry) => entry.commandId === commandId);
  });

  /** Queues the action on the device when its environment is not connected. */
  function queueWhenOffline<I extends { readonly threadId: ThreadId }, CE>(
    command: AtomCommand<Target<I>, ShellCommandReceipt, CE>,
    toAction: (input: I) => PendingThreadTriage["action"],
  ): typeof command {
    return {
      label: command.label,
      run: Effect.fn("ThreadTriageOutbox.queueWhenOffline")(function* (
        registry: AtomRegistry.AtomRegistry,
        target: Target<I>,
      ) {
        const { environmentId } = target;
        const { threadId } = target.input;
        // Read before sending: the change is judged against what the user saw when acting.
        const snapshot = registry.get(input.sourceSnapshotAtom(environmentId));
        const thread = snapshot?.threads.find((candidate) => candidate.id === threadId);
        const before = yield* Effect.gen(function* () {
          const store = yield* ThreadTriageOutboxStore;
          return yield* store.capturePending({ environmentId, threadId });
        }).pipe(
          provideAtomRuntime(registry, input.runtime),
          Effect.orElseSucceed(() => ({
            commandId: pendingFor(registry, environmentId, threadId)?.commandId,
            holdTokens: [] as ReadonlyArray<string>,
            holdCommandIds: [] as ReadonlyArray<CommandId>,
          })),
        );
        return yield* command.run(registry, target).pipe(
          // The server now has a newer decision than the queued one.
          Effect.tap(() =>
            settleDecision(
              registry,
              environmentId,
              threadId,
              before.commandId,
              before.holdTokens,
              before.holdCommandIds,
            ),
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
                  ? Effect.succeed({
                      value: { sequence: snapshot.snapshotSequence },
                      dispatched: undefined,
                    })
                  : Effect.fail(unavailable),
              ),
            );
          }),
        );
      }),
    };
  }

  /**
   * Undo of a queued change removes it from storage first, so a replay that has not reached it
   * skips it; storage decides, so the change removed is the one stored now, also by another tab.
   * Offline that is the whole undo, reported as `cancelledOnDevice`. While the shell is
   * synchronized the environment is asked too, after any send already in its lane.
   */
  function cancelQueued<I extends { readonly threadId: ThreadId }, CE>(
    command: AtomCommand<Target<I>, { readonly sequence: number }, CE>,
    cancels:
      | PendingThreadTriage["action"]["type"]
      | readonly PendingThreadTriage["action"]["type"][],
    options?: { readonly when?: (input: I) => boolean; readonly alwaysSend?: boolean },
  ) {
    const cancelled = { sequence: 0, cancelledOnDevice: true } as const;
    return {
      label: command.label,
      run: Effect.fn("ThreadTriageOutbox.cancelQueued")(function* (
        registry: AtomRegistry.AtomRegistry,
        target: Target<I>,
      ) {
        if (options?.when && !options.when(target.input))
          return yield* command.run(registry, target);
        const { environmentId } = target;
        const { threadId } = target.input;
        const actionTypes = typeof cancels === "string" ? [cancels] : cancels;
        const live = registry.get(input.shellStatusAtom(environmentId)) === "live";
        let removed: PendingThreadTriage | undefined;
        let holdToken: string | undefined;
        let releaseHoldLock: (() => void) | undefined;
        let supersededHoldTokens: ReadonlyArray<string> = [];
        let supersededCommandIds: ReadonlyArray<CommandId> = [];
        const remove = Effect.gen(function* () {
          if (options?.alwaysSend) {
            const store = yield* ThreadTriageOutboxStore;
            const random = yield* SecureRandom.SecureRandom;
            const token = yield* random.uuidV4();
            const suspendedAt = DateTime.nowUnsafe();
            // Keep lock acquisition + suspend atomic with respect to fiber interruption so a
            // committed storage removal always has `holdToken` ready for `onExit` to restore.
            return yield* Effect.uninterruptible(
              Effect.gen(function* () {
                releaseHoldLock = yield* store.acquireHoldLock(token);
                holdToken = token;
                const suspended = yield* store
                  .suspend({ environmentId, threadId, actionTypes, token, suspendedAt })
                  .pipe(
                    Effect.tap(({ entries }) => syncEntries(registry, entries)),
                    order.withPermit,
                  );
                removed = suspended.removed;
                supersededHoldTokens = suspended.supersededHoldTokens;
                supersededCommandIds = suspended.supersededCommandIds;
                if (suspended.removed === undefined) {
                  holdToken = undefined;
                  releaseHoldLock();
                  releaseHoldLock = undefined;
                }
              }),
            );
          }
          const store = yield* ThreadTriageOutboxStore;
          const cancelledPending = yield* store
            .cancelPending({ environmentId, threadId, actionTypes })
            .pipe(
              Effect.tap(({ entries }) => syncEntries(registry, entries)),
              order.withPermit,
            );
          removed = cancelledPending.removed;
          supersededHoldTokens = cancelledPending.supersededHoldTokens;
          supersededCommandIds = cancelledPending.supersededCommandIds;
        }).pipe(provideAtomRuntime(registry, input.runtime));
        let commandSucceeded = false;
        const sent = command.run(registry, target).pipe(
          Effect.tap(() => {
            commandSucceeded = true;
            return Effect.uninterruptible(
              settleDecision(
                registry,
                environmentId,
                threadId,
                removed?.commandId,
                supersededHoldTokens,
                supersededCommandIds,
              ),
            );
          }),
          // The connection dropped before the shell noticed, so nothing was sent.
          Effect.catchIf(isUnavailable, (unavailable) =>
            removed && !options?.alwaysSend ? Effect.succeed(cancelled) : Effect.fail(unavailable),
          ),
        );
        return yield* remove.pipe(
          Effect.flatMap(() =>
            removed && !live && !options?.alwaysSend ? Effect.succeed(cancelled) : sent,
          ),
          Effect.onExit((exit) => {
            const token = holdToken;
            const release = () => {
              releaseHoldLock?.();
              releaseHoldLock = undefined;
            };
            if (
              Exit.isSuccess(exit) ||
              commandSucceeded ||
              !options?.alwaysSend ||
              token === undefined
            ) {
              return Effect.sync(release);
            }
            return Effect.gen(function* () {
              const store = yield* ThreadTriageOutboxStore;
              const { entries, restored } = yield* store.restore({ token }).pipe(
                Effect.tap(({ entries }) => syncEntries(registry, entries)),
                order.withPermit,
              );
              const stillQueued = entries.some(
                (entry) => entry.environmentId === environmentId && entry.threadId === threadId,
              );
              if (
                (restored ||
                  stillQueued ||
                  (yield* store.nextHoldRecheckDelayMs(environmentId)) !== undefined) &&
                registry.get(input.shellStatusAtom(environmentId)) === "live"
              ) {
                registry.refresh(syncAtom(environmentId));
              }
            }).pipe(
              provideAtomRuntime(registry, input.runtime),
              Effect.ignore,
              Effect.ensuring(Effect.sync(release)),
            );
          }),
        );
      }),
    };
  }

  return { snapshotAtom, pendingSyncAtom, queueWhenOffline, cancelQueued };
}
