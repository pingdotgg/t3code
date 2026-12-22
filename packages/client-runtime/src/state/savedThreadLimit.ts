import type {
  EnvironmentId,
  OrchestrationV2ThreadShellSnapshot,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import * as Persistence from "../platform/persistence.ts";
import * as EnvironmentShells from "./environmentShells.ts";

// Per environment, so a busy machine never pushes out the copies of another.
const MAX_SAVED_THREADS = 200;
// A trim runs once this many copies are past the limit, not for each new one.
const TRIM_SLACK = 20;
// Away from the save that asked for it.
const TRIM_DELAY = "30 seconds";
const REMOVAL_PAUSE = "100 millis";

type ShellThreads = Pick<OrchestrationV2ThreadShellSnapshot, "threads" | "archivedThreads">;

const threadUsedAt = (thread: ShellThreads["threads"][number]) =>
  Math.max(
    DateTime.toEpochMillis(thread.updatedAt),
    thread.lastVisitedAt ? DateTime.toEpochMillis(thread.lastVisitedAt) : 0,
  );

/**
 * The saved threads to drop so that `limit` stay, least recently used first. A thread counts as
 * used when it last changed or was last visited; one the shell does not list (an older settled
 * thread, an idle subagent, a deleted thread) goes first.
 */
function savedThreadsPastLimit(
  saved: ReadonlyArray<ThreadId>,
  shell: ShellThreads,
  limit: number,
): ReadonlyArray<{ readonly threadId: ThreadId; readonly usedAt: number }> {
  if (saved.length <= limit) return [];
  const usedAt = new Map<ThreadId, number>();
  for (const threads of [shell.threads, shell.archivedThreads]) {
    for (const thread of threads) usedAt.set(thread.id, threadUsedAt(thread));
  }
  return saved
    .map((threadId) => ({ threadId, usedAt: usedAt.get(threadId) ?? 0 }))
    .sort((left, right) => left.usedAt - right.usedAt)
    .slice(0, saved.length - limit);
}

/** When the shell says the thread was last used; 0 for one it does not list. */
function usedAtIn(shell: ShellThreads, threadId: ThreadId): number {
  const thread =
    shell.threads.find((row) => row.id === threadId) ??
    shell.archivedThreads.find((row) => row.id === threadId);
  return thread === undefined ? 0 : threadUsedAt(thread);
}

/**
 * The cache store, keeping about the 200 most recently used saved threads of each environment.
 * It removes copies only while the environment's shell is live: a machine that is off keeps
 * them all, because there a saved copy can be the only way to read a thread.
 */
export const makeLimitedThreadCache = Effect.fn("SavedThreadLimit.make")(function* (options: {
  /** Whether this client reads the thread, or left it within the resume time. */
  readonly held: (ref: ScopedThreadRef) => boolean;
}) {
  const store = yield* Persistence.EnvironmentCacheStore;
  const shells = yield* EnvironmentShells.EnvironmentShells;
  const trims = yield* FiberMap.make<EnvironmentId>();
  // The copies the last trim left and those saved since; absent until an environment's first.
  const counted = new Map<EnvironmentId, Set<ThreadId>>();
  const savedDuringTrim = new Map<EnvironmentId, Set<ThreadId>>();

  const trim = Effect.fn("SavedThreadLimit.trim")(function* (environmentId: EnvironmentId) {
    yield* Effect.sleep(TRIM_DELAY);
    const changes = shells.changes(environmentId);
    const shell = yield* changes.pipe(Stream.runHead);
    const snapshot = Option.flatMap(shell, (state) =>
      state.status === "live" ? state.snapshot : Option.none(),
    );
    // The next save asks again.
    if (Option.isNone(snapshot)) return;
    const savedSince = new Set<ThreadId>();
    savedDuringTrim.set(environmentId, savedSince);
    let current: ShellThreads = snapshot.value;
    const removePastLimit = Effect.gen(function* () {
      const saved = yield* store.listThreadIds(environmentId);
      const left = new Set(saved);
      counted.set(environmentId, left);
      const pastLimit = savedThreadsPastLimit(saved, snapshot.value, MAX_SAVED_THREADS);
      for (const { threadId, usedAt } of pastLimit) {
        if (savedSince.has(threadId) || options.held({ environmentId, threadId })) continue;
        // Used since the order was made, here or by another client that shares this store.
        if (usedAtIn(current, threadId) > usedAt) continue;
        yield* store.removeThread(environmentId, threadId);
        left.delete(threadId);
        yield* Effect.sleep(REMOVAL_PAUSE);
      }
    });
    // A long trim must stop once the machine is away. The next new save starts it again.
    yield* Effect.raceFirst(
      removePastLimit,
      changes.pipe(
        Stream.takeWhile((state) => state.status === "live"),
        Stream.runForEach((state) =>
          Effect.sync(() => {
            if (Option.isSome(state.snapshot)) current = state.snapshot.value;
          }),
        ),
      ),
    );
  });

  const noteSaved = (environmentId: EnvironmentId, threadId: ThreadId) => {
    savedDuringTrim.get(environmentId)?.add(threadId);
    const threads = counted.get(environmentId);
    if (threads !== undefined) {
      if (threads.has(threadId)) return Effect.void;
      threads.add(threadId);
      if (threads.size < MAX_SAVED_THREADS + TRIM_SLACK) return Effect.void;
    }
    return FiberMap.run(
      trims,
      environmentId,
      trim(environmentId).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not limit the saved threads.").pipe(
            Effect.annotateLogs({ environmentId, ...safeErrorLogAttributes(error) }),
          ),
        ),
        Effect.ensuring(Effect.sync(() => savedDuringTrim.delete(environmentId))),
      ),
      { onlyIfMissing: true },
    ).pipe(Effect.asVoid);
  };

  return Persistence.EnvironmentCacheStore.of({
    ...store,
    saveThread: Effect.fn("LimitedThreadCache.saveThread")(function* (environmentId, snapshot) {
      yield* store.saveThread(environmentId, snapshot);
      yield* noteSaved(environmentId, snapshot.projection.thread.id);
    }),
    saveThreadIfNewer: Effect.fn("LimitedThreadCache.saveThreadIfNewer")(
      function* (environmentId, snapshot, wanted) {
        const wrote = yield* store.saveThreadIfNewer(environmentId, snapshot, wanted);
        if (wrote) yield* noteSaved(environmentId, snapshot.projection.thread.id);
        return wrote;
      },
    ),
  });
});
