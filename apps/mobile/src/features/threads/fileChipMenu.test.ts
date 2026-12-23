import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  fileChipClipboardPath,
  fileChipMenu,
  fileChipShareSource,
  resolveFileChipTarget,
} from "./fileChipMenu";

describe("resolveFileChipTarget", () => {
  it("resolves a workspace-relative link to both paths", () => {
    expect(resolveFileChipTarget("src/app.ts:12", "/repo")).toEqual({
      fullPath: "/repo/src/app.ts",
      relativePath: "src/app.ts",
    });
  });

  it("copies an original-project file relative to that project from a worktree, without a diff path", () => {
    const target = resolveFileChipTarget(
      "/repo/docs/Guide.md:12",
      "/worktrees/feature",
      undefined,
      // @ts-expect-error the project root is not an input yet
      "/repo",
    )!;
    expect(fileChipMenu(target).actions).toContainEqual({
      id: "copy-relative-path",
      title: "Copy relative path",
    });
    expect(fileChipClipboardPath(target, "copy-relative-path")).toBe("docs/Guide.md");
    expect(fileChipClipboardPath(target, "copy-full-path")).toBe("/repo/docs/Guide.md");
    expect(target.relativePath).toBeUndefined();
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
      resource: { _tag: "media-file", threadId, path },
    });
  });
});
