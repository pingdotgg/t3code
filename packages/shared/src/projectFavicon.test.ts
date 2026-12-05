import { describe, expect, it } from "vite-plus/test";

import {
  getProjectFaviconCacheKey,
  isProjectFaviconFallbackUrl,
  PROJECT_FAVICON_FALLBACK_MARKER,
} from "./projectFavicon.ts";

describe("isProjectFaviconFallbackUrl", () => {
  it.each([
    [`https://host:3773/api/assets/favicons/${PROJECT_FAVICON_FALLBACK_MARKER}?token=abc`, true],
    [`/api/assets/favicons/${PROJECT_FAVICON_FALLBACK_MARKER}#x`, true],
    [`https://host/api/assets/favicons/${PROJECT_FAVICON_FALLBACK_MARKER}-old.svg`, false],
    ["https://host/api/assets/favicons/favicon.svg?next=/project-favicon-missing", false],
    ["data:image/svg+xml;base64,PHN2Zy8+", false],
    [null, false],
  ])("%s -> %s", (url, expected) => {
    expect(isProjectFaviconFallbackUrl(url)).toBe(expected);
  });
});

describe("getProjectFaviconCacheKey", () => {
  it.each([
    ["https://host:3773/api/assets/favicons/abc123.png?token=xyz", "abc123.png"],
    ["/api/assets/favicons/abc123.png#frag", "abc123.png"],
  ])("keys %s by its file name", (url, revision) => {
    expect(getProjectFaviconCacheKey("env", "/repo", url)).toBe(
      JSON.stringify(["env", "/repo", revision]),
    );
  });
});
