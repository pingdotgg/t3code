import { ComposerContextId } from "@t3tools/contracts/composerContext";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { RunId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  makeQueuedRunEditStore,
  makeQueuedRunsAtom,
  queuedEditAddition,
  resolveQueuedEditExit,
  type QueuedRunStatus,
} from "./queuedRunEdit.ts";

const RUN = RunId.make("run-1");
const queued = (status = "queued", editHoldId?: string): ReadonlyArray<QueuedRunStatus> => [
  { id: RUN, status, ...(editHoldId === undefined ? {} : { editHoldId }) },
];

function setup(initialRuns: ReadonlyArray<QueuedRunStatus> | null = queued()) {
  const registry = AtomRegistry.make();
  const runs = Atom.make<ReadonlyArray<QueuedRunStatus> | null>(initialRuns);
  let holdCount = 0;
  const store = makeQueuedRunEditStore<{ readonly runId: RunId; readonly text: string }>({
    registry,
    label: "test-queued-run-edits",
    createHoldId: () => `hold-${++holdCount}`,
  });
  const holds: string[] = [];
  const arrives = { current: true };
  const sentOriginals: boolean[] = [];
  const exits: Array<{ threadKey: string; text: string }> = [];
  const begin = (runId = RUN) =>
    store.begin(
      "env:thread",
      { runId, text: "draft" },
      {
        runs,
        setHold: async (holdId, held) => {
          holds.push(`${held ? "hold" : "release"} ${runId} ${holdId}`);
          return arrives.current;
        },
        onRunLeftQueue: (threadKey, edit, originalSent) => {
          exits.push({ threadKey, text: edit.text });
          sentOriginals.push(originalSent);
        },
      },
    );
  return { registry, runs, store, exits, holds, arrives, sentOriginals, begin };
}

describe("resolveQueuedEditExit", () => {
  it("keeps a changed edit only when the thread draft can take it", () => {
    expect(resolveQueuedEditExit({ editChanged: true, fitsThreadDraft: true })).toBe("kept");
    expect(resolveQueuedEditExit({ editChanged: true, fitsThreadDraft: false })).toBe("discarded");
  });
});

describe("queuedEditAddition", () => {
  it.each([
    ["Fix the bug", "Fix the bug and add a test", "and add a test"],
    ["Fix the bug", "Fix the bug.\n\nThen bump the version ", "Then bump the version"],
    ["Fix the bug", "Fix the bug ", ""],
    ["Fix the bug", "Fix the bugs", null],
    ["Deploy", "Do not deploy", null],
    ["Deploy", "Only then Deploy", null],
    ["", "New text", null],
  ])("of %j edited to %j is %j", (original, edited, addition) => {
    expect(queuedEditAddition(original, edited)).toBe(addition);
  });
});

it("keeps an edit whole when it removed an attachment that was sent", () => {
  const contextId = ComposerContextId.make("image-shot");
  const chip = formatComposerContextReference({ contextId, kind: "image", label: "shot.png" });
  const sent = new Set([contextId]);
  expect(queuedEditAddition(`Fix ${chip} this`, "Fix this", sent)).toBeNull();
  expect(queuedEditAddition(`Fix this ${chip}`, `Fix this ${chip} and that`, sent)).toBe(
    "and that",
  );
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

  it.each([
    ["starting", true],
    ["cancelled", false],
    ["failed", false],
  ])("tells a sent message from a removed one (%s)", (status, sent) => {
    const { registry, runs, sentOriginals, begin } = setup();
    begin();
    registry.set(runs, queued(status));
    expect(sentOriginals).toEqual([sent]);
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
  it("asks for the hold once and takes it back when a dropped connection released it", () => {
    const { registry, runs, store, holds, begin } = setup();
    begin();
    registry.set(runs, queued());
    // A server without holds, or one that refused, never shows one and is not asked again.
    expect(holds).toEqual(["hold run-1 hold-1"]);
    registry.set(runs, queued("queued", "hold-1"));
    registry.set(runs, queued());
    expect(holds.slice(1)).toEqual(["hold run-1 hold-1"]);
    store.end("env:thread");
    expect(holds.slice(2)).toEqual(["release run-1 hold-1"]);
  });

  it("asks again when it was refused or never reached the server", async () => {
    vi.useFakeTimers();
    try {
      const { registry, runs, holds, arrives, begin } = setup();
      arrives.current = false;
      begin();
      arrives.current = true;
      await vi.advanceTimersByTimeAsync(2_000);
      expect(holds).toEqual(["hold run-1 hold-1", "hold run-1 hold-1"]);
      registry.set(runs, queued("queued", "hold-1"));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(holds).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases again when Cancel failed to, until the message is no longer held", async () => {
    vi.useFakeTimers();
    try {
      const { registry, runs, store, holds, arrives, begin } = setup();
      registry.mount(runs);
      begin();
      registry.set(runs, queued("queued", "hold-1"));
      arrives.current = false;
      store.end("env:thread");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(holds.slice(1)).toEqual(["release run-1 hold-1", "release run-1 hold-1"]);
      registry.set(runs, queued());
      await vi.advanceTimersByTimeAsync(10_000);
      expect(holds).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for another device's hold to end instead of competing for it", () => {
    const { registry, runs, store, holds, begin } = setup(queued("queued", "other"));
    begin();
    store.end("env:thread");
    expect(holds).toEqual([]);
    begin();
    registry.set(runs, queued());
    expect(holds).toEqual(["hold run-1 hold-2"]);
  });

  it("holds the next message before releasing the one it replaces", () => {
    const next = RunId.make("run-2");
    const { holds, begin } = setup([...queued(), { id: next, status: "queued" }]);
    begin();
    begin(next);
    expect(holds).toEqual(["hold run-1 hold-1", "hold run-2 hold-2", "release run-1 hold-1"]);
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
      createHoldId: () => "hold",
    });
    const exits: Array<string> = [];
    store.begin(
      "env:thread",
      { runId: RUN },
      { runs, setHold: async () => true, onRunLeftQueue: (key) => exits.push(key) },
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
