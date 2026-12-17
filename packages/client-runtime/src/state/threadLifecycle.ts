import type { EnvironmentId, OrchestrationV2ShellSnapshot, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom } from "effect/reactivity";

import type {
  PendingThreadTriage,
  PendingThreadTriages,
} from "../platform/threadTriageOutboxStore.ts";
import { isBranchPullRequestLinkedElsewhere } from "../threadPullRequests.ts";
import { type AtomCommand, provideAtomRuntime } from "./runtime.ts";
import {
  applyPendingThreadUpdates,
  type PendingThreadUpdate,
  pendingThreadIds,
  ThreadCommandQueue,
  type ThreadShellUpdate,
} from "./threadCommandQueue.ts";
import { applyQueuedTriages, queuedThreadIds } from "./threadTriageOutbox.ts";

type Target<Input> = { readonly environmentId: EnvironmentId; readonly input: Input };

const EMPTY_PENDING: ReadonlyArray<PendingThreadUpdate> = [];
const EMPTY_QUEUED: PendingThreadTriages = [];

type Threads = OrchestrationV2ShellSnapshot["threads"];
const releasedThreads = new WeakMap<Threads, Threads>();
const releasedRows = new WeakMap<Threads[number], Threads[number]>();

/** Drops each branch pull request that another thread on the same shared checkout linked. */
function withoutBranchPullRequestsLinkedElsewhere(snapshot: OrchestrationV2ShellSnapshot) {
  const source = snapshot.threads;
  let threads = releasedThreads.get(source);
  if (threads === undefined) {
    threads = source.map((thread) => {
      const branch = thread.branchPullRequest;
      if (!branch || !isBranchPullRequestLinkedElsewhere(source, thread, branch)) return thread;
      let row = releasedRows.get(thread);
      if (!row) releasedRows.set(thread, (row = { ...thread, branchPullRequest: null }));
      return row;
    });
    if (threads.every((thread, index) => thread === source[index])) threads = source;
    releasedThreads.set(source, threads);
  }
  return threads === source ? snapshot : { ...snapshot, threads };
}

/**
 * Atoms over `ThreadCommandQueue`: its queued and pending updates shown on top of
 * `sourceSnapshotAtom`, and commands that go through it.
 */
export function createOptimisticThreadLifecycle<R, E>(
  runtime: Atom.AtomRuntime<ThreadCommandQueue | R, E>,
  sourceSnapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>,
) {
  const streamAtom = <A>(
    stream: (queue: ThreadCommandQueue["Service"]) => Stream.Stream<A>,
    empty: A,
  ) =>
    Atom.map(
      runtime.atom(Stream.unwrap(Effect.map(ThreadCommandQueue, stream)), { initialValue: empty }),
      (result) => AsyncResult.getOrElse(result, () => empty),
    );
  const pendingAtom = Atom.family((environmentId: EnvironmentId) =>
    streamAtom((queue) => queue.pending(environmentId), EMPTY_PENDING),
  );
  // Reading it keeps the device's queued changes syncing while the environment is live.
  const queuedAtom = Atom.family((environmentId: EnvironmentId) =>
    streamAtom((queue) => queue.queued(environmentId), EMPTY_QUEUED),
  );

  const snapshotAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const snapshot = get(sourceSnapshotAtom(environmentId));
      if (snapshot === null) return snapshot;
      return withoutBranchPullRequestsLinkedElsewhere(
        applyPendingThreadUpdates(
          applyQueuedTriages(snapshot, get(queuedAtom(environmentId))),
          get(pendingAtom(environmentId)),
        ),
      );
    }),
  );

  // Until the durable snapshot catches up, an older pending update can still replace what shows.
  const pendingThreadIdsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ReadonlySet<ThreadId> =>
      pendingThreadIds(get(sourceSnapshotAtom(environmentId)), get(pendingAtom(environmentId))),
    ),
  );

  /** Threads with a change kept on the device until the environment is reachable. */
  const pendingSyncAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => queuedThreadIds(get(queuedAtom(environmentId)))),
  );

  const through = <Input extends { readonly threadId: ThreadId }, A, CE, B, BE>(
    command: AtomCommand<Target<Input>, A, CE>,
    run: (
      queue: ThreadCommandQueue["Service"],
      target: Target<Input>,
      sent: Effect.Effect<A, CE>,
    ) => Effect.Effect<B, BE>,
  ): AtomCommand<Target<Input>, B, BE | E> => ({
    label: command.label,
    run: (registry, target) =>
      ThreadCommandQueue.use((queue) => run(queue, target, command.run(registry, target))).pipe(
        provideAtomRuntime(registry, runtime),
      ),
  });
  const threadOf = (target: Target<{ readonly threadId: ThreadId }>) => ({
    environmentId: target.environmentId,
    threadId: target.input.threadId,
  });

  const wrap = <
    Input extends { readonly threadId: ThreadId },
    A extends { readonly sequence: number },
    CE,
  >(
    command: AtomCommand<Target<Input>, A, CE>,
    update: (input: Input) => ThreadShellUpdate,
  ) =>
    through(command, (queue, target, sent) =>
      queue.optimistic(threadOf(target), update(target.input), sent),
    );

  const queueWhenOffline = <
    Input extends { readonly threadId: ThreadId },
    A extends { readonly sequence: number },
    CE,
  >(
    command: AtomCommand<Target<Input>, A, CE>,
    toAction: (input: Input) => PendingThreadTriage["action"],
  ) =>
    through(command, (queue, target, sent) =>
      queue.queueWhenOffline(threadOf(target), toAction(target.input), sent),
    );

  const cancelQueued = <
    Input extends { readonly threadId: ThreadId },
    A extends { readonly sequence: number },
    CE,
  >(
    command: AtomCommand<Target<Input>, A, CE>,
    cancels: PendingThreadTriage["action"]["type"],
  ) =>
    through(command, (queue, target, sent) => queue.cancelQueued(threadOf(target), cancels, sent));

  return {
    snapshotAtom,
    pendingThreadIdsAtom,
    pendingSyncAtom,
    wrap,
    queueWhenOffline,
    cancelQueued,
  };
}
