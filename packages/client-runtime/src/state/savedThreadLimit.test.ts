import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as Persistence from "../platform/persistence.ts";
import { EnvironmentQueryStore } from "./queryPersistence.ts";
import { makeSavedThreadLimit } from "./savedThreadLimit.ts";

const busy = EnvironmentId.make("busy");
const quiet = EnvironmentId.make("quiet");
const id = (index: number) => ThreadId.make(`t${index}`);
const range = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, index) => id(from + index));

function setup() {
  const pages = new Map([busy, quiet].map((environmentId) => [environmentId, new Set<ThreadId>()]));
  const uses = new Map<string, string>();
  const held = new Set<ThreadId>();
  const state = { connected: true };
  const shell: {
    current?: { threads: ReadonlyArray<object>; archivedThreads: ReadonlyArray<object> };
  } = {};
  const cache = {
    removeThread: (environmentId: EnvironmentId, threadId: ThreadId) =>
      Effect.sync(() => void pages.get(environmentId)!.delete(threadId)),
    listThreadIds: (environmentId: EnvironmentId) =>
      Effect.sync(() => [...pages.get(environmentId)!]),
    loadShell: () => Effect.sync(() => Option.fromUndefinedOr(shell.current)),
  } as unknown as Persistence.EnvironmentCacheStore["Service"];
  const store = {
    load: (environmentId: EnvironmentId, key: string) =>
      Effect.sync(() => Option.fromUndefinedOr(uses.get(`${environmentId} ${key}`))),
    save: (environmentId: EnvironmentId, key: string, payload: string) =>
      Effect.sync(() => void uses.set(`${environmentId} ${key}`, payload)),
  };
  const make = makeSavedThreadLimit({
    held: (environmentId) => (environmentId === busy ? held : new Set()),
    connection: () => Effect.succeed(() => state.connected),
  }).pipe(Effect.provideService(Persistence.EnvironmentCacheStore, cache));
  return {
    pages,
    uses,
    held,
    state,
    shell,
    make,
    provide: Effect.provideService(EnvironmentQueryStore, store),
  };
}

describe("makeSavedThreadLimit", () => {
  it.effect("keeps each machine's 200 newest, in small steps, and never an open one", () => {
    const { pages, held, make, provide } = setup();
    return Effect.gen(function* () {
      yield* TestClock.setTime(1_800_000_000_000);
      const use = yield* make;
      for (const threadId of range(0, 50)) pages.get(quiet)!.add(threadId);
      for (const threadId of range(0, 260)) {
        yield* use({ environmentId: busy, threadId }, "save");
        pages.get(busy)!.add(threadId);
        yield* TestClock.adjust("10 millis");
      }
      held.add(id(3));
      yield* TestClock.adjust("27 seconds");
      expect(pages.get(busy)!.size).toBe(260);
      yield* TestClock.adjust("3 seconds");
      const midway = pages.get(busy)!.size;
      expect(midway).toBeLessThan(260);
      expect(midway).toBeGreaterThan(200);
      yield* TestClock.adjust("1 minute");
      expect([...pages.get(busy)!].sort()).toEqual([id(3), ...range(61, 260)].sort());
      expect(pages.get(quiet)!.size).toBe(50);
    }).pipe(Effect.scoped, provide);
  });

  it.effect("keeps a page that another tab opened during the pass, and that tab's record", () => {
    const { pages, uses, make, provide } = setup();
    return Effect.gen(function* () {
      yield* TestClock.setTime(1_800_000_000_000);
      const use = yield* make;
      const useInOtherTab = yield* make;
      for (const threadId of range(1000, 1300)) pages.get(busy)!.add(threadId);
      pages.get(busy)!.add(id(1));
      yield* use({ environmentId: busy, threadId: id(1) }, "save");
      yield* TestClock.adjust("32 seconds");
      const opened = id(1090);
      expect(pages.get(busy)!.size).toBeGreaterThan(250);
      yield* useInOtherTab({ environmentId: busy, threadId: opened }, "open");
      yield* TestClock.adjust("5 minutes");
      expect(pages.get(busy)!.size).toBe(200);
      expect(pages.get(busy)!.has(opened)).toBe(true);
      expect([...uses.values()].join()).toMatch(/"t1090":18000000\d+/);
    }).pipe(Effect.scoped, provide);
  });

  it.effect(
    "stops removing pages once the machine goes off, and goes on after its next save",
    () => {
      const { pages, state, make, provide } = setup();
      return Effect.gen(function* () {
        yield* TestClock.setTime(1_800_000_000_000);
        const use = yield* make;
        for (const threadId of range(0, 300)) pages.get(busy)!.add(threadId);
        yield* use({ environmentId: busy, threadId: id(299) }, "save");
        yield* TestClock.adjust("32 seconds");
        state.connected = false;
        const left = pages.get(busy)!.size;
        expect(left).toBeGreaterThan(250);
        yield* TestClock.adjust("5 minutes");
        expect(pages.get(busy)!.size).toBeGreaterThanOrEqual(left - 1);
        state.connected = true;
        yield* use({ environmentId: busy, threadId: id(299) }, "save");
        yield* TestClock.adjust("5 minutes");
        expect(pages.get(busy)!.size).toBe(200);
      }).pipe(Effect.scoped, provide);
    },
  );

  it.effect("keeps every page of a machine that is off when one of them is opened", () => {
    const { pages, uses, make, provide } = setup();
    return Effect.gen(function* () {
      yield* TestClock.setTime(1_800_000_000_000);
      const use = yield* make;
      for (const threadId of range(0, 750)) pages.get(quiet)!.add(threadId);
      yield* use({ environmentId: quiet, threadId: id(5) }, "open");
      yield* TestClock.adjust("5 minutes");
      expect(pages.get(quiet)!.size).toBe(750);
      expect([...uses.values()].join()).toContain('"t5":1800000000000');
      // Once it is back and saves a page, the one opened meanwhile stays.
      yield* use({ environmentId: quiet, threadId: id(9000) }, "save");
      pages.get(quiet)!.add(id(9000));
      yield* TestClock.adjust("5 minutes");
      expect(pages.get(quiet)!.size).toBe(200);
      expect(pages.get(quiet)!.has(id(5))).toBe(true);
    }).pipe(Effect.scoped, provide);
  });

  it.effect("goes by the last activity of their threads when no page has a recorded use", () => {
    const { pages, shell, make, provide } = setup();
    return Effect.gen(function* () {
      yield* TestClock.setTime(1_800_000_000_000);
      const at = (day: number) => DateTime.makeUnsafe(1_700_000_000_000 + day * 86_400_000);
      // Listed newest first. 10 more pages belong to threads the list no longer has.
      for (const threadId of range(0, 230).reverse()) pages.get(busy)!.add(threadId);
      for (const threadId of range(900, 910)) pages.get(busy)!.add(threadId);
      const threads = range(0, 230).map((id, day) =>
        // An old thread that was opened lately counts as used then.
        day === 2
          ? { id, latestRunCompletedAt: at(day), lastVisitedAt: at(300) }
          : { id, latestRunCompletedAt: at(day), lastVisitedAt: null },
      );
      const neverSaved = range(10_000, 15_000).map((id) => ({ id, latestRunCompletedAt: at(400) }));
      shell.current = { threads: [...neverSaved, ...threads], archivedThreads: [] };
      const use = yield* make;
      yield* use({ environmentId: busy, threadId: id(229) }, "save");
      yield* TestClock.adjust("5 minutes");
      const kept = [id(2), ...range(31, 230)];
      expect([...pages.get(busy)!].sort()).toEqual(kept.sort());
    }).pipe(Effect.scoped, provide);
  });
});
