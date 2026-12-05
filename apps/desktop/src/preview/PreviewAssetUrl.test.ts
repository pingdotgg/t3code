import { describe, expect, it } from "vite-plus/test";

import { withoutPreviewAssetToken } from "./PreviewAssetUrl.ts";

const TOKEN = `eyJ2IjoxfQ.${"c2ln-_".repeat(7)}0`;
const ORIGIN = "http://127.0.0.1:6497";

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
    [
      `https://files.example/api/assets/${TOKEN}/logo.png`,
      `https://files.example/api/assets/${TOKEN}/logo.png`,
    ],
    [
      `http://127.0.0.1:64970/api/assets/${TOKEN}/a`,
      `http://127.0.0.1:64970/api/assets/${TOKEN}/a`,
    ],
    [`//cdn.example/api/assets/${TOKEN}/a`, `//cdn.example/api/assets/${TOKEN}/a`],
    [
      `<img src="//127.0.0.1:6497/api/assets/${TOKEN}/logo.png">`,
      '<img src="//127.0.0.1:6497/api/assets/logo.png">',
    ],
    [`//127.0.0.1:6497/api/assets/${TOKEN}/logo.png`, "//127.0.0.1:6497/api/assets/logo.png"],
    [`//127.0.0.1:64970/api/assets/${TOKEN}/a`, `//127.0.0.1:64970/api/assets/${TOKEN}/a`],
    [`<img src="/api/assets/${TOKEN}/logo.png">`, '<img src="/api/assets/logo.png">'],
    [`url(/api/assets/${TOKEN}/bg.png)`, "url(/api/assets/bg.png)"],
    [
      `#file=http%3A%2F%2F127.0.0.1%3A6497%2Fapi%2Fassets%2F${TOKEN}%2Fbook.epub`,
      "#file=http%3A%2F%2F127.0.0.1%3A6497%2Fapi%2Fassets%2Fbook.epub",
    ],
  ])("records %s as %s", (url, expected) => {
    expect(withoutPreviewAssetToken(url, ORIGIN)).toBe(expected);
  });

  it.each([
    [
      `#\\/api\\/assets\\/${TOKEN.replace(".", "\\.")}\\/logo\\.png`,
      "#\\/api\\/assets\\/logo\\.png",
    ],
    [
      `#http\\:\\/\\/127\\.0\\.0\\.1\\:6497\\/api\\/assets\\/${TOKEN.replace(".", "\\.")}\\/a`,
      "#http\\:\\/\\/127\\.0\\.0\\.1\\:6497\\/api\\/assets\\/a",
    ],
    [
      `#https\\:\\/\\/files\\.example\\/api\\/assets\\/${TOKEN.replace(".", "\\.")}\\/a`,
      `#https\\:\\/\\/files\\.example\\/api\\/assets\\/${TOKEN.replace(".", "\\.")}\\/a`,
    ],
  ])("records the selector %s as %s", (selector, expected) => {
    expect(withoutPreviewAssetToken(selector, ORIGIN)).toBe(expected);
  });
});
