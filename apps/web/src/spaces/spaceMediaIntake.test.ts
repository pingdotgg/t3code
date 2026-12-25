import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { SpaceBlockId, SpacePageId } from "@t2code/contracts/spaces";
import type { SpaceImageInsertion } from "@t2code/client-runtime/spaces";
import { describe, expect, it } from "vite-plus/test";
import {
  SpaceMediaIntake,
  type SpaceMediaOwner,
  type SpaceMediaStructure,
  type SpaceMediaView,
} from "./spaceMediaIntake";

const key = { environmentId: EnvironmentId.make("environment"), pageId: SpacePageId.make("page") };
const placed = SpaceBlockId.make("placed");

function harness() {
  const view: SpaceMediaView = { isDestroyed: false };
  const listeners = new Set<() => void>();
  let structure: SpaceMediaStructure = "saving";
  const inserted: SpaceMediaStructure[] = [];
  const { promise: done, resolve } = Promise.withResolvers<void>();
  const insertion: SpaceImageInsertion = {
    key,
    current: () => true,
    state: () => {
      throw new Error("unused");
    },
    complete: () => true,
    plan: () => {
      throw new Error("unused");
    },
    apply: () => undefined,
    persist: async () => undefined,
  };
  const owner: SpaceMediaOwner = {
    add: async () => ({ id: "record" }),
    addReplacement: async () => ({ id: "record" }),
    upload: async () => undefined,
    insert: async () => {
      inserted.push(structure);
      if (structure === "saving") throw new Error("Resolve the current document");
    },
    reselectPlacement: async () => undefined,
    release: async () => {
      resolve();
    },
    getSnapshot: () => ({
      records: [{ id: "record", phase: "ready", placement: { block: { id: placed } } }],
    }),
  };
  const intake = new SpaceMediaIntake<SpaceMediaView>({
    owner,
    key,
    insertion: () => insertion,
    writable: () => true,
    available: () => structure === "ready",
    structure: () => structure,
    onStructureChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    save: async () => undefined,
    dropEmptyParagraph: () => undefined,
  });
  intake.attach(view);
  return {
    intake,
    view,
    inserted,
    done,
    listeners,
    set: (next: SpaceMediaStructure) => {
      structure = next;
      for (const listener of listeners) listener();
    },
  };
}

describe("SpaceMediaIntake", () => {
  it("places a finished upload once the pending save clears", async () => {
    const { intake, inserted, done, listeners, set } = harness();
    intake.add([new File(["x"], "shot.png", { type: "image/png" })]);
    await Promise.resolve();
    await Promise.resolve();
    expect(inserted).toEqual([]);
    set("ready");
    await done;
    expect(inserted).toEqual(["ready"]);
    expect(listeners.size).toBe(0);
  });

  it("stops waiting when the editor detaches", async () => {
    const { intake, view, inserted, listeners } = harness();
    intake.add([new File(["x"], "shot.png", { type: "image/png" })]);
    await Promise.resolve();
    await Promise.resolve();
    intake.detach(view);
    await Promise.resolve();
    await Promise.resolve();
    expect(listeners.size).toBe(0);
    expect(inserted).toEqual([]);
    expect(intake.getSnapshot()).toEqual([]);
  });
});
