import { type EnvironmentId, type ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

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
 * an environment. Opening one never removes any, so an environment that is off keeps every page.
 * `held` names the threads whose page must stay, or null once the environment was removed.
 */
export const makeSavedThreadLimit = Effect.fn("SavedThreadLimit.make")(function* (
  held: (environmentId: EnvironmentId) => ReadonlySet<ThreadId> | null,
) {
  const cache = yield* Persistence.EnvironmentCacheStore;
  const passes = yield* FiberMap.make<EnvironmentId>();
  const recent = new Map<EnvironmentId, Map<ThreadId, number>>();
  const saved = new Set<EnvironmentId>();

  const load = (environmentId: EnvironmentId) =>
    Effect.map(
      lastUses.load(environmentId, LAST_USES_KEY),
      Option.getOrElse((): typeof LastUses.Type => ({ uses: {}, complete: false })),
    );
  const store = (
    environmentId: EnvironmentId,
    uses: ReadonlyMap<string, number>,
    complete: boolean,
  ) => lastUses.save(environmentId, LAST_USES_KEY, { uses: Object.fromEntries(uses), complete });

  /** Tabs share the stored uses, so each adds its own and keeps its open threads recent. */
  const record = Effect.fn("SavedThreadLimit.record")(function* (environmentId: EnvironmentId) {
    const { uses: stored, complete } = yield* load(environmentId);
    const now = yield* Clock.currentTimeMillis;
    const uses = new Map(Object.entries(stored));
    for (const [threadId, usedAt] of recent.get(environmentId) ?? []) uses.set(threadId, usedAt);
    for (const threadId of held(environmentId) ?? []) uses.set(threadId, now);
    recent.delete(environmentId);
    yield* store(environmentId, uses, complete);
    return { uses, complete };
  });

  /** Threads that may have a page from before their uses were kept. */
  const olderThreadIds = (environmentId: EnvironmentId, complete: boolean) => {
    if (cache.listThreadIds !== undefined) return cache.listThreadIds(environmentId);
    if (complete) return Effect.succeed([]);
    return Effect.map(cache.loadShell(environmentId), (shell) =>
      Option.isNone(shell) ? [] : shell.value.threads.map((thread) => thread.id),
    );
  };

  const trim = Effect.fn("SavedThreadLimit.trim")(function* (environmentId: EnvironmentId) {
    const { uses, complete } = yield* record(environmentId);
    for (const threadId of yield* olderThreadIds(environmentId, complete)) {
      if (!uses.has(threadId)) uses.set(threadId, 0);
    }
    // The app can close before the last removal. The next pass goes on from here.
    yield* store(environmentId, uses, true);
    const oldestFirst = Array.from(uses).sort((left, right) => left[1] - right[1]);
    for (const [id] of oldestFirst.slice(0, Math.max(0, uses.size - MAX_SAVED_THREADS))) {
      const threadId = ThreadId.make(id);
      const kept = held(environmentId);
      if (kept === null) return;
      if (kept.has(threadId) || recent.get(environmentId)?.has(threadId)) continue;
      yield* cache.removeThread(environmentId, threadId);
      uses.delete(threadId);
      yield* Effect.sleep("100 millis");
    }
    yield* store(environmentId, uses, true);
  });

  const pass = Effect.fn("SavedThreadLimit.pass")(
    function* (environmentId: EnvironmentId) {
      yield* Effect.sleep("1 second");
      if (held(environmentId) !== null) yield* record(environmentId);
      // Away from the start of the app and from the saves that asked for this. A save during the
      // wait gets the next pass.
      const trims = saved.delete(environmentId);
      yield* Effect.sleep("30 seconds");
      if (held(environmentId) === null) {
        recent.delete(environmentId);
        saved.delete(environmentId);
      } else if (trims) yield* trim(environmentId);
    },
    (effect, environmentId) =>
      effect.pipe(
        Effect.repeat({ while: () => recent.has(environmentId) || saved.has(environmentId) }),
        Effect.catch((error) =>
          Effect.logWarning("Could not limit the saved threads.").pipe(
            Effect.annotateLogs({ environmentId, ...safeErrorLogAttributes(error) }),
          ),
        ),
      ),
  );

  /** Call before a page is saved, and when its thread is opened or left. */
  return Effect.fnUntraced(function* (
    { environmentId, threadId }: ScopedThreadRef,
    use: "save" | "open",
  ) {
    const uses = recent.get(environmentId) ?? new Map<ThreadId, number>();
    recent.set(environmentId, uses.set(threadId, yield* Clock.currentTimeMillis));
    if (use === "save") saved.add(environmentId);
    yield* FiberMap.run(passes, environmentId, pass(environmentId), { onlyIfMissing: true });
  });
});
