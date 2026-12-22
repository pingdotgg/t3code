import { type EnvironmentId, type ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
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
const LastUses = Schema.Struct({
  uses: Schema.Record(Schema.String, Schema.Number),
  /** Whether `uses` names the pages from before it was kept. */
  complete: Schema.Boolean,
});
const lastUses = persistQuery(LastUses);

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
      Option.getOrElse((): typeof LastUses.Type => ({ uses: {}, complete: false })),
    );

  /** Other tabs change the stored uses too, so each change starts from them and adds this tab's. */
  const update = Effect.fn("SavedThreadLimit.update")(function* (
    environmentId: EnvironmentId,
    change?: (uses: Map<string, number>) => void,
  ) {
    unrecorded.delete(environmentId);
    const stored = yield* load(environmentId);
    const now = yield* Clock.currentTimeMillis;
    const kept = held(environmentId);
    const uses = new Map(Object.entries(stored.uses));
    if (kept === null) {
      ownUses.delete(environmentId);
      return { uses, complete: true, now };
    }
    for (const [id, at] of ownUses.get(environmentId) ?? []) {
      uses.set(id, Math.max(at, uses.get(id) ?? 0));
    }
    for (const threadId of kept) uses.set(threadId, now);
    change?.(uses);
    const complete = stored.complete || change !== undefined;
    yield* lastUses.save(environmentId, LAST_USES_KEY, {
      uses: Object.fromEntries(uses),
      complete,
    });
    return { uses, complete: stored.complete, now };
  }, lock.withPermits(1));

  const trim = Effect.fn("SavedThreadLimit.trim")(function* (environmentId: EnvironmentId) {
    const { uses, complete, now: startedAt } = yield* update(environmentId);
    const pages = new Set<string>();
    if (cache.listThreadIds !== undefined) {
      for (const threadId of yield* cache.listThreadIds(environmentId)) pages.add(threadId);
    } else {
      for (const threadId of uses.keys()) pages.add(threadId);
      // Pages from before the uses were kept are those of listed threads, as far as known.
      const shell = complete ? Option.none() : yield* cache.loadShell(environmentId);
      if (Option.isSome(shell)) for (const thread of shell.value.threads) pages.add(thread.id);
    }
    const usedAt = (id: string) => uses.get(id) ?? 0;
    const isConnected = yield* connection(environmentId);
    const oldestFirst = Array.from(pages).sort((left, right) => usedAt(left) - usedAt(right));
    for (const id of oldestFirst) {
      if (pages.size <= MAX_SAVED_THREADS) break;
      const stored = (yield* load(environmentId)).uses[id] ?? 0;
      // Nothing below waits until the removal, so what it reads still holds then.
      if (!isConnected()) break;
      const latest = Math.max(stored, ownUses.get(environmentId)?.get(id) ?? 0);
      const threadId = ThreadId.make(id);
      const kept = held(environmentId);
      if (kept === null) return;
      // Used since the pass began, here or in another tab.
      if (latest > usedAt(id) || kept.has(threadId)) continue;
      yield* cache.removeThread(environmentId, threadId);
      pages.delete(id);
      yield* Effect.sleep("100 millis");
    }
    yield* update(environmentId, (current) => {
      for (const [id, at] of current) {
        if (pages.has(id) || at >= startedAt) continue;
        current.delete(id);
        ownUses.get(environmentId)?.delete(id);
      }
      for (const id of pages) if (!current.has(id)) current.set(id, 0);
    });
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

  /** Call when a thread is opened, and once its page was saved. */
  return Effect.fnUntraced(function* (
    { environmentId, threadId }: ScopedThreadRef,
    use: "save" | "open",
  ) {
    const uses = ownUses.get(environmentId) ?? new Map<string, number>();
    ownUses.set(environmentId, uses.set(threadId, yield* Clock.currentTimeMillis));
    unrecorded.add(environmentId);
    const record = update(environmentId).pipe(
      Effect.repeat({ while: () => unrecorded.has(environmentId) }),
    );
    yield* FiberMap.run(records, environmentId, record, { onlyIfMissing: true });
    if (use === "open") return;
    saved.add(environmentId);
    yield* FiberMap.run(passes, environmentId, pass(environmentId), { onlyIfMissing: true });
  });
});
