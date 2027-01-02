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
  readonly deferred: ReadonlySet<string>;
} {
  const next = new Map(seen);
  const listed = new Set(Array.from(seen.values(), (thread) => thread.environmentId));
  const idle: Array<{
    readonly key: string;
    readonly thread: ListedThread;
    readonly seen: SeenThread;
  }> = [];
  for (const thread of threads) {
    const key = threadKey({ environmentId: thread.environmentId, threadId: thread.id });
    // A guest request leaves the run going, so its finish must still save the page.
    const working = isThreadRunWorking(thread);
    const runId = thread.latestRun?.runId ?? null;
    const finished = (thread.latestRun?.completedAt ?? null) !== null;
    const previous = seen.get(key);
    const current = { environmentId: thread.environmentId, working, runId, finished };
    if (working) {
      next.set(key, current);
      continue;
    }
    // A run can start, or resume from a pause, and finish between two updates.
    const unchanged =
      previous === undefined
        ? !finished || !listed.has(thread.environmentId)
        : !previous.working && previous.runId === runId && previous.finished === finished;
    if (unchanged) {
      next.set(key, current);
      continue;
    }
    if (thread.settledOverride === "settled" || effectiveSnoozed(thread, { now })) {
      next.set(key, current);
      continue;
    }
    // Keep the previous state until the capped save takes it, so the next update retries it.
    idle.push({ key, thread, seen: current });
  }
  const finishedAt = (thread: ListedThread) => thread.latestRun?.completedAt ?? "";
  const sorted = idle.sort((left, right) =>
    finishedAt(right.thread).localeCompare(finishedAt(left.thread)),
  );
  const saving = sorted.slice(0, MAX_IDLE_PAGES_PER_UPDATE);
  const deferred = new Set(sorted.slice(MAX_IDLE_PAGES_PER_UPDATE).map(({ key }) => key));
  for (const entry of saving) next.set(entry.key, entry.seen);
  return {
    seen: next,
    idle: saving.map(({ thread }) => ({
      environmentId: thread.environmentId,
      threadId: thread.id,
    })),
    deferred,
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
}): () => void {
  let seen: ReadonlyMap<string, SeenThread> = new Map();
  let deferred: ReadonlySet<string> = new Set();
  let previous: ReadonlyArray<EnvironmentThreadShell> = [];
  const update = (listed: ReadonlyArray<EnvironmentThreadShell>) => {
    // Streaming updates one row at a time, and a row that kept its object is already in `seen`.
    const threads = listed.filter((thread, index) => {
      if (thread !== previous[index]) return true;
      return deferred.has(threadKey({ environmentId: thread.environmentId, threadId: thread.id }));
    });
    previous = listed;
    if (threads.length === 0) {
      if (deferred.size > 0) deferred = new Set();
      return;
    }
    // oxlint-disable-next-line effecttsgo/global-date -- Atom subscriptions run outside an Effect runtime
    const result = threadsThatWentIdle(seen, threads, new Date().toISOString());
    seen = result.seen;
    deferred = result.deferred;
    for (const ref of result.idle) input.save(ref);
  };
  return input.registry.subscribe(input.threadsAtom, update, { immediate: true });
}
