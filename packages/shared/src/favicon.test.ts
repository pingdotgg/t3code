import { describe, expect, it } from "@effect/vitest";

import {
  faviconUrlForOrigin,
  isFallbackFaviconPlaceholder,
  toolActivityFaviconUrl,
} from "./favicon.ts";

describe("faviconUrlForOrigin", () => {
  it("sends only the public hostname and requested size, never the port", () => {
    expect(faviconUrlForOrigin("https://github.com:8443/pingdotgg/t3code?private=query", 64)).toBe(
      "https://www.google.com/s2/favicons?domain=github.com&sz=64",
    );
  });
});

describe("isFallbackFaviconPlaceholder", () => {
  it("rejects Google's 16x16 placeholder while keeping real icons and origin favicons", () => {
    const googleUrl = "https://www.google.com/s2/favicons?domain=example.com&sz=32";
    const directUrl = "https://example.com/favicon.ico";

    expect(isFallbackFaviconPlaceholder(googleUrl, { naturalWidth: 16, naturalHeight: 16 })).toBe(
      true,
    );
    expect(isFallbackFaviconPlaceholder(googleUrl, { naturalWidth: 32, naturalHeight: 32 })).toBe(
      false,
    );
    expect(isFallbackFaviconPlaceholder(directUrl, { naturalWidth: 16, naturalHeight: 16 })).toBe(
      false,
    );
  });
});

describe("toolActivityFaviconUrl", () => {
  it("uses the page origin instead of a third-party favicon service", () => {
    expect(toolActivityFaviconUrl({ pageUrl: "https://example.com/docs/page?q=1" }, "light")).toBe(
      "https://example.com/favicon.ico",
    );
    expect(toolActivityFaviconUrl({ pageUrl: "http://localhost:5173/app" }, "light")).toBe(
      "http://localhost:5173/favicon.ico",
    );
  });
});
