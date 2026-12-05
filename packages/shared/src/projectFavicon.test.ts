import { describe, expect, it } from "vite-plus/test";

import { isProjectFaviconFallbackUrl, PROJECT_FAVICON_FALLBACK_MARKER } from "./projectFavicon.ts";

describe("isProjectFaviconFallbackUrl", () => {
  it.each([
    [`/api/assets/token/${PROJECT_FAVICON_FALLBACK_MARKER}`, true],
    [`https://host.example/a/${PROJECT_FAVICON_FALLBACK_MARKER}?v=2#top`, true],
    // URL parsing drops tabs and newlines, so the marker can be split in the raw text.
    ["/api/assets/token/project-favicon-\nmissing", true],
    ["/api/assets/token/favicon.png", false],
    [`/api/${PROJECT_FAVICON_FALLBACK_MARKER}/favicon.png`, false],
    [`/api/favicon.png?name=${PROJECT_FAVICON_FALLBACK_MARKER}`, false],
    ["", false],
    [null, false],
  ])("%j -> %s", (url, expected) => {
    expect(isProjectFaviconFallbackUrl(url)).toBe(expected);
  });
});
