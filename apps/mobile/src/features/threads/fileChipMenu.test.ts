import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { fileChipMenu, fileChipShareSource, resolveFileChipTarget } from "./fileChipMenu";

describe("resolveFileChipTarget", () => {
  it("resolves a workspace-relative link to both paths", () => {
    expect(resolveFileChipTarget("src/app.ts:12", "/repo")).toEqual({
      fullPath: "/repo/src/app.ts",
      relativePath: "src/app.ts",
    });
  });
});

describe("file chip downloads", () => {
  const threadId = ThreadId.make("thread-1");

  it.each([
    [
      "/tmp/maria-counter/maria-counter-final.mp4",
      "/tmp/maria-counter/maria-counter-final.mp4",
      "video/mp4",
    ],
  ])("offers a host download for %s", (href, path, mimeType) => {
    const target = resolveFileChipTarget(href, "/repo")!;
    expect(fileChipMenu(target).actions).toContainEqual({
      id: "save",
      title: "Save or share",
    });
    expect(fileChipMenu(target, undefined, () => "video").actions).toEqual(
      expect.arrayContaining([
        { id: "save-to-library", title: "Save video" },
        { id: "save", title: "Share" },
      ]),
    );
    expect(fileChipShareSource(target, threadId)).toEqual({
      name: path.split("/").at(-1),
      mimeType,
      resource: {
        _tag: "media-file",
        threadId,
        path,
        disposition: "attachment",
      },
    });
  });

  it.each(["src/app.ts", "/tmp/archive.7z", "/tmp/clip.mp4.txt", "Dockerfile"])(
    "offers a download for files without a preview MIME type: %s",
    (href) => {
      const target = resolveFileChipTarget(href, "/repo")!;
      expect(fileChipMenu(target).actions).toContainEqual({
        id: "save",
        title: "Save or share",
      });
      expect(fileChipShareSource(target, threadId)).toMatchObject({
        mimeType: "application/octet-stream",
        resource: { disposition: "attachment" },
      });
    },
  );

  it("uses the draft workspace resource when there is no thread", () => {
    const target = resolveFileChipTarget("notes.txt", "/repo")!;
    expect(fileChipShareSource(target, null, "/repo")).toMatchObject({
      name: "notes.txt",
      resource: {
        _tag: "draft-workspace-file",
        cwd: "/repo",
        path: "notes.txt",
        disposition: "attachment",
      },
    });
    expect(fileChipShareSource(target, null, null)).toBeNull();
  });
});
