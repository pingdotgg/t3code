import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const fsHarness = vi.hoisted(() => {
  const files = new Map<string, string>();
  let readGate: Promise<void> | null = null;
  let writeGate: Promise<void> | null = null;
  let writeError: Error | null = null;
  const writes: Array<string> = [];

  class MockDirectory {
    readonly path: string;
    constructor(parent: string | { readonly path?: string }, name: string) {
      const base = typeof parent === "string" ? parent : (parent.path ?? "");
      this.path = `${base}/${name}`;
    }
    create() {}
  }

  class MockFile {
    readonly parentDirectory: MockDirectory;
    readonly name: string;
    constructor(parent: MockDirectory, name: string) {
      this.parentDirectory = parent;
      this.name = name;
    }
    get fullPath() {
      return `${this.parentDirectory.path}/${this.name}`;
    }
    get exists() {
      return files.has(this.fullPath);
    }
    create() {}
    delete() {
      files.delete(this.fullPath);
    }
    async text() {
      if (readGate !== null) await readGate;
      return files.get(this.fullPath) ?? "";
    }
    async write(contents: string) {
      if (writeGate !== null) await writeGate;
      if (writeError !== null) throw writeError;
      files.set(this.fullPath, contents);
    }
    moveSync(target: MockFile) {
      const data = files.get(this.fullPath) ?? "";
      files.delete(this.fullPath);
      files.set(target.fullPath, data);
      writes.push(data);
    }
  }

  return {
    files,
    writes,
    Directory: MockDirectory,
    File: MockFile,
    setReadGate(gate: Promise<void> | null) {
      readGate = gate;
    },
    setWriteGate(gate: Promise<void> | null) {
      writeGate = gate;
    },
    setWriteError(error: Error | null) {
      writeError = error;
    },
    reset() {
      files.clear();
      writes.length = 0;
      readGate = null;
      writeGate = null;
      writeError = null;
    },
  };
});

vi.mock("expo-file-system", () => ({
  Directory: fsHarness.Directory,
  File: fsHarness.File,
  Paths: { document: "/documents" },
}));

import {
  chooserClassicThread,
  clearClassicDraft,
  commitAllocatedClassicDraft,
  ensureClassicDraftsLoaded,
  readClassicDraft,
  resetClassicDraftStoreForTests,
  setClassicDraft,
  setClassicDraftDurable,
  waitForClassicDraftsLoaded,
} from "./classicDraftStore";

describe("classicDraftStore persistence and route handoff", () => {
  beforeEach(() => {
    fsHarness.reset();
    resetClassicDraftStoreForTests();
  });

  afterEach(() => {
    fsHarness.reset();
    resetClassicDraftStoreForTests();
  });

  it("persists both true and false across cold-start rehydration", async () => {
    await setClassicDraftDurable("new-task:classic-1", true);
    expect(readClassicDraft("new-task:classic-1")).toBe(true);

    // Simulate cold start with the same persisted disk file.
    resetClassicDraftStoreForTests();
    expect(readClassicDraft("new-task:classic-1")).toBe(false);
    await waitForClassicDraftsLoaded();
    expect(readClassicDraft("new-task:classic-1")).toBe(true);

    // Clearing to false persists removal to disk too.
    await setClassicDraftDurable("new-task:classic-1", false);
    resetClassicDraftStoreForTests();
    await waitForClassicDraftsLoaded();
    expect(readClassicDraft("new-task:classic-1")).toBe(false);
  });

  it("preserves in-memory writes made before initial hydration completes", async () => {
    fsHarness.files.set(
      "/documents/composer-drafts/classic-drafts.json",
      JSON.stringify({ schemaVersion: 1, classicDraftKeys: ["new-task:old", "new-task:cleared"] }),
    );
    const gate = Promise.withResolvers<void>();
    fsHarness.setReadGate(gate.promise);

    ensureClassicDraftsLoaded();
    setClassicDraft("new-task:fresh", true);
    setClassicDraft("new-task:cleared", false);

    gate.resolve();
    await waitForClassicDraftsLoaded();

    expect(readClassicDraft("new-task:old")).toBe(true);
    expect(readClassicDraft("new-task:fresh")).toBe(true);
    expect(readClassicDraft("new-task:cleared")).toBe(false);
  });

  it("keeps atom unchanged when setClassicDraftDurable fails to persist so retry writes to disk (#585)", async () => {
    await waitForClassicDraftsLoaded();
    fsHarness.setWriteError(new Error("disk full"));

    await expect(setClassicDraftDurable("new-task:restored-1", true)).rejects.toThrow("disk full");
    expect(readClassicDraft("new-task:restored-1")).toBe(false);

    fsHarness.setWriteError(null);
    await setClassicDraftDurable("new-task:restored-1", true);
    expect(readClassicDraft("new-task:restored-1")).toBe(true);

    resetClassicDraftStoreForTests();
    await waitForClassicDraftsLoaded();
    expect(readClassicDraft("new-task:restored-1")).toBe(true);
  });

  it("commits allocated draft classic mode for both true and false and clears submitted drafts", async () => {
    await setClassicDraftDurable("new-task:reused", true);
    commitAllocatedClassicDraft("flow-chat", "new-task:reused", false);
    expect(readClassicDraft("new-task:reused")).toBe(false);

    commitAllocatedClassicDraft("flow-classic", "new-task:allocated-classic", true);
    expect(readClassicDraft("new-task:allocated-classic")).toBe(true);

    clearClassicDraft("new-task:allocated-classic");
    expect(readClassicDraft("new-task:allocated-classic")).toBe(false);
  });

  it("extracts chooserClassicThread only when AddProject was pushed from NewTaskProject (S4)", () => {
    expect(
      chooserClassicThread([
        { name: "Home" },
        { name: "NewTaskProject" },
        { name: "AddProject", params: { classicThread: true } },
        { name: "AddProjectLocal" },
      ]),
    ).toBe(true);

    expect(
      chooserClassicThread([
        { name: "Home" },
        { name: "NewTaskProject" },
        { name: "AddProject", params: { classicThread: false } },
        { name: "AddProjectRepository" },
        { name: "AddProjectDestination" },
      ]),
    ).toBe(false);

    expect(
      chooserClassicThread([
        { name: "Home" },
        { name: "AddProject", params: { classicThread: true } },
        { name: "AddProjectLocal" },
      ]),
    ).toBeUndefined();

    expect(
      chooserClassicThread([
        { name: "Home" },
        { name: "NewTaskProject" },
        { name: "AddProject" },
        { name: "AddProjectLocal" },
      ]),
    ).toBeUndefined();
  });

  it("preserves concurrent setClassicDraft toggles made during setClassicDraftDurable I/O", async () => {
    await waitForClassicDraftsLoaded();
    let releaseWrite!: () => void;
    fsHarness.setWriteGate(
      new Promise<void>((resolve) => {
        releaseWrite = resolve;
      }),
    );

    const durable = setClassicDraftDurable("new-task:restored-m1", true);
    await Promise.resolve();
    await Promise.resolve();

    setClassicDraft("new-task:user-draft", true);
    expect(readClassicDraft("new-task:user-draft")).toBe(true);

    fsHarness.setWriteGate(null);
    releaseWrite();
    await durable;
    await setClassicDraftDurable("new-task:flush-barrier", false);

    expect(readClassicDraft("new-task:restored-m1")).toBe(true);
    expect(readClassicDraft("new-task:user-draft")).toBe(true);

    resetClassicDraftStoreForTests();
    await waitForClassicDraftsLoaded();
    expect(readClassicDraft("new-task:restored-m1")).toBe(true);
    expect(readClassicDraft("new-task:user-draft")).toBe(true);
  });

  it("starts hydration when setClassicDraft is called before ensureClassicDraftsLoaded", async () => {
    setClassicDraft("new-task:headless", true);
    await waitForClassicDraftsLoaded();
    expect(readClassicDraft("new-task:headless")).toBe(true);
  });
});
