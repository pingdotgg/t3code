import { describe, expect, it } from "@effect/vitest";
import { makeWorkspaceFileDropHandlers, splitTransferredFiles } from "./workspaceFileDrop";

describe("splitTransferredFiles", () => {
  it("separates copied folders from files before attachment validation", () => {
    const folder = new File([], "photos.png");
    const emptyFile = new File([], "empty.txt");
    const image = new File(["image"], "photo.png", { type: "image/png" });

    expect(
      splitTransferredFiles({
        files: [folder, emptyFile, image],
        items: [
          {
            kind: "string",
            getAsFile: () => null,
            webkitGetAsEntry: () => null,
          },
          {
            kind: "file",
            getAsFile: () => folder,
            webkitGetAsEntry: () => ({ isDirectory: true }),
          },
          {
            kind: "file",
            getAsFile: () => emptyFile,
            webkitGetAsEntry: () => ({ isDirectory: false }),
          },
          {
            kind: "file",
            getAsFile: () => image,
            webkitGetAsEntry: () => null,
          },
        ],
      }),
    ).toEqual({ files: [emptyFile, image], folders: [folder], unreadyImages: 0 });
  });
});

describe("makeWorkspaceFileDropHandlers", () => {
  it("reports unready images on drop instead of ignoring them", () => {
    const addedFiles: File[][] = [];
    const addedFolders: File[][] = [];
    const unreadyCounts: number[] = [];
    const handlers = makeWorkspaceFileDropHandlers({
      setDragActive: () => {},
      addFiles: (files) => addedFiles.push(files),
      addFolders: (folders) => addedFolders.push(folders),
      onUnreadyImages: (count) => unreadyCounts.push(count),
    });

    handlers.onDrop({
      dataTransfer: {
        types: ["Files"],
        files: [],
        items: [
          {
            kind: "file",
            type: "image/png",
            getAsFile: () => null,
            webkitGetAsEntry: () => null,
          },
        ],
        dropEffect: "none",
      },
      relatedTarget: null,
      currentTarget: { contains: () => false },
      preventDefault: () => {},
    });

    expect(addedFiles).toEqual([]);
    expect(addedFolders).toEqual([]);
    expect(unreadyCounts).toEqual([1]);
  });
});
