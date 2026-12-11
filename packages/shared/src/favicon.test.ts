import { describe, expect, it } from "@effect/vitest";

import { faviconUrlForOrigin, faviconUrlsForOrigin, toolActivityFaviconUrl } from "./favicon.ts";

describe("faviconUrlForOrigin", () => {
  it("sends only the public hostname and requested size, never the port", () => {
    expect(faviconUrlForOrigin("https://github.com:8443/pingdotgg/t3code?private=query", 64)).toBe(
      "https://www.google.com/s2/favicons?domain=github.com&sz=64",
    );
  });
});

describe("faviconUrlsForOrigin", () => {
  it("tries the site's own favicon before Google's placeholder service", () => {
    expect(faviconUrlsForOrigin("https://example.com/docs/page?private=query")).toEqual([
      "https://example.com/favicon.ico",
      "https://www.google.com/s2/favicons?domain=example.com&sz=32",
    ]);
  });

  it("keeps the link's own scheme and port for the site candidate", () => {
    expect(faviconUrlsForOrigin("http://example.com:8080/docs/page?private=query")).toEqual([
      "http://example.com:8080/favicon.ico",
      "https://www.google.com/s2/favicons?domain=example.com&sz=32",
    ]);
  });

  it("sends no remote candidate for non-public hosts", () => {
    expect(faviconUrlsForOrigin("http://192.168.1.10:8080")).toEqual([]);
    expect(faviconUrlsForOrigin("http://localhost:3000")).toEqual([]);
    expect(faviconUrlsForOrigin(null)).toEqual([]);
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
