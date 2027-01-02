import { describe, expect, it, vi } from "vite-plus/test";

import { COMPOSER_MENTION_DRAG_TYPE } from "~/components/chat/composerMentionDrag";

import {
  extractDroppedWorkspaceFiles,
  isExternalWorkspaceUploadDrag,
  makeFixedTargetUploadDropHandlers,
  parentDirectoryOfFilePath,
  resolveDropTargetDirectory,
} from "./fileTreeUploadDrop";

describe("fileTreeUploadDrop", () => {
  it("accepts external OS file drags while ignoring internal tree mention drags", () => {
    expect(isExternalWorkspaceUploadDrag({ types: ["Files"] }, false)).toBe(true);
    expect(
      isExternalWorkspaceUploadDrag({ types: ["Files", COMPOSER_MENTION_DRAG_TYPE] }, false),
    ).toBe(false);
    expect(isExternalWorkspaceUploadDrag({ types: ["Files"] }, true)).toBe(false);
    expect(isExternalWorkspaceUploadDrag({ types: ["text/plain"] }, false)).toBe(false);
    expect(isExternalWorkspaceUploadDrag(null, false)).toBe(false);
  });

  it("targets a directory row, resolves file rows to their parent folder, and falls back to workspace root", () => {
    const entryKinds = new Map([
      ["src/components", "directory" as const],
      ["src/app/index.ts", "file" as const],
      ["README.md", "file" as const],
    ]);

    const folderRow = {
      getAttribute: (name: string) => (name === "data-item-path" ? "src/components/" : null),
    };
    const nestedFileRow = {
      getAttribute: (name: string) => (name === "data-item-path" ? "src/app/index.ts" : null),
    };
    const rootFileRow = {
      getAttribute: (name: string) => (name === "data-item-path" ? "README.md" : null),
    };

    expect(
      resolveDropTargetDirectory({
        composedPath: [folderRow],
        entryKinds,
      }),
    ).toBe("src/components");

    expect(
      resolveDropTargetDirectory({
        composedPath: [nestedFileRow],
        entryKinds,
      }),
    ).toBe("src/app");

    expect(
      resolveDropTargetDirectory({
        composedPath: [rootFileRow],
        entryKinds,
      }),
    ).toBe("");

    expect(
      resolveDropTargetDirectory({
        composedPath: [],
        entryKinds,
      }),
    ).toBe("");

    expect(parentDirectoryOfFilePath("src/app/index.ts")).toBe("src/app");
    expect(parentDirectoryOfFilePath("src\\app\\index.ts")).toBe("src/app");
    expect(parentDirectoryOfFilePath("README.md")).toBe("");
    expect(parentDirectoryOfFilePath(null)).toBe("");
  });

  it("handles fixed-target external drops and forwards confirmDestination and Alt modifier", async () => {
    let active = false;
    const onDropExtracted = vi.fn();
    const handlers = makeFixedTargetUploadDropHandlers({
      canUpload: true,
      targetDirectory: "src/app",
      get active() {
        return active;
      },
      setActive: (next) => {
        active = next;
      },
      confirmDestination: false,
      onDropExtracted,
    });

    const preventDefault = vi.fn();
    const stopPropagation = vi.fn();
    const file = new File(["hi"], "note.txt", { type: "text/plain" });
    handlers.onDragOver({
      dataTransfer: { types: ["Files"], files: [file], dropEffect: "" },
      preventDefault,
      stopPropagation,
    });
    expect(active).toBe(true);
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(stopPropagation).toHaveBeenCalledOnce();

    handlers.onDrop({
      dataTransfer: { types: ["Files"], files: [file] },
      altKey: true,
      preventDefault,
      stopPropagation,
    });
    expect(active).toBe(false);
    await vi.waitFor(() => expect(onDropExtracted).toHaveBeenCalledOnce());
    expect(onDropExtracted.mock.calls[0]?.[0]).toBe("src/app");
    expect(onDropExtracted.mock.calls[0]?.[2]).toEqual({ confirmDestination: true });
  });

  it("recursively extracts nested directory entries across reader batches and skips .git directories", async () => {
    let gitReaderCalled = false;
    const fileA = new File(["alpha"], "a.ts", { type: "text/plain" });
    const fileB = new File(["beta"], "b.ts", { type: "text/plain" });

    const makeFileEntry = (name: string, file: File) => ({
      isFile: true as const,
      isDirectory: false,
      name,
      file: (resolve: (f: File) => void) => resolve(file),
    });

    const gitDirEntry = {
      isFile: false,
      isDirectory: true as const,
      name: ".git",
      createReader: () => {
        gitReaderCalled = true;
        return { readEntries: (resolve: (entries: never[]) => void) => resolve([]) };
      },
    };

    const subDirBatches = [[makeFileEntry("b.ts", fileB)], []];
    let subBatchIndex = 0;
    const subDirEntry = {
      isFile: false,
      isDirectory: true as const,
      name: "sub",
      createReader: () => ({
        readEntries: (resolve: (entries: (typeof subDirBatches)[number]) => void) => {
          resolve(subDirBatches[subBatchIndex++] ?? []);
        },
      }),
    };

    const brokenSymlinkEntry = {
      isFile: true as const,
      isDirectory: false,
      name: "dangling-link",
      file: (_resolve: (f: File) => void, reject?: (err: unknown) => void) =>
        reject?.(new DOMException("NotFoundError", "NotFoundError")),
    };

    const rootBatches = [
      [gitDirEntry],
      [brokenSymlinkEntry],
      [makeFileEntry("a.ts", fileA)],
      [subDirEntry],
      [],
    ];
    let rootBatchIndex = 0;
    const rootDirEntry = {
      isFile: false,
      isDirectory: true as const,
      name: "my-repo",
      createReader: () => ({
        readEntries: (resolve: (entries: (typeof rootBatches)[number]) => void) => {
          resolve(rootBatches[rootBatchIndex++] ?? []);
        },
      }),
    };

    const extracted = await extractDroppedWorkspaceFiles({
      types: ["Files"],
      files: [],
      items: [
        {
          kind: "file",
          getAsFile: () => null,
          webkitGetAsEntry: () => rootDirEntry,
        },
      ],
    });

    expect(gitReaderCalled).toBe(false);
    expect(extracted.skippedGitCount).toBe(1);
    expect(extracted.unreadablePaths).toEqual(["my-repo/dangling-link"]);
    expect(extracted.candidates.map((item) => item.relativePath)).toEqual([
      "my-repo/a.ts",
      "my-repo/sub/b.ts",
    ]);
  });
});
