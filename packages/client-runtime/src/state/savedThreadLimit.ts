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

/**
 * The saved threads to drop so that `limit` stay, least recently used first. A thread counts as
 * used when it last changed or was last visited; one the shell does not list (an older settled
 * thread, an idle subagent, a deleted thread) goes first.
 */
function savedThreadsPastLimit(
  saved: ReadonlyArray<ThreadId>,
  shell: Pick<OrchestrationV2ThreadShellSnapshot, "threads" | "archivedThreads">,
  limit: number,
): ReadonlyArray<ThreadId> {
  if (saved.length <= limit) return [];
  const usedAt = new Map<ThreadId, number>();
  for (const threads of [shell.threads, shell.archivedThreads]) {
    for (const thread of threads) {
      usedAt.set(
        thread.id,
        Math.max(
          DateTime.toEpochMillis(thread.updatedAt),
          thread.lastVisitedAt ? DateTime.toEpochMillis(thread.lastVisitedAt) : 0,
        ),
      );
    }
  }
  return saved
    .map((threadId) => ({ threadId, at: usedAt.get(threadId) ?? 0 }))
    .sort((left, right) => left.at - right.at)
    .slice(0, saved.length - limit)
    .map(({ threadId }) => threadId);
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
    const removePastLimit = Effect.gen(function* () {
      const saved = yield* store.listThreadIds(environmentId);
      const left = new Set(saved);
      counted.set(environmentId, left);
      for (const threadId of savedThreadsPastLimit(saved, snapshot.value, MAX_SAVED_THREADS)) {
        if (savedSince.has(threadId) || options.held({ environmentId, threadId })) continue;
        yield* store.removeThread(environmentId, threadId);
        left.delete(threadId);
        yield* Effect.sleep(REMOVAL_PAUSE);
      }
    });
    // A long trim must stop once the machine is away. The next new save starts it again.
    yield* Effect.raceFirst(
      removePastLimit,
      changes.pipe(
        Stream.filter((state) => state.status !== "live"),
        Stream.runHead,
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
