import { describe, expect, it } from "vite-plus/test";

import { withoutPreviewAssetToken } from "./PreviewAssetUrl.ts";

describe("withoutPreviewAssetToken", () => {
  it.each([
    [
      "http://127.0.0.1:6497/api/assets/eyJ2.c2ln-_/site/index.html",
      "http://127.0.0.1:6497/api/assets/site/index.html",
    ],
    [
      "http://127.0.0.1:6497/epub-preview.html#file=%2Fapi%2Fassets%2FeyJ2.c2ln%2Fbook.epub&name=Book",
      "http://127.0.0.1:6497/epub-preview.html#file=%2Fapi%2Fassets%2Fbook.epub&name=Book",
    ],
    ["http://localhost:5173/docs/api/assets.html", "http://localhost:5173/docs/api/assets.html"],
    ["https://example.com/", "https://example.com/"],
  ])("records %s as %s", (url, expected) => {
    expect(withoutPreviewAssetToken(url)).toBe(expected);
  });
});
