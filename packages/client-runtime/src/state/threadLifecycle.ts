import type {
  EnvironmentId,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { Atom } from "effect/reactivity";

import {
  isBranchPullRequestLinkedElsewhere,
  shareBranchPullRequestLinks,
} from "../threadPullRequests.ts";
import { getShellArrayReplacementIndex, replaceShellArrayAt } from "./shellReducer.ts";

import type { AtomCommand } from "./runtime.ts";
import { applyOnce } from "./threadShellUpdates.ts";

interface PendingThreadUpdate {
  readonly threadId: ThreadId;
  readonly apply: (thread: OrchestrationV2ThreadShell) => OrchestrationV2ThreadShell;
  readonly sequence?: number;
}

type Threads = OrchestrationV2ShellSnapshot["threads"];
type Thread = Threads[number];
type Filtered = { readonly source: Threads; readonly threads: Threads };
const releasedThreads = new WeakMap<Threads, Threads>();
const releasedRows = new WeakMap<Thread, Thread>();

function released(thread: Thread) {
  let row = releasedRows.get(thread);
  if (!row) releasedRows.set(thread, (row = { ...thread, branchPullRequest: null }));
  return row;
}

// Every input of the filter, for this row and for the links index the other rows read.
const sameLinkInputs = (left: Thread, right: Thread) =>
  left.id === right.id &&
  left.projectId === right.projectId &&
  left.worktreePath === right.worktreePath &&
  left.branchPullRequest === right.branchPullRequest &&
  left.pullRequests === right.pullRequests &&
  left.linkedPullRequest === right.linkedPullRequest;

/**
 * A streamed patch that replaced one row without touching its links keeps every row's result,
 * so only that slot of the previous result changes, and the replacement stays visible downstream.
 */
function replacedRow(previous: Filtered, source: Threads): Threads | undefined {
  const index = getShellArrayReplacementIndex(previous.source, source);
  if (index === undefined) return undefined;
  const before = previous.source[index];
  const thread = source[index];
  if (before === undefined || thread === undefined || !sameLinkInputs(before, thread)) {
    return undefined;
  }
  shareBranchPullRequestLinks(previous.source, source);
  if (previous.threads === previous.source) return source;
  const suppressed = previous.threads[index] !== before;
  const threads = replaceShellArrayAt(
    previous.threads,
    index,
    suppressed ? released(thread) : thread,
  );
  shareBranchPullRequestLinks(source, threads);
  return threads;
}

/** Drops each branch pull request that another thread on the same shared checkout linked. */
function withoutBranchPullRequestsLinkedElsewhere(source: Threads, previous: Filtered | undefined) {
  let threads = releasedThreads.get(source);
  if (threads === undefined) {
    threads = previous === undefined ? undefined : replacedRow(previous, source);
    if (threads === undefined) {
      threads = source.map((thread) => {
        const branch = thread.branchPullRequest;
        if (!branch || !isBranchPullRequestLinkedElsewhere(source, thread, branch)) return thread;
        return released(thread);
      });
      if (threads.every((thread, index) => thread === source[index])) threads = source;
      else shareBranchPullRequestLinks(source, threads);
    }
    releasedThreads.set(source, threads);
  }
  return threads;
}

function applyPendingThreadUpdates(
  snapshot: OrchestrationV2ShellSnapshot,
  pending: ReadonlyArray<PendingThreadUpdate>,
): OrchestrationV2ShellSnapshot {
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
        (current, update) => applyOnce(update, current, update.apply),
        thread,
      ),
    ),
  };
}

export function createOptimisticThreadLifecycle(
  sourceSnapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>,
) {
  const pendingAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<ReadonlyArray<PendingThreadUpdate>>([]).pipe(Atom.keepAlive),
  );
  const snapshotAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: Filtered | undefined;
    return Atom.make((get) => {
      const snapshot = get(sourceSnapshotAtom(environmentId));
      if (snapshot === null) {
        previous = undefined;
        return snapshot;
      }
      const shown = applyPendingThreadUpdates(snapshot, get(pendingAtom(environmentId)));
      const threads = withoutBranchPullRequestsLinkedElsewhere(shown.threads, previous);
      previous = { source: shown.threads, threads };
      return threads === shown.threads ? shown : { ...shown, threads };
    });
  });

  // Until the durable snapshot catches up, an older pending update can still replace what shows.
  const pendingThreadIdsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get): ReadonlySet<ThreadId> =>
        new Set(get(pendingAtom(environmentId)).map((update) => update.threadId)),
    ),
  );

  function wrap<Input extends { readonly threadId: ThreadId }, E>(
    command: AtomCommand<
      { readonly environmentId: EnvironmentId; readonly input: Input },
      { readonly sequence: number },
      E
    >,
    apply: (
      thread: OrchestrationV2ThreadShell,
      input: Input,
      now: DateTime.Utc,
      accepted: boolean,
    ) => OrchestrationV2ThreadShell,
  ): typeof command {
    return {
      label: command.label,
      run: (registry, target) =>
        Effect.suspend(() => {
          const now = DateTime.nowUnsafe();
          const pending = pendingAtom(target.environmentId);
          const source = sourceSnapshotAtom(target.environmentId);
          const { threadId } = target.input;
          let update: PendingThreadUpdate = {
            threadId,
            apply: (thread) => apply(thread, target.input, now, false),
          };
          const remove = () =>
            registry.update(pending, (current) => current.filter((item) => item !== update));
          // Stays applied after the reply until a snapshot at or past its sequence replaces it.
          const confirm = (sequence: number) => {
            const waiting = update;
            update = {
              threadId,
              sequence,
              apply: (thread) => apply(thread, target.input, now, true),
            };
            registry.update(pending, (current) =>
              current.map((item) => (item === waiting ? update : item)),
            );
            const reconcile = (snapshot: OrchestrationV2ShellSnapshot | null) => {
              if (snapshot === null || snapshot.snapshotSequence >= sequence) {
                remove();
                unsubscribe();
              }
            };
            const unsubscribe = registry.subscribe(source, reconcile);
            reconcile(registry.get(source));
          };
          registry.update(pending, (current) => [...current, update]);
          return command
            .run(registry, target)
            .pipe(
              Effect.onExit((exit) =>
                Effect.sync(() => (Exit.isSuccess(exit) ? confirm(exit.value.sequence) : remove())),
              ),
            );
        }),
    };
  }

  return { snapshotAtom, pendingThreadIdsAtom, wrap };
}
