import {
  type EnvironmentId,
  MAX_THREAD_FIRST_LOOKS,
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
 * The listed threads that stopped working since `seen`, newest first, and the next `seen`.
 * `firstLooks` are the ones whose page is not the first their environment loads.
 * An environment's first rows are never returned: at launch that is every row. A finished row that
 * joins them later started and finished since, and one that leaves the list keeps its last state.
 */
export function threadsThatWentIdle(
  seen: ReadonlyMap<string, SeenThread>,
  threads: ReadonlyArray<ListedThread>,
  now: string,
): {
  readonly seen: ReadonlyMap<string, SeenThread>;
  readonly idle: ReadonlyArray<ScopedThreadRef>;
  readonly firstLooks: ReadonlyMap<EnvironmentId, ReadonlyArray<ThreadId>>;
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
  const firstLooks = new Map<EnvironmentId, ThreadId[]>();
  if (idle.length > 1) {
    const leading = new Set<EnvironmentId>();
    for (const [index, thread] of idle.entries()) {
      if (index < MAX_IDLE_PAGES_PER_UPDATE && !leading.has(thread.environmentId)) {
        leading.add(thread.environmentId);
        continue;
      }
      const threadIds = firstLooks.get(thread.environmentId) ?? [];
      firstLooks.set(thread.environmentId, threadIds);
      if (threadIds.length < MAX_THREAD_FIRST_LOOKS) threadIds.push(thread.id);
    }
  }
  return {
    seen: next,
    idle: idle
      .slice(0, MAX_IDLE_PAGES_PER_UPDATE)
      .map((thread) => ({ environmentId: thread.environmentId, threadId: thread.id })),
    firstLooks,
  };
}

/**
 * Calls `save` for each listed thread as it stops working, whatever screen shows, so its latest
 * page is on the device before the user opens it. Returns the stop.
 */
export function startIdleThreadPageSaver(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  /** The rows a thread list can show: no archived rows and no subagents shown under a parent. */
  readonly threadsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly save: (ref: ScopedThreadRef) => void;
  /** Several threads of one environment stopped in the same update, as after a wake. */
  readonly loadFirstLooks: (
    environmentId: EnvironmentId,
    threadIds: ReadonlyArray<ThreadId>,
  ) => void;
}): () => void {
  let seen: ReadonlyMap<string, SeenThread> = new Map();
  const update = (threads: ReadonlyArray<EnvironmentThreadShell>) => {
    // oxlint-disable-next-line effecttsgo/global-date -- Atom subscriptions run outside an Effect runtime
    const result = threadsThatWentIdle(seen, threads, new Date().toISOString());
    seen = result.seen;
    for (const [environmentId, threadIds] of result.firstLooks) {
      input.loadFirstLooks(environmentId, threadIds);
    }
    for (const ref of result.idle) input.save(ref);
  };
  return input.registry.subscribe(input.threadsAtom, update, { immediate: true });
}
