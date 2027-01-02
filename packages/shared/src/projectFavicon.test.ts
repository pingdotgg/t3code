import { AssetCreateUrlInput } from "@t3tools/contracts/assets";
import { ProjectFaviconPath } from "@t3tools/contracts/project";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  getProjectFaviconCacheKey,
  isProjectFaviconFallbackUrl,
  isProjectFaviconPath,
  PROJECT_FAVICON_EXTENSIONS,
  PROJECT_FAVICON_FALLBACK_MARKER,
} from "./projectFavicon.ts";

describe("PROJECT_FAVICON_EXTENSIONS parity", () => {
  const decodeFaviconPath = Schema.decodeUnknownExit(ProjectFaviconPath);
  const decodeAssetInput = Schema.decodeUnknownExit(AssetCreateUrlInput);

  it("matches ProjectFaviconPath and AssetCreateUrlInput for every supported extension", () => {
    for (const extension of PROJECT_FAVICON_EXTENSIONS) {
      for (const filePath of [`brand/icon${extension}`, `brand/ICON${extension.toUpperCase()}`]) {
        expect(isProjectFaviconPath(filePath), filePath).toBe(true);
        expect(Exit.isSuccess(decodeFaviconPath(filePath)), filePath).toBe(true);
        expect(
          Exit.isSuccess(
            decodeAssetInput({
              resource: { _tag: "project-favicon", cwd: "/tmp/project", path: filePath },
            }),
          ),
          filePath,
        ).toBe(true);
      }
    }

    for (const filePath of [".env", "brand/icon.txt", "brand/icon.bmp "]) {
      expect(isProjectFaviconPath(filePath), filePath).toBe(false);
      expect(Exit.isFailure(decodeFaviconPath(filePath)), filePath).toBe(true);
    }
  });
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
