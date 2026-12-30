import { describe, expect, it } from "vite-plus/test";

import { mediaFileReference, mediaReferenceFileName, mediaWebUrl } from "./mediaReference.ts";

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
});

describe("mediaReferenceFileName", () => {
  it("names a URL by the part after its last encoded slash", () => {
    const url =
      "https://firebasestorage.googleapis.com/v0/b/my-app/o/uploads%2F2026%2Fdemo%20clip.png?alt=media";
    expect(mediaReferenceFileName({ kind: "url", url })).toBe("demo clip.png");
  });
});

describe("mediaWebUrl", () => {
  it.each([
    [
      "https://github.com/acme/app/blob/main/logo.png",
      "https://github.com/acme/app/blob/main/logo.png",
    ],
    ["//cdn.example.com/shot.png", "https://cdn.example.com/shot.png"],
    ["data:image/png;base64,AAAA", undefined],
    ["file:///work/shot.png", undefined],
    ["./docs/shot.png", undefined],
    [undefined, undefined],
  ])("opens %s in the browser as %s", (url, webUrl) => {
    expect(mediaWebUrl(url)).toBe(webUrl);
  });
});
