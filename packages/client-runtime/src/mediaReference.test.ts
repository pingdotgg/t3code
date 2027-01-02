import { describe, expect, it } from "vite-plus/test";

import { mediaFileReference, mediaReferenceFileName } from "./mediaReference.ts";

describe("mediaFileReference", () => {
  it.each([
    ["/work/project/./media/../clip.mp4", "/work/project/", "clip.mp4"],
    ["/work/project-other/clip.mp4", "/work/project", undefined],
  ])("preserves %s and only labels paths inside %s as relative", (path, root, relativePath) => {
    expect(mediaFileReference(path, root)).toEqual({
      kind: "file",
      path,
      ...(relativePath === undefined ? {} : { relativePath }),
    });
  });

  it("names the original of a viewed workspace image's copy", () => {
    const copy = "/t3/attachments/thread-0123456789ab/workspace/a/shot.png/shot.jpg";
    expect(mediaFileReference(copy, "/work").path).toBe("/work/a/shot.png");
  });
});

describe("mediaReferenceFileName", () => {
  it("names a URL by the part after its last encoded slash", () => {
    const url =
      "https://firebasestorage.googleapis.com/v0/b/my-app/o/uploads%2F2026%2Fdemo%20clip.png?alt=media";
    expect(mediaReferenceFileName({ kind: "url", url })).toBe("demo clip.png");
  });
});
