import { RunId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  makeQueuedRunEditStore,
  makeQueuedRunsAtom,
  resolveQueuedEditExit,
  type QueuedRunStatus,
  type QueuedRunEditHold,
  type QueuedRunEditHoldAnswer,
} from "./queuedRunEdit.ts";

const RUN = RunId.make("run-1");
const queued = (status = "queued", editHoldId?: string): ReadonlyArray<QueuedRunStatus> => [
  { id: RUN, status, ...(editHoldId === undefined ? {} : { editHoldId }) },
];

function setup(initialRuns: ReadonlyArray<QueuedRunStatus> | null = queued()) {
  const registry = AtomRegistry.make();
  const runs = Atom.make<ReadonlyArray<QueuedRunStatus> | null>(initialRuns);
  const sessionGeneration = Atom.make(1);
  const store = makeQueuedRunEditStore<{ readonly runId: RunId; readonly text: string }>({
    registry,
    label: "test-queued-run-edits",
    createClientId: () => "me",
  });
  const holds: string[] = [];
  const answer: { current: QueuedRunEditHoldAnswer | Promise<QueuedRunEditHoldAnswer> } = {
    current: "accepted",
  };
  const exits: Array<{ threadKey: string; text: string }> = [];
  const open = async (runId = RUN) => {
    const hold = await store.acquireHold("env:thread", runId, {
      sessionGeneration,
      set: async (holdId, held) => {
        holds.push(`${held ? "hold" : "release"} ${runId} ${holdId}`);
        return answer.current;
      },
    });
    if (typeof hold === "string") return hold;
    return begin(runId, hold);
  };
  const begin = (runId = RUN, hold: QueuedRunEditHold | null = null) =>
    store.begin(
      "env:thread",
      { runId, text: "draft" },
      {
        runs,
        hold,
        onRunLeftQueue: (threadKey, edit) => exits.push({ threadKey, text: edit.text }),
      },
    );
  return { registry, runs, sessionGeneration, store, exits, holds, answer, begin, open };
}

describe("resolveQueuedEditExit", () => {
  it("keeps a changed edit only when the thread draft can take it", () => {
    expect(resolveQueuedEditExit({ editChanged: true, fitsThreadDraft: true })).toBe("kept");
    expect(resolveQueuedEditExit({ editChanged: true, fitsThreadDraft: false })).toBe("discarded");
  });
});

describe("makeQueuedRunEditStore", () => {
  it("fires once when the edited run leaves the queue, with the latest edit", () => {
    const { registry, runs, store, exits, begin } = setup();
    begin();
    store.update("env:thread", (edit) => ({ ...edit, text: "changed" }));
    registry.set(runs, queued());
    expect(exits).toEqual([]);
    registry.set(runs, queued("running"));
    registry.set(runs, []);
    expect(exits).toEqual([{ threadKey: "env:thread", text: "changed" }]);
  });

  it("waits while the runs are unknown and treats a vanished run as left", () => {
    const { registry, runs, exits, begin } = setup(null);
    begin();
    expect(exits).toEqual([]);
    registry.set(runs, []);
    expect(exits).toHaveLength(1);
  });

  it("stops watching when the edit ends", () => {
    const { registry, runs, store, exits, begin } = setup();
    begin();
    store.end("env:thread");
    registry.set(runs, []);
    expect(exits).toEqual([]);
    expect(store.get("env:thread")).toBeNull();
  });

  it("holds the exit during a save and replays it when the save fails", () => {
    const { registry, runs, store, exits, begin } = setup();
    begin();
    const finishSave = store.startSave("env:thread");
    registry.set(runs, []);
    expect(exits).toEqual([]);
    expect(finishSave?.(false)).toBe(false);
    expect(exits).toHaveLength(1);
  });

  it("reports the edit still open when a save fails while its run is queued", () => {
    const { store, exits, begin } = setup();
    begin();
    const finishSave = store.startSave("env:thread");
    expect(finishSave?.(false)).toBe(true);
    expect(exits).toEqual([]);
    expect(store.get("env:thread")).toEqual({ runId: RUN, text: "draft" });
  });

  it("allows one save at a time and ends the edit when it succeeds", () => {
    const { registry, store, begin } = setup();
    begin();
    const finishSave = store.startSave("env:thread");
    expect(registry.get(store.savingAtom)).toEqual({ "env:thread": true });
    expect(store.startSave("env:thread")).toBeNull();
    expect(finishSave?.(true)).toBe(true);
    expect(store.get("env:thread")).toBeNull();
    expect(registry.get(store.savingAtom)).toEqual({});
  });
});

describe("the hold on an edited message", () => {
  it("opens the edit only once the server holds the message", async () => {
    const { store, answer, open } = setup();
    const accepted = Promise.withResolvers<QueuedRunEditHoldAnswer>();
    answer.current = accepted.promise;
    const opening = open();
    expect(await open()).toBe("busy");
    expect(store.get("env:thread")).toBeNull();
    accepted.resolve("accepted");
    expect(await opening).toBe(true);
    expect(store.get("env:thread")).not.toBeNull();
  });

  it.each(["refused", "unreachable"] as const)(
    "does not open an edit when the hold is %s",
    async (result) => {
      const { store, answer, open } = setup();
      answer.current = result;
      expect(await open()).toBe(result);
      expect(store.get("env:thread")).toBeNull();
      // The next try is not held up by the failed one.
      answer.current = "accepted";
      expect(await open()).toBe(true);
    },
  );

  it("claims the hold again over a new connection", async () => {
    const { registry, runs, sessionGeneration, store, holds, open } = setup();
    await open();
    registry.set(runs, queued("queued", "me:1"));
    registry.set(sessionGeneration, 2);
    expect(holds).toEqual(["hold run-1 me:1", "hold run-1 me:1"]);
    store.end("env:thread");
    expect(holds.slice(2)).toEqual(["release run-1 me:1"]);
    registry.set(sessionGeneration, 3);
    expect(holds).toHaveLength(3);
  });

  it("ends the edit, without taking the hold back, when Send now overrode it", async () => {
    const { registry, runs, sessionGeneration, store, exits, holds, open } = setup();
    await open();
    registry.set(runs, queued("queued", "me:1"));
    registry.set(runs, [{ id: RUN, status: "queued", overriddenEditHoldId: "me:1" }]);
    expect(store.get("env:thread")).toBeNull();
    expect(exits).toEqual([{ threadKey: "env:thread", text: "draft" }]);
    registry.set(sessionGeneration, 2);
    expect(holds).toEqual(["hold run-1 me:1", "release run-1 me:1"]);
    // The message can be opened again with a hold of its own.
    expect(await open()).toBe(true);
  });

  it("releases a claim that can land after the save it raced", async () => {
    const { registry, sessionGeneration, store, holds, open } = setup();
    await open();
    registry.set(sessionGeneration, 2);
    store.startSave("env:thread")!(true);
    await vi.waitFor(() => expect(holds.at(-1)).toBe("release run-1 me:1"));
  });

  it("releases again when Cancel failed to, until the message is no longer held", async () => {
    vi.useFakeTimers();
    try {
      const { registry, runs, store, holds, answer, open } = setup();
      registry.mount(runs);
      await open();
      registry.set(runs, queued("queued", "me:1"));
      answer.current = "unreachable";
      store.end("env:thread");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(holds.slice(1)).toEqual(["release run-1 me:1", "release run-1 me:1"]);
      registry.set(runs, queued());
      await vi.advanceTimersByTimeAsync(10_000);
      expect(holds).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds the next message before releasing the one it replaces", async () => {
    const next = RunId.make("run-2");
    const { holds, open } = setup([...queued(), { id: next, status: "queued" }]);
    await open();
    await open(next);
    expect(holds).toEqual(["hold run-1 me:1", "hold run-2 me:2", "release run-1 me:1"]);
  });
});

describe("makeQueuedRunsAtom", () => {
  const thread = (overrides: { archivedAt?: string | null; deletedAt?: string | null } = {}) => ({
    id: "thread-1",
    archivedAt: null,
    deletedAt: null,
    ...overrides,
  });

  function setupWatched() {
    const registry = AtomRegistry.make();
    const snapshot = Atom.make<{ threads: ReadonlyArray<ReturnType<typeof thread>> } | null>({
      threads: [thread()],
    });
    let detailReads = 0;
    const detailStatus = Atom.make("live");
    const detail = Atom.make<ReadonlyArray<QueuedRunStatus> | null>(queued());
    const runs = makeQueuedRunsAtom({
      threadId: "thread-1",
      snapshot,
      detailStatus,
      runs: Atom.make((get) => {
        detailReads += 1;
        return get(detail);
      }),
    });
    const store = makeQueuedRunEditStore<{ readonly runId: RunId }>({
      registry,
      label: "test-queued-run-edits",
      createClientId: () => "me",
    });
    const exits: Array<string> = [];
    store.begin(
      "env:thread",
      { runId: RUN },
      { runs, hold: null, onRunLeftQueue: (key) => exits.push(key) },
    );
    return {
      registry,
      snapshot,
      detailStatus,
      detail,
      store,
      exits,
      detailReads: () => detailReads,
    };
  }

  it("waits while the thread detail is unknown", () => {
    const { registry, snapshot, detail, exits } = setupWatched();
    registry.set(snapshot, null);
    registry.set(detail, null);
    expect(exits).toEqual([]);
    registry.set(detail, []);
    expect(exits).toEqual(["env:thread"]);
  });
});
