import { AssetCreateUrlInput } from "@t3tools/contracts/assets";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  getProjectFaviconCacheKey,
  isProjectFaviconFallbackUrl,
  PROJECT_FAVICON_EXTENSIONS,
  PROJECT_FAVICON_FALLBACK_MARKER,
} from "./projectFavicon.ts";

it("asset URL requests accept every supported project icon extension", () => {
  const isAssetCreateUrlInput = Schema.is(AssetCreateUrlInput);
  const rejected = PROJECT_FAVICON_EXTENSIONS.flatMap((extension) => [
    `icon${extension}`,
    `ICON${extension.toUpperCase()}`,
  ]).filter(
    (path) =>
      !isAssetCreateUrlInput({ resource: { _tag: "project-favicon", cwd: "/project", path } }),
  );
  expect(rejected).toEqual([]);
});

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
