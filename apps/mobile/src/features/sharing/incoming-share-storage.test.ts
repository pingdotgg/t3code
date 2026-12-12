import { afterEach, describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

const fileSystemMocks = vi.hoisted(() => {
  const files = new Map<string, string>();
  let failNextWrite = false;
  let failRelocationTo = "";
  let snapshots: Map<string, string>[] | undefined;
  const record = () => snapshots?.push(new Map(files));

  class File {
    name: string;
    readonly parentDirectory: Directory;
    readonly contents: string;

    constructor(parent: string | Directory, nameOrContents: string) {
      this.name = typeof parent === "string" ? parent : nameOrContents;
      this.parentDirectory = typeof parent === "string" ? new Directory() : parent;
      this.contents = typeof parent === "string" ? nameOrContents : "";
    }

    get exists(): boolean {
      return files.has(this.name);
    }

    create(): void {
      files.set(this.name, "");
      record();
    }

    async write(contents: string): Promise<void> {
      files.set(this.name, contents.slice(0, 1));
      record();
      if (failNextWrite) {
        failNextWrite = false;
        throw new Error("interrupted write");
      }
      files.set(this.name, contents);
      record();
    }

    copySync(destination: File): void {
      files.delete(destination.name);
      record();
      files.set(destination.name, files.get(this.name)!.slice(0, 1));
      record();
      if (destination.name.endsWith(failRelocationTo) && failRelocationTo) {
        failRelocationTo = "";
        throw new Error("copy failed after partial destination write");
      }
      files.set(destination.name, files.get(this.name)!);
      record();
    }

    moveSync(destination: File): void {
      // Expo removes the destination before attempting the native move.
      files.delete(destination.name);
      record();
      if (destination.name.endsWith(failRelocationTo) && failRelocationTo) {
        failRelocationTo = "";
        throw new Error("move failed after destination removal");
      }
      // Android can fall back to copy-and-delete after native moves fail.
      files.set(destination.name, files.get(this.name)!.slice(0, 1));
      record();
      if (failRelocationTo === "partial") {
        failRelocationTo = "";
        throw new Error("move failed during fallback copy");
      }
      files.set(destination.name, files.get(this.name)!);
      files.delete(this.name);
      this.name = destination.name;
      record();
    }

    delete(): void {
      files.delete(this.name);
      record();
    }

    async text(): Promise<string> {
      return files.get(this.name)!;
    }
  }

  class Directory {
    create(): void {}

    list(): ReadonlyArray<File> {
      return [...files].map(([name, contents]) => new File(name, contents));
    }
  }

  return {
    Directory,
    File,
    failNextWrite() {
      failNextWrite = true;
    },
    failRelocationTo(suffix: string) {
      failRelocationTo = suffix;
    },
    trackOperations() {
      snapshots = [];
      return snapshots;
    },
    setEntries(next: File[]) {
      files.clear();
      for (const file of next) {
        files.set(file.name, file.contents);
      }
      failNextWrite = false;
      failRelocationTo = "";
      snapshots = undefined;
    },
  };
});

vi.mock("expo-file-system", () => ({
  Directory: fileSystemMocks.Directory,
  File: fileSystemMocks.File,
  Paths: { document: "/documents" },
}));

import {
  loadIncomingShareDrafts,
  removeIncomingShareDraft,
  writeIncomingShareDraft,
} from "./incoming-share-storage";

const VALID_DRAFT = {
  schemaVersion: 1,
  id: "share-valid",
  createdAt: "2026-08-28T12:00:00.000Z",
  text: "Review this file",
  attachments: [],
  warnings: [],
} as const;

afterEach(() => {
  fileSystemMocks.setEntries([]);
  vi.restoreAllMocks();
});

describe("incoming share storage", () => {
  it("loads one complete share after interruption at each replacement operation", async () => {
    await writeIncomingShareDraft(VALID_DRAFT);
    const updated = { ...VALID_DRAFT, text: "Updated" };
    const snapshots = fileSystemMocks.trackOperations();
    await writeIncomingShareDraft(updated);

    for (const snapshot of snapshots) {
      fileSystemMocks.setEntries(
        [...snapshot].map(([name, contents]) => new fileSystemMocks.File(name, contents)),
      );
      const loaded = await loadIncomingShareDrafts({ strict: true });
      expect(loaded).toHaveLength(1);
      expect([VALID_DRAFT, updated]).toContainEqual(loaded[0]);
      await removeIncomingShareDraft(VALID_DRAFT.id);
      await expect(loadIncomingShareDrafts({ strict: true })).resolves.toEqual([]);
    }
    expect(snapshots.length).toBeGreaterThan(0);
  });
});
