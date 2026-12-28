import { RunId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import {
  applyQueuedRunEditModelPick,
  makeQueuedRunEditStore,
  makeQueuedRunsAtom,
  queuedRunEditModelChanged,
  queuedRunEditModelForSave,
  resolveQueuedEditExit,
  type QueuedRunStatus,
} from "./queuedRunEdit.ts";

const RUN = RunId.make("run-1");
const ORIGINAL_MODEL = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" } as const;
const NEXT_MODEL = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" } as const;
const queued = (status = "queued"): ReadonlyArray<QueuedRunStatus> => [{ id: RUN, status }];

function setup(initialRuns: ReadonlyArray<QueuedRunStatus> | null = queued()) {
  const registry = AtomRegistry.make();
  const runs = Atom.make<ReadonlyArray<QueuedRunStatus> | null>(initialRuns);
  const store = makeQueuedRunEditStore<{ readonly runId: RunId; readonly text: string }>({
    registry,
    label: "test-queued-run-edits",
  });
  const exits: Array<{ threadKey: string; text: string }> = [];
  const begin = () =>
    store.begin(
      "env:thread",
      { runId: RUN, text: "draft" },
      { runs, onRunLeftQueue: (threadKey, edit) => exits.push({ threadKey, text: edit.text }) },
    );
  return { registry, runs, store, exits, begin };
}

describe("resolveQueuedEditExit", () => {
  it("keeps a changed edit only when the thread draft is empty", () => {
    expect(resolveQueuedEditExit({ editChanged: true, threadDraftEmpty: true })).toBe("kept");
    expect(resolveQueuedEditExit({ editChanged: true, threadDraftEmpty: false })).toBe("discarded");
  });
});

describe("queued run edit model picks", () => {
  it.each([true, false])(
    "makes a %s edit pick explicit and edit-local",
    (followsThreadSelection) => {
      const edit = {
        runId: RUN,
        modelSelection: ORIGINAL_MODEL,
        originalModelSelection: ORIGINAL_MODEL,
        followsThreadSelection,
        originalFollowsThreadSelection: followsThreadSelection,
      };

      const picked = applyQueuedRunEditModelPick(edit, NEXT_MODEL);

      expect(picked.modelSelection).toEqual(NEXT_MODEL);
      expect(picked.followsThreadSelection).toBe(false);
      expect(queuedRunEditModelChanged(picked)).toBe(true);
      expect(queuedRunEditModelForSave(picked)).toEqual(NEXT_MODEL);
    },
  );

  it("does not pin an inherited model when an edit is saved or cancelled unchanged", () => {
    const edit = {
      runId: RUN,
      modelSelection: ORIGINAL_MODEL,
      originalModelSelection: ORIGINAL_MODEL,
      followsThreadSelection: true,
      originalFollowsThreadSelection: true,
    };

    expect(queuedRunEditModelChanged(edit)).toBe(false);
    expect(queuedRunEditModelForSave(edit)).toBeUndefined();
  });

  it("counts an inherited edit becoming explicit even when the model is unchanged", () => {
    const edit = {
      modelSelection: ORIGINAL_MODEL,
      originalModelSelection: ORIGINAL_MODEL,
      followsThreadSelection: false,
      originalFollowsThreadSelection: true,
    };

    expect(queuedRunEditModelChanged(edit)).toBe(true);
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

  it("does not apply another edit update while a save is in flight", () => {
    const { store, begin } = setup();
    begin();
    const finishSave = store.startSave("env:thread");

    store.update("env:thread", (edit) => ({ ...edit, text: "ignored" }));

    expect(store.get("env:thread")).toEqual({ runId: RUN, text: "draft" });
    expect(finishSave?.(false)).toBe(true);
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
    });
    const exits: Array<string> = [];
    store.begin("env:thread", { runId: RUN }, { runs, onRunLeftQueue: (key) => exits.push(key) });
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
