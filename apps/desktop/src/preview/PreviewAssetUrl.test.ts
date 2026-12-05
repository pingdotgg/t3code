import { describe, expect, it } from "vite-plus/test";

import { withoutPreviewAssetToken } from "./PreviewAssetUrl.ts";

const TOKEN = `eyJ2IjoxfQ.${"c2ln-_".repeat(7)}0`;

describe("withoutPreviewAssetToken", () => {
  it.each([
    [
      `http://127.0.0.1:6497/api/assets/${TOKEN}/site/index.html`,
      "http://127.0.0.1:6497/api/assets/site/index.html",
    ],
    [
      `http://127.0.0.1:6497/epub-preview.html#file=%2Fapi%2Fassets%2F${TOKEN}%2Fbook.epub&name=Book`,
      "http://127.0.0.1:6497/epub-preview.html#file=%2Fapi%2Fassets%2Fbook.epub&name=Book",
    ],
    ["http://localhost:5173/docs/api/assets.html", "http://localhost:5173/docs/api/assets.html"],
    [
      `<img src="http://127.0.0.1:6497/api/assets/${TOKEN}`,
      '<img src="http://127.0.0.1:6497/api/assets',
    ],
    ["https://example.com/", "https://example.com/"],
    ["https://app.dev/api/assets/v1/logo.png", "https://app.dev/api/assets/v1/logo.png"],
    ["https://app.dev/api/assets/v1.2/logo.png", "https://app.dev/api/assets/v1.2/logo.png"],
  ])("records %s as %s", (url, expected) => {
    expect(withoutPreviewAssetToken(url)).toBe(expected);
  });
});
