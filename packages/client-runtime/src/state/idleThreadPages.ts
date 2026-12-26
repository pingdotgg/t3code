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
  /** The thread's page has been saved, or it never needed one saved. */
  readonly saved: boolean;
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
  const idle: Array<{ readonly thread: ListedThread; readonly state: SeenThread }> = [];
  for (const thread of threads) {
    const key = threadKey({ environmentId: thread.environmentId, threadId: thread.id });
    // A guest request leaves the run going, so its finish must still save the page.
    const working = isThreadRunWorking(thread);
    const runId = thread.latestRun?.runId ?? null;
    const finished = (thread.latestRun?.completedAt ?? null) !== null;
    const previous = seen.get(key);
    const state = {
      environmentId: thread.environmentId,
      working,
      runId,
      finished,
      saved: working,
    };
    if (working) {
      next.set(key, state);
      continue;
    }
    if (thread.settledOverride === "settled" || effectiveSnoozed(thread, { now })) {
      next.set(key, { ...state, saved: true });
      continue;
    }
    // A run can start, or resume from a pause, and finish between two updates.
    const changed =
      previous === undefined
        ? finished && listed.has(thread.environmentId)
        : previous.working || previous.runId !== runId || previous.finished !== finished;
    if (!changed && (previous === undefined || previous.saved)) {
      next.set(key, { ...state, saved: true });
      continue;
    }
    idle.push({ thread, state });
  }
  const finishedAt = (thread: ListedThread) => thread.latestRun?.completedAt ?? "";
  const saving = new Set(
    idle
      .sort((left, right) => finishedAt(right.thread).localeCompare(finishedAt(left.thread)))
      .slice(0, MAX_IDLE_PAGES_PER_UPDATE),
  );
  for (const entry of idle) {
    const { thread, state } = entry;
    // Only threads whose page is saved count as seen: one past the per-update cap
    // keeps its previous state, so the next update still offers it.
    next.set(threadKey({ environmentId: thread.environmentId, threadId: thread.id }), {
      ...state,
      saved: saving.has(entry),
    });
  }
  return {
    seen: next,
    idle: Array.from(saving, (entry) => ({
      environmentId: entry.thread.environmentId,
      threadId: entry.thread.id,
    })),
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
  const update = (threads: ReadonlyArray<EnvironmentThreadShell>) => {
    // oxlint-disable-next-line effecttsgo/global-date -- Atom subscriptions run outside an Effect runtime
    const result = threadsThatWentIdle(seen, threads, new Date().toISOString());
    seen = result.seen;
    for (const ref of result.idle) input.save(ref);
  };
  return input.registry.subscribe(input.threadsAtom, update, { immediate: true });
}
