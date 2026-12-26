import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as Persistence from "../platform/persistence.ts";
import { makeLimitedThreadCache } from "./savedThreadLimit.ts";

const busy = EnvironmentId.make("busy");
const quiet = EnvironmentId.make("quiet");
const id = (index: number) => ThreadId.make(`t${index}`);
const range = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, index) => id(from + index));

/** One store, as browser tabs share it. Each `open` is the limiter of one tab. */
function setup() {
  const pages = new Map(
    [busy, quiet].map((environmentId) => [environmentId, new Map<ThreadId, number | undefined>()]),
  );
  const state = { connected: true, lists: 0 };
  const shell: Array<{ id: ThreadId; latestRunCompletedAt: DateTime.Utc }> = [];
  const reading = new Set<ThreadId>();
  const store = {
    loadShell: () => Effect.succeedSome({ threads: shell, archivedThreads: [] }),
    saveThread: (
      environmentId: EnvironmentId,
      snapshot: { projection: { thread: { id: ThreadId } } },
    ) =>
      Effect.map(
        Clock.currentTimeMillis,
        (now) => void pages.get(environmentId)!.set(snapshot.projection.thread.id, now),
      ),
    removeThread: (environmentId: EnvironmentId, threadId: ThreadId) =>
      Effect.sync(() => void pages.get(environmentId)!.delete(threadId)),
    listThreads: (environmentId: EnvironmentId) =>
      Effect.sync(() => {
        state.lists += 1;
        return Array.from(pages.get(environmentId)!, ([threadId, savedAt]) => ({
          threadId,
          savedAt,
        }));
      }),
  } as unknown as Persistence.EnvironmentCacheStore["Service"];
  const open = (held: ReadonlySet<ThreadId> = new Set()) =>
    makeLimitedThreadCache({
      unheld: ({ threadId }) => !held.has(threadId),
      connection: () => Effect.succeed(() => state.connected),
    }).pipe(
      Effect.map(
        (cache) => (environmentId: EnvironmentId, threadId: ThreadId) =>
          cache.saveThread(environmentId, { projection: { thread: { id: threadId } } } as never),
      ),
      Effect.provideService(Persistence.EnvironmentCacheStore, store),
      Effect.provideService(Persistence.SavedThreadReaders, {
        hold: () => Effect.void,
        claim: ({ threadId }) => Effect.sync(() => !reading.has(threadId)),
      }),
    );
  return { pages, state, shell, reading, open };
}

describe("makeLimitedThreadCache", () => {
  it.effect("keeps the 200 newest pages of a machine, dating old ones by their thread", () => {
    const { pages, shell, open } = setup();
    return Effect.gen(function* () {
      yield* TestClock.setTime(1_800_000_000_000);
      const save = yield* open(new Set([id(3)]));
      // Stored newest first and without a time, as before the platform kept one.
      for (const threadId of range(0, 260).reverse()) pages.get(busy)!.set(threadId, undefined);
      for (const [index, threadId] of range(0, 260).entries()) {
        shell.push({
          id: threadId,
          latestRunCompletedAt: DateTime.makeUnsafe(1_700_000_000_000 + index),
        });
      }
      for (const threadId of range(0, 250)) pages.get(quiet)!.set(threadId, 1);
      yield* save(busy, id(0));
      yield* TestClock.adjust("12 seconds");
      const midway = pages.get(busy)!.size;
      expect(midway).toBeLessThan(260);
      expect(midway).toBeGreaterThan(200);
      yield* TestClock.adjust("1 minute");
      expect([...pages.get(busy)!.keys()].sort()).toEqual([id(0), id(3), ...range(62, 260)].sort());
      expect(pages.get(quiet)!.size).toBe(250);
    }).pipe(Effect.scoped);
  });

  it.effect("keeps the oldest page while another tab reads it", () => {
    const { pages, reading, open } = setup();
    return Effect.gen(function* () {
      const save = yield* open();
      for (const [index, threadId] of range(0, 230).entries())
        pages.get(busy)!.set(threadId, index);
      reading.add(id(0));
      yield* TestClock.setTime(1_000);
      yield* save(busy, id(229));
      yield* TestClock.adjust("1 minute");
      expect([...pages.get(busy)!.keys()].sort()).toEqual([id(0), ...range(31, 230)].sort());
    }).pipe(Effect.scoped);
  });

  it.effect("keeps every page once the machine goes off, and goes on after a later save", () => {
    const { pages, state, open } = setup();
    return Effect.gen(function* () {
      const save = yield* open();
      for (const [index, threadId] of range(0, 300).entries())
        pages.get(busy)!.set(threadId, index);
      yield* save(busy, id(299));
      yield* TestClock.adjust("12 seconds");
      state.connected = false;
      const left = pages.get(busy)!.size;
      expect(left).toBeGreaterThan(250);
      yield* TestClock.adjust("5 minutes");
      expect(pages.get(busy)!.size).toBe(left);
      state.connected = true;
      yield* save(busy, id(299));
      yield* TestClock.adjust("5 minutes");
      expect(pages.get(busy)!.size).toBe(200);
    }).pipe(Effect.scoped);
  });

  it.effect("lists the pages once, then only when a save adds one past the limit", () => {
    const { pages, state, open } = setup();
    return Effect.gen(function* () {
      const save = yield* open();
      for (const threadId of [...range(0, 200), ...range(0, 200)]) {
        yield* save(busy, threadId);
        yield* TestClock.adjust("1 minute");
      }
      expect(state.lists).toBe(1);
      yield* save(busy, id(200));
      yield* TestClock.adjust("1 minute");
      expect(state.lists).toBe(2);
      expect(pages.get(busy)!.size).toBe(200);
    }).pipe(Effect.scoped);
  });
});
