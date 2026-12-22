import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import * as Persistence from "../platform/persistence.ts";
import * as EnvironmentShells from "./environmentShells.ts";
import { makeLimitedThreadCache } from "./savedThreadLimit.ts";

const busy = EnvironmentId.make("busy");
const quiet = EnvironmentId.make("quiet");
const id = (index: number) => ThreadId.make(`t${index}`);
const range = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, index) => id(from + index));

const shellState = (
  status: EnvironmentShells.EnvironmentShellStatus,
  threads: ReadonlyArray<unknown>,
) =>
  ({
    ...EnvironmentShells.EMPTY_SHELL_STATE,
    status,
    snapshot: Option.some({ threads: [...threads], archivedThreads: [] }),
  }) as unknown as EnvironmentShells.EnvironmentShellState;

function setup(held: ReadonlySet<ThreadId> = new Set()) {
  const saved = new Map([busy, quiet].map((environmentId) => [environmentId, new Set<ThreadId>()]));
  const state = { lists: 0 };
  const rows: Array<{ id: ThreadId; updatedAt: DateTime.Utc; lastVisitedAt?: DateTime.Utc }> = [];
  const store = {
    saveThread: (
      environmentId: EnvironmentId,
      snapshot: { projection: { thread: { id: ThreadId } } },
    ) => Effect.sync(() => void saved.get(environmentId)!.add(snapshot.projection.thread.id)),
    removeThread: (environmentId: EnvironmentId, threadId: ThreadId) =>
      Effect.sync(() => void saved.get(environmentId)!.delete(threadId)),
    listThreadIds: (environmentId: EnvironmentId) =>
      Effect.sync(() => {
        state.lists += 1;
        return Array.from(saved.get(environmentId)!);
      }),
  } as unknown as Persistence.EnvironmentCacheStore["Service"];
  const open = Effect.gen(function* () {
    const shell = yield* SubscriptionRef.make(shellState("live", rows));
    // Each is one client's runtime; the store and the machine's shell are shared.
    const client = makeLimitedThreadCache({ held: ({ threadId }) => held.has(threadId) }).pipe(
      Effect.map(
        (cache) => (environmentId: EnvironmentId, threadId: ThreadId) =>
          cache.saveThread(environmentId, { projection: { thread: { id: threadId } } } as never),
      ),
      Effect.provideService(Persistence.EnvironmentCacheStore, store),
      Effect.provideService(
        EnvironmentShells.EnvironmentShells,
        EnvironmentShells.EnvironmentShells.of({ changes: () => SubscriptionRef.changes(shell) }),
      ),
    );
    return {
      save: yield* client,
      saveInOtherTab: yield* client,
      setStatus: (status: EnvironmentShells.EnvironmentShellStatus) =>
        SubscriptionRef.set(shell, shellState(status, rows)),
    };
  });
  return { saved, state, rows, open };
}

describe("makeLimitedThreadCache", () => {
  it.effect("keeps a machine's 200 most recently used threads, and every one in use", () => {
    const { saved, rows, open } = setup(new Set([id(3)]));
    return Effect.gen(function* () {
      const { save, setStatus } = yield* open;
      // Stored in the opposite order of use; t0 and t1 are not listed, t2 was visited last.
      for (const threadId of range(0, 260).reverse()) saved.get(busy)!.add(threadId);
      for (const [index, threadId] of range(2, 260).entries()) {
        rows.push({ id: threadId, updatedAt: DateTime.makeUnsafe(1_700_000_000_000 + index) });
      }
      rows[0] = { ...rows[0]!, lastVisitedAt: DateTime.makeUnsafe(1_800_000_000_000) };
      for (const threadId of range(0, 250)) saved.get(quiet)!.add(threadId);
      yield* setStatus("live");
      yield* save(busy, id(259));
      yield* TestClock.adjust("2 minutes");
      // t3 is held, so one more than the limit stays.
      expect(Array.from(saved.get(busy)!).sort()).toEqual([id(2), id(3), ...range(61, 260)].sort());
      expect(saved.get(quiet)!.size).toBe(250);
    });
  });

  it.effect("keeps a copy that another tab refreshed while this one trims", () => {
    const { saved, rows, open } = setup();
    return Effect.gen(function* () {
      const { save, saveInOtherTab, setStatus } = yield* open;
      for (const [index, threadId] of range(0, 230).entries()) {
        saved.get(busy)!.add(threadId);
        rows.push({ id: threadId, updatedAt: DateTime.makeUnsafe(1_700_000_000_000 + index) });
      }
      yield* setStatus("live");
      yield* save(busy, id(229));
      yield* TestClock.adjust("30 seconds");
      expect(saved.get(busy)!.has(id(0))).toBe(false);
      // The other tab opens t20, one of the 30 this trim set out to remove, and saves it.
      rows[20] = { ...rows[20]!, lastVisitedAt: DateTime.makeUnsafe(1_800_000_000_000) };
      yield* setStatus("live");
      yield* saveInOtherTab(busy, id(20));
      yield* TestClock.adjust("2 minutes");
      expect(saved.get(busy)!.has(id(20))).toBe(true);
      expect(saved.get(busy)!.size).toBe(200);
    });
  });

  it.effect("removes nothing while the machine is away, and lists only past the limit", () => {
    const { saved, state, open } = setup();
    return Effect.gen(function* () {
      const { save, setStatus } = yield* open;
      for (const threadId of range(0, 230)) saved.get(busy)!.add(threadId);
      yield* setStatus("cached");
      yield* save(busy, id(0));
      yield* TestClock.adjust("2 minutes");
      expect(saved.get(busy)!.size).toBe(230);
      expect(state.lists).toBe(0);

      // The machine goes away after the first removal: the copies left are all it can show.
      yield* setStatus("live");
      yield* save(busy, id(0));
      yield* TestClock.adjust("30 seconds");
      expect(saved.get(busy)!.size).toBe(229);
      yield* setStatus("cached");
      yield* TestClock.adjust("2 minutes");
      expect(saved.get(busy)!.size).toBe(229);

      yield* setStatus("live");
      yield* save(busy, id(230));
      yield* TestClock.adjust("2 minutes");
      expect(saved.get(busy)!.size).toBe(200);
      expect(state.lists).toBe(2);

      // Saves of known threads and the first new ones cost no listing.
      for (const threadId of [...range(100, 110), ...range(300, 319)]) yield* save(busy, threadId);
      yield* TestClock.adjust("2 minutes");
      expect(state.lists).toBe(2);
      yield* save(busy, id(319));
      yield* TestClock.adjust("2 minutes");
      expect(state.lists).toBe(3);
      expect(saved.get(busy)!.size).toBe(200);
    });
  });
});
