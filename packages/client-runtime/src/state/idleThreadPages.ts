import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { threadKey } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { isThreadRunWorking } from "./threadInbox.ts";
import { effectiveSnoozed } from "./threadSettled.ts";

// A reconnect after a long absence can report many finished threads at once.
const MAX_IDLE_PAGES_PER_UPDATE = 8;
// Leave the first second after a shell update free for active-thread sync and queries on slow links.
const DEFAULT_DEFER_MS = 1_000;
const DEFAULT_STAGGER_MS = 150;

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
      .slice(0, MAX_IDLE_PAGES_PER_UPDATE)
      .map((thread) => ({ environmentId: thread.environmentId, threadId: thread.id })),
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
  /** Delays background saves so connect/reconnect traffic settles before prefetching pages. */
  readonly deferMs?: number | undefined;
  /** Spacing between queued background saves so bursts do not saturate slow links. */
  readonly staggerMs?: number | undefined;
}): () => void {
  const deferMs = Math.max(0, input.deferMs ?? DEFAULT_DEFER_MS);
  const staggerMs = Math.max(0, input.staggerMs ?? (deferMs === 0 ? 0 : DEFAULT_STAGGER_MS));
  let seen: ReadonlyMap<string, SeenThread> = new Map();
  let previous: ReadonlyArray<EnvironmentThreadShell> = [];
  const pending = new Map<string, ScopedThreadRef>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  const scheduleDrain = (delayMs: number) => {
    if (stopped || timer !== undefined || pending.size === 0) return;
    // oxlint-disable-next-line effecttsgo/global-timers -- Runs in web and native clients outside an Effect runtime
    timer = setTimeout(() => {
      timer = undefined;
      if (stopped) return;
      const first = pending.entries().next();
      if (first.done) return;
      const [key, ref] = first.value;
      pending.delete(key);
      input.save(ref);
      if (pending.size > 0) scheduleDrain(staggerMs);
    }, delayMs);
  };

  const enqueue = (refs: ReadonlyArray<ScopedThreadRef>) => {
    if (deferMs === 0 && staggerMs === 0) {
      for (const ref of refs) input.save(ref);
      return;
    }
    for (const ref of refs) {
      const key = threadKey(ref);
      pending.delete(key);
      pending.set(key, ref);
    }
    scheduleDrain(deferMs);
  };

  const update = (listed: ReadonlyArray<EnvironmentThreadShell>) => {
    // Streaming updates one row at a time, and a row that kept its object is already in `seen`.
    const threads = listed.filter((thread, index) => thread !== previous[index]);
    previous = listed;
    if (threads.length === 0) return;
    // oxlint-disable-next-line effecttsgo/global-date -- Atom subscriptions run outside an Effect runtime
    const result = threadsThatWentIdle(seen, threads, new Date().toISOString());
    seen = result.seen;
    if (result.idle.length > 0) enqueue(result.idle);
  };
  const unsubscribe = input.registry.subscribe(input.threadsAtom, update, { immediate: true });
  return () => {
    stopped = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    pending.clear();
    unsubscribe();
  };
}
