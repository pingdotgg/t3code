import { type EnvironmentId, type ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import * as Persistence from "../platform/persistence.ts";
import { persistQuery } from "./queryPersistence.ts";

// Per environment, so a busy machine never pushes out the pages of another. In real use 99% of
// opened threads were among the 200 last saved or opened.
const MAX_SAVED_THREADS = 200;
const LAST_USES_KEY = "saved-thread-last-uses";
const lastUses = persistQuery(Schema.Record(Schema.String, Schema.Number));

/**
 * Removes the saved pages of the threads least recently saved or opened, past the newest 200 of
 * an environment. It only removes them while connected, so an environment that is off keeps them.
 */
export const makeSavedThreadLimit = Effect.fn("SavedThreadLimit.make")(function* ({
  held,
  connection,
}: {
  /** The threads whose page must stay, or null once the environment was removed. */
  readonly held: (environmentId: EnvironmentId) => ReadonlySet<ThreadId> | null;
  /** Whether the environment is connected, answered at once for as long as a pass runs. */
  readonly connection: (environmentId: EnvironmentId) => Effect.Effect<() => boolean>;
}) {
  const cache = yield* Persistence.EnvironmentCacheStore;
  const passes = yield* FiberMap.make<EnvironmentId>();
  const records = yield* FiberMap.make<EnvironmentId>();
  const lock = yield* Semaphore.make(1);
  // Kept for the session, because a write of the stored uses can fail unseen.
  const ownUses = new Map<EnvironmentId, Map<string, number>>();
  const unrecorded = new Set<EnvironmentId>();
  const saved = new Set<EnvironmentId>();

  const load = (environmentId: EnvironmentId) =>
    Effect.map(
      lastUses.load(environmentId, LAST_USES_KEY),
      Option.getOrElse((): Readonly<Record<string, number>> => ({})),
    );

  /** Other tabs change the stored uses too, so each change starts from them and adds this tab's. */
  const update = Effect.fn("SavedThreadLimit.update")(function* (
    environmentId: EnvironmentId,
    isStale?: (id: string, usedAt: number) => boolean,
    unrecordedUses?: ReadonlyMap<string, number>,
  ) {
    unrecorded.delete(environmentId);
    const uses = new Map(Object.entries(yield* load(environmentId)));
    const now = yield* Clock.currentTimeMillis;
    const kept = held(environmentId);
    const own = ownUses.get(environmentId);
    if (kept === null) {
      ownUses.delete(environmentId);
      return { uses, now };
    }
    for (const [id, at] of unrecordedUses ?? []) if (!uses.has(id)) uses.set(id, at);
    for (const [id, at] of own ?? []) uses.set(id, Math.max(at, uses.get(id) ?? 0));
    for (const threadId of kept) uses.set(threadId, now);
    if (isStale !== undefined) {
      for (const [id, at] of uses) {
        if (!isStale(id, at)) continue;
        uses.delete(id);
        own?.delete(id);
      }
    }
    yield* lastUses.save(environmentId, LAST_USES_KEY, Object.fromEntries(uses));
    return { uses, now };
  }, lock.withPermits(1));

  /**
   * Stands in for the uses of pages saved before uses were recorded: a page was saved when its
   * thread last finished or was last opened. A thread the list no longer has counts as oldest.
   */
  const earlierUses = Effect.fn("SavedThreadLimit.earlierUses")(function* (
    environmentId: EnvironmentId,
    pages: ReadonlySet<ThreadId>,
    recorded: ReadonlyMap<string, number>,
  ) {
    const earlier = new Map<string, number>();
    for (const id of pages) if (!recorded.has(id)) earlier.set(id, 0);
    if (earlier.size === 0) return earlier;
    const shell = yield* cache.loadShell(environmentId);
    if (Option.isNone(shell)) return earlier;
    for (const thread of [...shell.value.threads, ...shell.value.archivedThreads]) {
      if (!earlier.has(thread.id)) continue;
      const times = [thread.latestRunCompletedAt, thread.lastVisitedAt].flatMap((time) =>
        time ? [DateTime.toEpochMillis(time)] : [],
      );
      earlier.set(thread.id, Math.max(0, ...times));
    }
    return earlier;
  });

  const trim = Effect.fn("SavedThreadLimit.trim")(function* (environmentId: EnvironmentId) {
    const pages = new Set(yield* cache.listThreadIds(environmentId));
    const { uses, now: startedAt } = yield* update(environmentId);
    // Only pages count, never listed threads without one. Reading the thread list is slow, so it
    // happens once: the pages that stay get a recorded use below.
    const earlier =
      pages.size > MAX_SAVED_THREADS ? yield* earlierUses(environmentId, pages, uses) : undefined;
    const usedAt = (id: ThreadId) => uses.get(id) ?? earlier?.get(id) ?? 0;
    const isConnected = yield* connection(environmentId);
    const oldestFirst = Array.from(pages).sort((left, right) => usedAt(left) - usedAt(right));
    for (const id of oldestFirst) {
      if (pages.size <= MAX_SAVED_THREADS) break;
      const stored = (yield* load(environmentId))[id] ?? 0;
      // Nothing below waits until the removal, so what it reads still holds then.
      if (!isConnected()) break;
      const kept = held(environmentId);
      if (kept === null) return;
      // Used since the pass began, here or in another tab.
      const latest = Math.max(stored, ownUses.get(environmentId)?.get(id) ?? 0);
      if (latest > usedAt(id) || kept.has(id)) continue;
      yield* cache.removeThread(environmentId, id);
      pages.delete(id);
      yield* Effect.sleep("100 millis");
    }
    yield* update(
      environmentId,
      (id, at) => at < startedAt && !pages.has(ThreadId.make(id)),
      earlier,
    );
  });

  const pass = Effect.fn("SavedThreadLimit.pass")(
    function* (environmentId: EnvironmentId) {
      saved.delete(environmentId);
      // Away from the start of the app and from the saves that asked for this. A save during the
      // wait gets the next pass.
      yield* Effect.sleep("30 seconds");
      if (held(environmentId) !== null) yield* trim(environmentId);
    },
    (effect, environmentId) =>
      effect.pipe(
        Effect.repeat({ while: () => saved.has(environmentId) }),
        Effect.catch((error) =>
          Effect.logWarning("Could not limit the saved threads.").pipe(
            Effect.annotateLogs({ environmentId, ...safeErrorLogAttributes(error) }),
          ),
        ),
      ),
  );

  /** Call when a thread is opened, and once its page was saved. Never waits for storage. */
  return Effect.fn("SavedThreadLimit.noteUse")(function* (
    { environmentId, threadId }: ScopedThreadRef,
    use: "save" | "open",
  ) {
    const uses = ownUses.get(environmentId) ?? new Map<string, number>();
    ownUses.set(environmentId, uses.set(threadId, yield* Clock.currentTimeMillis));
    unrecorded.add(environmentId);
    // An opening thread reads its page from the same storage, so the record waits for that.
    const record = Effect.sleep("1 second").pipe(
      Effect.andThen(update(environmentId)),
      Effect.repeat({ while: () => unrecorded.has(environmentId) }),
    );
    yield* FiberMap.run(records, environmentId, record, { onlyIfMissing: true });
    if (use === "open") return;
    saved.add(environmentId);
    yield* FiberMap.run(passes, environmentId, pass(environmentId), { onlyIfMissing: true });
  });
});
