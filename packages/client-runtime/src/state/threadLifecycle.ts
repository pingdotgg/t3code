import type {
  EnvironmentId,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import type { AtomCommand } from "./runtime.ts";
import {
  type EnvironmentShellState,
  type ShellCommandReceipt,
  shellCommandHistoryInvalidated,
} from "./shell.ts";

export type OptimisticThreadShellUpdate = (
  thread: OrchestrationV2ThreadShell,
) => OrchestrationV2ThreadShell;

const NO_PENDING_UPDATES: ReadonlyArray<OptimisticThreadShellUpdate> = Object.freeze([]);

export function applyOptimisticThreadUpdates(
  thread: OrchestrationV2ThreadShell | null,
  updates: ReadonlyArray<OptimisticThreadShellUpdate>,
): OrchestrationV2ThreadShell | null {
  if (thread === null || updates.length === 0) return thread;
  return updates.reduce((current, apply) => apply(current), thread);
}

interface PendingThreadUpdate {
  readonly threadId: ThreadId;
  apply: OptimisticThreadShellUpdate;
  sequence?: number;
}

export function createOptimisticThreadLifecycle(
  sourceSnapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>,
  commandHistoryAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentShellState["commandHistory"]>,
) {
  const pendingAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<ReadonlyArray<PendingThreadUpdate>>([]).pipe(Atom.keepAlive),
  );
  const snapshotAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const snapshot = get(sourceSnapshotAtom(environmentId));
      const pending = get(pendingAtom(environmentId));
      if (snapshot === null || pending.length === 0) return snapshot;
      const byThread = new Map<ThreadId, PendingThreadUpdate[]>();
      for (const update of pending) {
        if (update.sequence !== undefined && update.sequence <= snapshot.snapshotSequence) continue;
        const updates = byThread.get(update.threadId) ?? [];
        updates.push(update);
        byThread.set(update.threadId, updates);
      }
      if (byThread.size === 0) return snapshot;
      return {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          (byThread.get(thread.id) ?? []).reduce(
            (current, update) => update.apply(current),
            thread,
          ),
        ),
      };
    }),
  );

  // Until the durable snapshot catches up, an older pending update can still replace what shows.
  const pendingThreadIdsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get): ReadonlySet<ThreadId> =>
        new Set(get(pendingAtom(environmentId)).map((update) => update.threadId)),
    ),
  );
  const pendingThreadUpdatesAtom = Atom.family((key: string) => {
    const [environmentId, threadId] = JSON.parse(key) as [EnvironmentId, ThreadId];
    return Atom.make((get): ReadonlyArray<OptimisticThreadShellUpdate> => {
      const pending = get(pendingAtom(environmentId));
      if (pending.length === 0) return NO_PENDING_UPDATES;
      const snapshotSequence =
        get(sourceSnapshotAtom(environmentId))?.snapshotSequence ?? -Infinity;
      const next = pending.flatMap((update) =>
        update.threadId === threadId &&
        (update.sequence === undefined || update.sequence > snapshotSequence)
          ? [update.apply]
          : [],
      );
      if (next.length === 0) return NO_PENDING_UPDATES;
      const previous = Option.getOrUndefined(
        get.self<ReadonlyArray<OptimisticThreadShellUpdate>>(),
      );
      if (
        previous !== undefined &&
        next.length === previous.length &&
        next.every((apply, index) => apply === previous[index])
      ) {
        return previous;
      }
      return next;
    });
  });

  function wrap<Input extends { readonly threadId: ThreadId }, E>(
    command: AtomCommand<
      { readonly environmentId: EnvironmentId; readonly input: Input },
      ShellCommandReceipt,
      E
    >,
    apply: (
      thread: OrchestrationV2ThreadShell,
      input: Input,
      now: DateTime.Utc,
      accepted: boolean,
    ) => OrchestrationV2ThreadShell,
  ): AtomCommand<
    { readonly environmentId: EnvironmentId; readonly input: Input },
    ShellCommandReceipt["value"],
    E
  > {
    return {
      label: command.label,
      run: (registry, target) =>
        Effect.suspend(() => {
          const now = DateTime.nowUnsafe();
          const pending = pendingAtom(target.environmentId);
          const source = sourceSnapshotAtom(target.environmentId);
          const history = commandHistoryAtom(target.environmentId);
          let latestSequence = registry.get(source)?.snapshotSequence ?? -Infinity;
          const makeApply =
            (accepted: boolean): OptimisticThreadShellUpdate =>
            (thread) =>
              apply(thread, target.input, now, accepted);
          const update: PendingThreadUpdate = {
            threadId: target.input.threadId,
            apply: makeApply(false),
          };
          const remove = () =>
            registry.update(pending, (current) => current.filter((item) => item !== update));
          // Stays applied after the reply until a snapshot at or past its sequence replaces it,
          // or the shell rewinds (a restored backup) past the event log the reply refers to.
          const confirm = ({ value: { sequence }, dispatched }: ShellCommandReceipt) => {
            update.sequence = sequence;
            update.apply = makeApply(true);
            registry.update(pending, (current) => [...current]);
            const reconcile = () => {
              const snapshot = registry.get(source);
              const currentHistory = registry.get(history);
              if (
                shellCommandHistoryInvalidated(dispatched, currentHistory) ||
                snapshot === null ||
                snapshot.snapshotSequence >= sequence ||
                (currentHistory === undefined && snapshot.snapshotSequence < latestSequence)
              ) {
                remove();
                unsubscribeSource();
                unsubscribeHistory();
              } else {
                latestSequence = snapshot.snapshotSequence;
              }
            };
            const unsubscribeSource = registry.subscribe(source, reconcile);
            const unsubscribeHistory = registry.subscribe(history, reconcile);
            reconcile();
          };
          registry.update(pending, (current) => [...current, update]);
          return command.run(registry, target).pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => (Exit.isSuccess(exit) ? confirm(exit.value) : remove())),
            ),
            Effect.map(({ value }) => value),
          );
        }),
    };
  }

  return {
    snapshotAtom,
    pendingThreadIdsAtom,
    pendingThreadUpdatesAtom: (environmentId: EnvironmentId, threadId: ThreadId) =>
      pendingThreadUpdatesAtom(JSON.stringify([environmentId, threadId])),
    wrap,
  };
}
