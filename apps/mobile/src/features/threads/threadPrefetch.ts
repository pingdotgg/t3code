import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  THREAD_SNAPSHOT_IDLE_TTL_MS,
  type EnvironmentThreadState,
} from "@t3tools/client-runtime/state/threads";
import { AppState } from "react-native";
import { AsyncResult } from "effect/reactivity";

import { scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentServerConfigsAtom } from "../../state/server";
import { environmentThreads, steadyNavigationThreadShellsAtom } from "../../state/threads";
import { getThreadListV2OrderedSection } from "./threadListV2";

/** How many threads from the top of Home load ahead of a tap. */
export const PREFETCH_THREAD_COUNT = 6;
// Let the launch, the connection and Home's first frames finish before loading anything.
const PREFETCH_START_DELAY_MS = 2_000;
// A thread that never goes live is given up on, so one slow thread does not stall the rest.
const PREFETCH_THREAD_TIMEOUT_MS = 8_000;
// Keeps the JS thread free for touches between two threads' decodes.
const PREFETCH_GAP_MS = 250;
// A prefetched thread stays in the resume cache this long, so loading it again sooner is waste.
const PREFETCH_FRESH_MS = THREAD_SNAPSHOT_IDLE_TTL_MS - 30_000;

interface ThreadPrefetcherOptions {
  /** The threads at the top of Home, best first. */
  readonly topThreads: () => ReadonlyArray<EnvironmentThreadShell>;
  /** Loads one thread and resolves once it is ready or given up on. */
  readonly load: (thread: EnvironmentThreadShell) => Promise<void>;
  readonly canRun: () => boolean;
  readonly now?: () => number;
  readonly startDelayMs?: number;
  readonly gapMs?: number;
}

/**
 * Loads the newest turns of the threads at the top of Home one at a time, so a tap on one
 * opens it from memory. A thread loaded recently and unchanged since is skipped.
 */
export function createThreadPrefetcher(options: ThreadPrefetcherOptions) {
  const now = options.now ?? Date.now;
  const loaded = new Map<string, { readonly updatedAt: string; readonly atMs: number }>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let again = false;
  let disposed = false;

  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        timer = null;
        resolve();
      }, ms);
    });

  const run = async () => {
    running = true;
    try {
      do {
        again = false;
        for (const thread of options.topThreads().slice(0, PREFETCH_THREAD_COUNT)) {
          if (disposed || !options.canRun()) return;
          const key = scopedThreadKey(thread.environmentId, thread.id);
          const previous = loaded.get(key);
          if (
            previous?.updatedAt === thread.updatedAt &&
            now() - previous.atMs < PREFETCH_FRESH_MS
          ) {
            continue;
          }
          await options.load(thread);
          loaded.set(key, { updatedAt: thread.updatedAt, atMs: now() });
          await pause(options.gapMs ?? PREFETCH_GAP_MS);
        }
      } while (again);
    } finally {
      running = false;
    }
  };

  return {
    /** Starts a pass after the start delay; a request during a pass runs one more. */
    schedule() {
      if (disposed) return;
      if (running) {
        again = true;
        return;
      }
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        void run();
      }, options.startDelayMs ?? PREFETCH_START_DELAY_MS);
    },
    dispose() {
      disposed = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}

function isReady(state: EnvironmentThreadState) {
  return state.status === "live" || state.status === "deleted" || state.error._tag === "Some";
}

/** Mounts a thread's state until it is live, so its newest turns sit in the resume cache. */
function loadThread(thread: EnvironmentThreadShell): Promise<void> {
  const atom = environmentThreads.stateAtom(thread.environmentId, thread.id);
  return new Promise((resolve) => {
    let finished = false;
    let unsubscribe: (() => void) | undefined;
    const release = appAtomRegistry.mount(atom);
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      unsubscribe?.();
      release();
      resolve();
    };
    const timeout = setTimeout(finish, PREFETCH_THREAD_TIMEOUT_MS);
    unsubscribe = appAtomRegistry.subscribe(
      atom,
      (result) => {
        if (AsyncResult.isFailure(result)) finish();
        else if (AsyncResult.isSuccess(result) && isReady(result.value)) finish();
      },
      { immediate: true },
    );
    if (finished) unsubscribe();
  });
}

function topHomeThreads(): ReadonlyArray<EnvironmentThreadShell> {
  const connected = new Set(appAtomRegistry.get(environmentServerConfigsAtom).keys());
  const threads = appAtomRegistry
    .get(steadyNavigationThreadShellsAtom)
    .filter((thread) => connected.has(thread.environmentId) && thread.deletedAt === null);
  const section = { threads, now: new Date().toISOString(), settlementEnvironmentIds: connected };
  return [
    ...getThreadListV2OrderedSection({ ...section, section: "pinned" }),
    ...getThreadListV2OrderedSection({ ...section, section: "active" }),
  ];
}

/** Prefetches the top of Home when an environment connects and when the app comes back. */
export function installThreadPrefetch(): () => void {
  const prefetcher = createThreadPrefetcher({
    topThreads: topHomeThreads,
    load: loadThread,
    canRun: () => AppState.currentState === "active",
  });
  let connectedCount = 0;
  const unsubscribeConnections = appAtomRegistry.subscribe(
    environmentServerConfigsAtom,
    (configs) => {
      if (configs.size > connectedCount) prefetcher.schedule();
      connectedCount = configs.size;
    },
    { immediate: true },
  );
  const appState = AppState.addEventListener("change", (state) => {
    if (state === "active") prefetcher.schedule();
  });
  return () => {
    unsubscribeConnections();
    appState.remove();
    prefetcher.dispose();
  };
}
