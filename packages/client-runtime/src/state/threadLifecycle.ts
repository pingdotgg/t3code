import type {
  CommandId,
  EnvironmentId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import type {
  PendingThreadRequestAction,
  PendingThreadRequestResponses,
} from "../platform/threadRequestOutboxStore.ts";
import type {
  PendingThreadTriage,
  PendingThreadTriages,
} from "../platform/threadTriageOutboxStore.ts";
import {
  isBranchPullRequestLinkedElsewhere,
  shareBranchPullRequestLinks,
} from "../threadPullRequests.ts";
import { type AtomCommand, provideAtomRuntime } from "./runtime.ts";
import { getShellArrayReplacementIndex, replaceShellArrayAt } from "./shellReducer.ts";
import {
  applyPendingThreadUpdates,
  type PendingThreadUpdate,
  pendingThreadIds,
  ThreadCommandQueue,
  type ThreadShellUpdate,
} from "./threadCommandQueue.ts";
import { applyQueuedRequestResponses } from "./threadRequestOutbox.ts";
import { applyQueuedTriages, queuedThreadIds } from "./threadTriageOutbox.ts";

type Target<Input> = { readonly environmentId: EnvironmentId; readonly input: Input };

const EMPTY_PENDING: ReadonlyArray<PendingThreadUpdate> = [];
const EMPTY_QUEUED: PendingThreadTriages = [];
const EMPTY_QUEUED_REQUESTS: PendingThreadRequestResponses = [];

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
  const queuedRequestsAtom = Atom.family((environmentId: EnvironmentId) =>
    streamAtom((queue) => queue.queuedRequests(environmentId), EMPTY_QUEUED_REQUESTS),
  );

  const snapshotAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: Filtered | undefined;
    return Atom.make((get) => {
      const snapshot = get(sourceSnapshotAtom(environmentId));
      if (snapshot === null) {
        previous = undefined;
        return snapshot;
      }
      const shown = applyPendingThreadUpdates(
        applyQueuedRequestResponses(
          applyQueuedTriages(snapshot, get(queuedAtom(environmentId))),
          get(queuedRequestsAtom(environmentId)),
        ),
        get(pendingAtom(environmentId)),
      );
      const threads = withoutBranchPullRequestsLinkedElsewhere(shown.threads, previous);
      previous = { source: shown.threads, threads };
      return threads === shown.threads ? shown : { ...shown, threads };
    });
  });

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

  const queueRequestWhenOffline = <
    Input extends {
      readonly threadId: ThreadId;
      readonly requestId: RuntimeRequestId;
      readonly commandId?: CommandId;
    },
    A extends { readonly sequence: number },
    CE,
  >(
    command: AtomCommand<Target<Input>, A, CE>,
    toAction: (input: Input) => PendingThreadRequestAction,
  ): AtomCommand<
    Target<Input>,
    A | { readonly sequence: number; readonly queuedOffline: true },
    CE | E | import("../platform/threadRequestOutboxStore.ts").ThreadRequestOutboxStorageError
  > => ({
    label: command.label,
    run: (registry, target) =>
      ThreadCommandQueue.use((queue) =>
        queue.queueRequestWhenOffline(
          threadOf(target),
          target.input.requestId,
          toAction(target.input),
          (commandId) =>
            command.run(registry, {
              ...target,
              input: { ...target.input, commandId },
            }),
          target.input.commandId,
        ),
      ).pipe(provideAtomRuntime(registry, runtime)),
  });

  const cancelQueuedRequest: AtomCommand<
    Target<{ readonly threadId: ThreadId; readonly requestId: RuntimeRequestId }>,
    boolean,
    E | import("../platform/threadRequestOutboxStore.ts").ThreadRequestOutboxStorageError
  > = {
    label: "environment-data:commands:thread:cancel-queued-request",
    run: (registry, target) =>
      ThreadCommandQueue.use((queue) =>
        queue.cancelQueuedRequest(threadOf(target), target.input.requestId),
      ).pipe(provideAtomRuntime(registry, runtime)),
  };

  return {
    snapshotAtom,
    pendingThreadIdsAtom,
    pendingSyncAtom,
    queuedRequestsAtom,
    wrap,
    queueWhenOffline,
    cancelQueued,
    queueRequestWhenOffline,
    cancelQueuedRequest,
  };
}
