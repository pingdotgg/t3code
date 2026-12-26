import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { MAX_THREAD_FIRST_LOOKS } from "@t3tools/contracts/environmentHttp";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { threadKey } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { isThreadRunWorking } from "./threadInbox.ts";
import { effectiveSnoozed } from "./threadSettled.ts";

// A reconnect after a long absence can report many finished threads at once.
const MAX_IDLE_PAGES_PER_UPDATE = 8;

type ListedThread = Pick<EnvironmentThreadShell, "environmentId" | "id" | "settledOverride"> &
  Parameters<typeof isThreadRunWorking>[0] &
  Parameters<typeof effectiveSnoozed>[0];

/** What to save for one environment's threads that stopped in the same update, newest first. */
export interface IdlePages {
  readonly firstLooks: ReadonlyArray<ThreadId>;
  readonly pages: ReadonlyArray<ThreadId>;
}

interface SeenThread {
  readonly environmentId: EnvironmentId;
  readonly working: boolean;
  readonly runId: string | null;
  readonly finished: boolean;
}

/**
 * The listed threads that stopped working since `seen`, newest first, and the next `seen`.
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
  return {
    seen: next,
    idle: idle
      .sort((left, right) => finishedAt(right).localeCompare(finishedAt(left)))
      .map((thread) => ({ environmentId: thread.environmentId, threadId: thread.id })),
  };
}

/** Every environment's share of `idle`. First looks reach further down the list than full pages. */
export function idlePagesByEnvironment(
  idle: ReadonlyArray<ScopedThreadRef>,
): ReadonlyMap<EnvironmentId, IdlePages> {
  const byEnvironment = new Map<EnvironmentId, { firstLooks: ThreadId[]; pages: ThreadId[] }>();
  idle.forEach(({ environmentId, threadId }, index) => {
    const share = byEnvironment.get(environmentId) ?? { firstLooks: [], pages: [] };
    byEnvironment.set(environmentId, share);
    if (share.firstLooks.length < MAX_THREAD_FIRST_LOOKS) share.firstLooks.push(threadId);
    if (index < MAX_IDLE_PAGES_PER_UPDATE) share.pages.push(threadId);
  });
  return byEnvironment;
}

/**
 * Calls `save` for the listed threads that stop working, whatever screen shows, so their latest
 * pages are on the device before the user opens them. Returns the stop.
 */
export function startIdleThreadPageSaver(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  /** The rows a thread list can show: no archived rows and no subagents shown under a parent. */
  readonly threadsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly save: (environmentId: EnvironmentId, input: IdlePages) => void;
}): () => void {
  let seen: ReadonlyMap<string, SeenThread> = new Map();
  let previous: ReadonlyArray<EnvironmentThreadShell> = [];
  const update = (listed: ReadonlyArray<EnvironmentThreadShell>) => {
    // Streaming updates one row at a time, and a row that kept its object is already in `seen`.
    const threads = listed.filter((thread, index) => thread !== previous[index]);
    previous = listed;
    if (threads.length === 0) return;
    // oxlint-disable-next-line effecttsgo/global-date -- Atom subscriptions run outside an Effect runtime
    const result = threadsThatWentIdle(seen, threads, new Date().toISOString());
    seen = result.seen;
    for (const [environmentId, pages] of idlePagesByEnvironment(result.idle)) {
      input.save(environmentId, pages);
    }
  };
  return input.registry.subscribe(input.threadsAtom, update, { immediate: true });
}
