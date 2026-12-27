import { describe, expect, it } from "vite-plus/test";

import { COMPOSER_MENTION_DRAG_TYPE } from "~/components/chat/composerMentionDrag";

import {
  extractDroppedWorkspaceFiles,
  isExternalWorkspaceUploadDrag,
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

  it("targets a directory row when dropped on a folder and falls back to workspace root", () => {
    const entryKinds = new Map([
      ["src/components", "directory" as const],
      ["src/index.ts", "file" as const],
    ]);

    const folderRow = {
      getAttribute: (name: string) => (name === "data-item-path" ? "src/components/" : null),
    };
    const fileRow = {
      getAttribute: (name: string) => (name === "data-item-path" ? "src/index.ts" : null),
    };

    expect(
      resolveDropTargetDirectory({
        composedPath: [folderRow],
        entryKinds,
      }),
    ).toBe("src/components");

    expect(
      resolveDropTargetDirectory({
        composedPath: [fileRow],
        entryKinds,
      }),
    ).toBe("");

    expect(
      resolveDropTargetDirectory({
        composedPath: [],
        entryKinds,
      }),
    ).toBe("");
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
