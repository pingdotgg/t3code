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
    ).toEqual({ files: [emptyFile, image], folders: [folder] });
  });

  it("ignores clipboard file items that cannot provide a file", () => {
    expect(
      splitTransferredFiles({
        files: [],
        items: [
          {
            kind: "file",
            getAsFile: () => null,
            webkitGetAsEntry: () => ({ isDirectory: true }),
          },
        ],
      }),
    ).toEqual({ files: [], folders: [] });
  });
});

describe("makeWorkspaceFileDropHandlers", () => {
  const leaveTo = (relatedTarget: EventTarget) => ({
    dataTransfer: { types: ["Files"], files: [], dropEffect: "none" },
    relatedTarget,
    currentTarget: { contains: () => false },
    preventDefault: () => {},
  });
  const host = (isWithinDropTarget?: (target: EventTarget) => boolean) => {
    const active: Array<boolean> = [];
    const handlers = makeWorkspaceFileDropHandlers({
      setDragActive: (value) => active.push(value),
      addFiles: () => {},
      addFolders: () => {},
      ...(isWithinDropTarget ? { isWithinDropTarget } : {}),
    });
    return { active, handlers };
  };

  it("keeps the drop highlight when a drag moves onto a layer the host counts as inside", () => {
    const layer = {} as EventTarget;
    const { active, handlers } = host((target) => target === layer);

    handlers.onDragLeave(leaveTo(layer));

    expect(active).toEqual([]);
  });

  it("clears the drop highlight when a drag leaves for anything else", () => {
    const { active, handlers } = host();

    handlers.onDragLeave(leaveTo({} as EventTarget));

    expect(active).toEqual([false]);
  });
});
