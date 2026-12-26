import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { threadKey } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { isThreadRunWorking } from "./threadInbox.ts";
import { effectiveSnoozed } from "./threadSettled.ts";

// A phone that wakes can find many finished threads. People rarely open one past the newest 24,
// and 24 pages take about 25 seconds on slow 3G.
const MAX_WAITING_PAGES = 24;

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
 * The listed threads whose page to save, newest first, and the next `seen`: those that stopped
 * working since `seen`, and those still `waiting` that have not started again.
 * An environment's first rows are never returned: at launch that is every row. A finished row that
 * joins them later started and finished since, and one that leaves the list keeps its last state.
 */
export function threadsThatWentIdle(
  seen: ReadonlyMap<string, SeenThread>,
  threads: ReadonlyArray<ListedThread>,
  now: string,
  waiting: ReadonlySet<string> = new Set(),
): {
  readonly seen: ReadonlyMap<string, SeenThread>;
  readonly idle: ReadonlyArray<ScopedThreadRef>;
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
    if (unchanged && !waiting.has(key)) continue;
    if (thread.settledOverride === "settled" || effectiveSnoozed(thread, { now })) continue;
    idle.push(thread);
  }
  const finishedAt = (thread: ListedThread) => thread.latestRun?.completedAt ?? "";
  return {
    seen: next,
    idle: idle
      .sort((left, right) => finishedAt(right).localeCompare(finishedAt(left)))
      .slice(0, MAX_WAITING_PAGES)
      .map((thread) => ({ environmentId: thread.environmentId, threadId: thread.id })),
  };
}

/**
 * Calls `save` for each listed thread as it stops working, whatever screen shows, so its latest
 * page is on the device before the user opens it. Each environment saves one page at a time and
 * takes its newest finished thread next. Returns the stop.
 */
export function startIdleThreadPageSaver(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  /** The rows a thread list can show: no archived rows and no subagents shown under a parent. */
  readonly threadsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  /** Settles once the page is saved or given up. */
  readonly save: (ref: ScopedThreadRef) => Promise<unknown>;
}): () => void {
  let seen: ReadonlyMap<string, SeenThread> = new Map();
  let previous: ReadonlyArray<EnvironmentThreadShell> = [];
  let waiting: ReadonlyArray<ScopedThreadRef> = [];
  const saving = new Set<EnvironmentId>();
  const saveNext = () => {
    for (const ref of waiting) {
      if (saving.has(ref.environmentId)) continue;
      saving.add(ref.environmentId);
      waiting = waiting.filter((other) => other !== ref);
      void input.save(ref).finally(() => {
        saving.delete(ref.environmentId);
        saveNext();
      });
    }
  };
  const update = (listed: ReadonlyArray<EnvironmentThreadShell>) => {
    const queued = new Set(waiting.map(threadKey));
    // Streaming updates one row at a time, and a row that kept its object is already in `seen`.
    // Queued rows always go along: one that is missing has left the list and is not saved.
    const threads = listed.filter(
      (thread, index) =>
        thread !== previous[index] ||
        (queued.size > 0 &&
          queued.has(threadKey({ environmentId: thread.environmentId, threadId: thread.id }))),
    );
    previous = listed;
    if (threads.length === 0 && queued.size === 0) return;
    // oxlint-disable-next-line effecttsgo/global-date -- Atom subscriptions run outside an Effect runtime
    const now = new Date().toISOString();
    const result = threadsThatWentIdle(seen, threads, now, queued);
    seen = result.seen;
    waiting = result.idle;
    saveNext();
  };
  const stop = input.registry.subscribe(input.threadsAtom, update, { immediate: true });
  return () => {
    stop();
    waiting = [];
  };
}
