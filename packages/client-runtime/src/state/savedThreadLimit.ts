import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";

import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import * as Persistence from "../platform/persistence.ts";

// Per environment, so a busy machine never pushes out the pages of another.
const MAX_SAVED_THREADS = 200;

/**
 * The cache store, keeping the newest 200 saved pages of each environment. It only removes pages
 * while connected, so an environment that is off keeps them all.
 */
export const makeLimitedThreadCache = Effect.fn("SavedThreadLimit.make")(function* ({
  unheld,
  connection,
}: {
  /** Whether nothing here reads the thread and its environment is still registered. */
  readonly unheld: (ref: ScopedThreadRef) => boolean;
  /** Whether the environment is connected, answered at once for as long as a pass runs. */
  readonly connection: (environmentId: EnvironmentId) => Effect.Effect<() => boolean>;
}) {
  const store = yield* Persistence.EnvironmentCacheStore;
  const readers = yield* Persistence.SavedThreadReaders;
  const passes = yield* FiberMap.make<EnvironmentId>();
  // The pages counted by the last finished pass and saved since. A save asks for a pass only
  // when it adds a page past the limit, or before the first count.
  const counted = new Map<EnvironmentId, Set<ThreadId>>();
  const requested = new Set<EnvironmentId>();
  const savedInPass = new Map<EnvironmentId, Set<ThreadId>>();
  const shellDates = new Map<EnvironmentId, ReadonlyMap<ThreadId, number>>();

  /**
   * Stands in for the save time of pages stored before the platform kept one: a page was saved
   * when its thread last finished or was last opened. A thread the list lacks counts as oldest.
   */
  const loadShellDates = Effect.fn("SavedThreadLimit.loadShellDates")(function* (
    environmentId: EnvironmentId,
    threadIds: ReadonlySet<ThreadId>,
  ) {
    const known = shellDates.get(environmentId);
    if (known !== undefined) return known;
    const shell = yield* store.loadShell(environmentId);
    const dates = new Map<ThreadId, number>();
    const threads = Option.isSome(shell)
      ? [...shell.value.threads, ...shell.value.archivedThreads]
      : [];
    for (const thread of threads) {
      if (!threadIds.has(thread.id)) continue;
      const times = [thread.latestRunCompletedAt, thread.lastVisitedAt].flatMap((time) =>
        time ? [DateTime.toEpochMillis(time)] : [],
      );
      dates.set(thread.id, Math.max(0, ...times));
    }
    shellDates.set(environmentId, dates);
    return dates;
  });

  const removeUnlessRead = Effect.fn("SavedThreadLimit.removeUnlessRead")(function* (
    ref: ScopedThreadRef,
    savedAt: number | undefined,
    mayRemove: () => boolean,
  ) {
    if (!(yield* readers.claim(ref)) || !mayRemove()) return false;
    yield* store.removeThread(ref.environmentId, ref.threadId, { savedAt });
    return true;
  }, Effect.scoped);

  const trim = Effect.fn("SavedThreadLimit.trim")(function* (environmentId: EnvironmentId) {
    const saved = new Set<ThreadId>();
    savedInPass.set(environmentId, saved);
    const pages = yield* store.listThreads(environmentId);
    const left = new Set(pages.map(({ threadId }) => threadId));
    if (left.size > MAX_SAVED_THREADS) {
      const undated = new Set(
        pages.filter(({ savedAt }) => savedAt === undefined).map(({ threadId }) => threadId),
      );
      const dates = undated.size > 0 ? yield* loadShellDates(environmentId, undated) : undefined;
      const oldestFirst = pages
        .map((page) => ({ ...page, at: page.savedAt ?? dates?.get(page.threadId) ?? 0 }))
        .sort((left, right) => left.at - right.at);
      const isConnected = yield* connection(environmentId);
      for (const { threadId, savedAt } of oldestFirst) {
        if (left.size <= MAX_SAVED_THREADS) break;
        // The next save starts over.
        if (!isConnected()) return;
        const ref = { environmentId, threadId };
        const mayRemove = () => isConnected() && unheld(ref) && !saved.has(threadId);
        if (!mayRemove()) continue;
        if (!(yield* removeUnlessRead(ref, savedAt, mayRemove))) continue;
        left.delete(threadId);
        yield* Effect.sleep("100 millis");
      }
    }
    counted.set(environmentId, left);
  });

  const pass = Effect.fn("SavedThreadLimit.pass")(
    function* (environmentId: EnvironmentId) {
      // Away from the save that asked for this. A save during the pass gets the next one.
      yield* Effect.sleep("10 seconds");
      requested.delete(environmentId);
      counted.delete(environmentId);
      yield* trim(environmentId);
    },
    (effect, environmentId) =>
      effect.pipe(
        Effect.repeat({ while: () => requested.has(environmentId) }),
        Effect.catch((error) =>
          Effect.logWarning("Could not limit the saved threads.").pipe(
            Effect.annotateLogs({ environmentId, ...safeErrorLogAttributes(error) }),
          ),
        ),
        Effect.ensuring(Effect.sync(() => savedInPass.delete(environmentId))),
      ),
  );

  const noteSave = Effect.fn("SavedThreadLimit.noteSave")(function* (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) {
    savedInPass.get(environmentId)?.add(threadId);
    const pages = counted.get(environmentId);
    if (pages !== undefined) {
      if (pages.has(threadId)) return;
      pages.add(threadId);
      if (pages.size <= MAX_SAVED_THREADS) return;
    }
    requested.add(environmentId);
    yield* FiberMap.run(passes, environmentId, pass(environmentId), { onlyIfMissing: true });
  });

  return Persistence.EnvironmentCacheStore.of({
    ...store,
    saveThread: Effect.fn("LimitedThreadCache.saveThread")(function* (environmentId, snapshot) {
      yield* store.saveThread(environmentId, snapshot);
      yield* noteSave(environmentId, snapshot.projection.thread.id);
    }),
    saveThreadIfNewer: Effect.fn("LimitedThreadCache.saveThreadIfNewer")(
      function* (environmentId, snapshot, wanted) {
        const wrote = yield* store.saveThreadIfNewer(environmentId, snapshot, wanted);
        if (wrote) yield* noteSave(environmentId, snapshot.projection.thread.id);
        return wrote;
      },
    ),
  });
});
