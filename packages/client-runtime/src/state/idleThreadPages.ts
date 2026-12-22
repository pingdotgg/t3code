import {
  type EnvironmentId,
  MAX_THREAD_LATEST_PAGES,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import type { Atom, AtomRegistry } from "effect/reactivity";

import { threadKey } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { isThreadRunWorking } from "./threadInbox.ts";
import { effectiveSnoozed } from "./threadSettled.ts";

// A reconnect after a long absence can report many finished threads at once.
const MAX_IDLE_PAGES_PER_UPDATE = 8;

type ListedThread = Pick<EnvironmentThreadShell, "environmentId" | "id" | "settledOverride"> &
  Parameters<typeof isThreadRunWorking>[0] &
  Parameters<typeof effectiveSnoozed>[0];

interface SeenThread {
  readonly environmentId: EnvironmentId;
  readonly working: boolean;
  readonly runId: string | null;
  readonly finished: boolean;
}

/**
 * The listed threads that stopped working since `seen`, newest first, and the next `seen`. An
 * environment's first rows are never returned (at launch that is every row); a finished row that
 * joins later is. `together` holds each environment's threads behind its first.
 */
export function threadsThatWentIdle(
  seen: ReadonlyMap<string, SeenThread>,
  threads: ReadonlyArray<ListedThread>,
  now: string,
): {
  readonly seen: ReadonlyMap<string, SeenThread>;
  readonly idle: ReadonlyArray<ScopedThreadRef>;
  readonly together: ReadonlyMap<
    EnvironmentId,
    { readonly threadIds: ReadonlyArray<ThreadId>; readonly singly: number }
  >;
} {
  const next = new Map(seen);
  const listed = new Set(Array.from(seen.values(), (thread) => thread.environmentId));
  const idle: ListedThread[] = [];
  for (const thread of threads) {
    const key = threadKey({ environmentId: thread.environmentId, threadId: thread.id });
    // A guest request leaves the run going, so its finish must still save the page.
    const working = isThreadRunWorking(thread);
    const runId = thread.latestRun?.runId ?? null;
    const finished = (thread.latestRun?.completedAt ?? null) !== null;
    const previous = seen.get(key);
    next.set(key, { environmentId: thread.environmentId, working, runId, finished });
    if (working) continue;
    // A run can start, or resume from a pause, and finish between two updates.
    const unchanged =
      previous === undefined
        ? !finished || !listed.has(thread.environmentId)
        : !previous.working && previous.runId === runId && previous.finished === finished;
    if (unchanged) continue;
    if (thread.settledOverride === "settled" || effectiveSnoozed(thread, { now })) continue;
    idle.push(thread);
  }
  const finishedAt = (thread: ListedThread) => thread.latestRun?.completedAt ?? "";
  idle.sort((left, right) => finishedAt(right).localeCompare(finishedAt(left)));
  // Pages load one at a time, so every thread behind an environment's first waits its turn, and
  // those past the page limit get no page at all.
  const first = new Set<EnvironmentId>();
  const together = new Map<EnvironmentId, { threadIds: ThreadId[]; singly: number }>();
  for (const [index, thread] of idle.entries()) {
    const paged = index < MAX_IDLE_PAGES_PER_UPDATE;
    if (paged && !first.has(thread.environmentId)) {
      first.add(thread.environmentId);
      continue;
    }
    const rest = together.get(thread.environmentId) ?? { threadIds: [], singly: 0 };
    together.set(thread.environmentId, rest);
    if (rest.threadIds.length === MAX_THREAD_LATEST_PAGES) continue;
    rest.threadIds.push(thread.id);
    if (paged) rest.singly += 1;
  }
  return {
    seen: next,
    idle: idle
      .slice(0, MAX_IDLE_PAGES_PER_UPDATE)
      .map((thread) => ({ environmentId: thread.environmentId, threadId: thread.id })),
    together,
  };
}

/**
 * Saves the latest page of each listed thread as it stops working, whatever screen shows, so it
 * is on the device before the user opens it. An environment's first thread goes to `save` and
 * the ones behind it to `saveTogether`, in that order. Returns the stop.
 */
export function startIdleThreadPageSaver(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  /** The rows a thread list can show: no archived rows and no subagents shown under a parent. */
  readonly threadsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly save: (ref: ScopedThreadRef) => void;
  readonly saveTogether: (
    environmentId: EnvironmentId,
    input: { readonly threadIds: ReadonlyArray<ThreadId>; readonly singly: number },
  ) => void;
}): () => void {
  let seen: ReadonlyMap<string, SeenThread> = new Map();
  const update = (threads: ReadonlyArray<EnvironmentThreadShell>) => {
    // oxlint-disable-next-line effecttsgo/global-date -- Atom subscriptions run outside an Effect runtime
    const result = threadsThatWentIdle(seen, threads, new Date().toISOString());
    seen = result.seen;
    const behind = new Set(
      Array.from(result.together, ([environmentId, rest]) =>
        rest.threadIds.map((threadId) => threadKey({ environmentId, threadId })),
      ).flat(),
    );
    const pending = new Map(result.together);
    for (const ref of result.idle) {
      if (behind.has(threadKey(ref))) continue;
      input.save(ref);
      const rest = pending.get(ref.environmentId);
      if (rest === undefined) continue;
      pending.delete(ref.environmentId);
      input.saveTogether(ref.environmentId, rest);
    }
    for (const [environmentId, rest] of pending) input.saveTogether(environmentId, rest);
  };
  return input.registry.subscribe(input.threadsAtom, update, { immediate: true });
}
