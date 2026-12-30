import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProjectReadFileResult } from "@t3tools/contracts/project";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const registryTasks = vi.hoisted(() => new Set<() => void>());

vi.mock("~/rpc/atomRegistry", async () => {
  const { AtomRegistry } = await import("effect/reactivity");
  return {
    appAtomRegistry: AtomRegistry.make({
      scheduleTask: (task) => {
        registryTasks.add(task);
        return () => {
          registryTasks.delete(task);
        };
      },
    }),
  };
});
import { clearEnvironmentFileDrafts } from "./environmentFileDrafts";
import {
  clearProjectFileQueryData,
  confirmProjectFileQueryData,
  getOptimisticProjectFileQueryData,
  getUnsavedProjectFile,
  resolveProjectFileQueryData,
  restoreUnsavedProjectFiles,
  setProjectFileQueryData,
  storeUnsavedProjectFiles,
  updateUnsavedProjectFile,
} from "./projectFilesQueryState";

const environmentId = EnvironmentId.make("environment-project-files-query-test");

function drainRegistryTasks(): void {
  while (registryTasks.size > 0) {
    const tasks = [...registryTasks];
    registryTasks.clear();
    for (const task of tasks) task();
  }
}

function memoryStorage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    key: (index) => [...items.keys()][index] ?? null,
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
    clear: () => items.clear(),
  };
}

describe("project files queries", () => {
  afterEach(() => {
    clearProjectFileQueryData(environmentId, "/repo", "convex.json");
    drainRegistryTasks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("brings unsaved text back after the page closed, with its open question", () => {
    vi.stubGlobal("window", {});
    const storage = memoryStorage();
    const draft = () => getUnsavedProjectFile(environmentId, "/repo", "convex.json");
    setProjectFileQueryData(environmentId, "/repo", "convex.json", "mine", "read");
    updateUnsavedProjectFile(environmentId, "/repo", "convex.json", { changedOnDisk: true });
    storeUnsavedProjectFiles(storage, () => null);
    clearProjectFileQueryData(environmentId, "/repo", "convex.json");
    expect(draft()).toBeNull();

    restoreUnsavedProjectFiles(storage);
    expect(draft()).toMatchObject({
      data: { contents: "mine" },
      changedOnDisk: true,
      // The closing page's last save may have arrived, so its own text is not a foreign change.
      replaces: [fileContentRevision("read"), fileContentRevision("mine")],
    });
    // Saved text must not come back from an old copy.
    expect(storage.length).toBe(0);

    // A decision to overwrite is not asked for again unless its save turns out not to have landed.
    updateUnsavedProjectFile(environmentId, "/repo", "convex.json", { replaces: null });
    storeUnsavedProjectFiles(storage, () => null);
    restoreUnsavedProjectFiles(storage);
    expect(draft()).toMatchObject({
      changedOnDisk: false,
      replaces: [fileContentRevision("mine")],
    });

    storeUnsavedProjectFiles(storage, () => null);
    clearEnvironmentFileDrafts(environmentId, storage);
    expect(draft()).toBeNull();
    expect(storage.length).toBe(0);
  });

  it.each([
    { name: "newer text", latest: "newer" },
    { name: "an edit taken back", latest: "read" },
  ])("keeps $name typed while an older save is on its way", ({ latest }) => {
    vi.stubGlobal("window", {});
    const storage = memoryStorage();
    const edit = (contents: string) =>
      setProjectFileQueryData(environmentId, "/repo", "convex.json", contents, "read");
    edit("older");
    edit(latest);
    storeUnsavedProjectFiles(storage, () => "older");
    clearProjectFileQueryData(environmentId, "/repo", "convex.json");

    restoreUnsavedProjectFiles(storage);
    const draft = getUnsavedProjectFile(environmentId, "/repo", "convex.json");
    expect(draft?.data.contents).toBe(latest);
    // Whether or not the older save landed, the restored draft may replace what is on disk.
    expect(draft?.replaces).toEqual(
      expect.arrayContaining([fileContentRevision("read"), fileContentRevision("older")]),
    );
  });

  it("keeps the latest optimistic draft when an older write finishes", () => {
    vi.stubGlobal("window", {});
    const initial = {
      relativePath: "convex.json",
      contents: '{"nodeVersion":"20"}',
      byteLength: 20,
      truncated: false,
    } satisfies ProjectReadFileResult;
    const older = '{"nodeVersion":"220"}';
    const latest = '{"nodeVersion":"22"}';
    setProjectFileQueryData(environmentId, "/repo", "convex.json", older, initial.contents);
    setProjectFileQueryData(environmentId, "/repo", "convex.json", latest, older);
    // Nothing is saved yet, so a save still replaces the text that was read.
    expect(getUnsavedProjectFile(environmentId, "/repo", "convex.json")?.replaces).toEqual([
      fileContentRevision(initial.contents),
    ]);

    expect(getOptimisticProjectFileQueryData(environmentId, "/repo", "convex.json")?.contents).toBe(
      '{"nodeVersion":"22"}',
    );

    expect(
      confirmProjectFileQueryData(environmentId, "/repo", "convex.json", '{"nodeVersion":"220"}'),
    ).toBe(false);
    expect(getUnsavedProjectFile(environmentId, "/repo", "convex.json")?.replaces).toEqual([
      fileContentRevision(older),
    ]);

    expect(resolveProjectFileQueryData(environmentId, "/repo", "convex.json", initial)).toEqual({
      relativePath: "convex.json",
      contents: '{"nodeVersion":"22"}',
      byteLength: 20,
      truncated: false,
    });

    expect(
      confirmProjectFileQueryData(environmentId, "/repo", "convex.json", '{"nodeVersion":"22"}'),
    ).toBe(true);
    drainRegistryTasks();
    // With no preview open, the saved overlay stays after its unsaved mount is released.
    expect(getOptimisticProjectFileQueryData(environmentId, "/repo", "convex.json")?.contents).toBe(
      '{"nodeVersion":"22"}',
    );
  });
});
