import { describe, expect, it } from "vite-plus/test";

import {
  canCanonicalizeFaviconWithoutEnvironment,
  faviconKey,
  faviconStorageLocation,
  isStorableFaviconDataUrl,
} from "./browserFaviconLogic";

const PNG = "data:image/png;base64,AAAA";

describe("browser favicon logic", () => {
  it("keys valid origins canonically while keeping distinct scopes separate", () => {
    expect(faviconKey("env:project", "http://myapp.test:3000/admin?x=1", null)).toBe(
      "env:project http://myapp.test:3000",
    );
    expect(faviconKey("env:project", "http://192.168.64.2:3000/", "192.168.64.2")).toBe(
      faviconKey("env:project", "http://localhost:3000/", "192.168.64.2"),
    );
    expect(faviconKey("env:project", "http://127.0.0.1:3000/", null)).toBe(
      faviconKey("env:project", "http://0.0.0.0:3000/", null),
    );
    expect(faviconKey("env:project", "http://[::]:3000/", null)).toBe(
      faviconKey("env:project", "http://localhost:3000/", null),
    );
    expect(canCanonicalizeFaviconWithoutEnvironment("http://[::]:3000/")).toBe(true);
    expect(faviconStorageLocation("env:project", "http://[::]:3000/", "192.168.64.2")).toEqual(
      faviconStorageLocation("env:project", "http://localhost:3000/", "192.168.64.2"),
    );
    const keys = [
      faviconKey("env:a", "http://localhost:3000/", null),
      faviconKey("env:b", "http://localhost:3000/", null),
      faviconKey("env:a", "http://localhost:5173/", null),
      faviconKey("env:a", "https://localhost:3000/", null),
      faviconKey("env:a", "http://192.168.1.50:3000/", "192.168.64.2"),
    ];
    expect(new Set(keys).size).toBe(keys.length);
    expect(faviconKey("env:a", "not a url", null)).toBeNull();
    expect(faviconKey("env:a", "ftp://example.com/", null)).toBeNull();
    expect(faviconKey("", "http://localhost/", null)).toBeNull();
    expect(faviconKey("env:a", "http://local:3000/", null)).not.toBe(
      faviconKey("env:a", "http://localhost:3000/", null),
    );
  });

  it.each(["::", "[::]", "0.0.0.0", "::1", "127.0.0.1"])(
    "omits wildcard and loopback environment hosts (%s) from favicon aliases",
    (host) => {
      expect(faviconStorageLocation("env:project", "http://localhost:3000/", host)).toEqual({
        aliases: [],
        key: "env:project http://localhost:3000",
      });
    },
  );

  it.each(["remote.test", "192.168.64.2"])("keeps the remote favicon alias %s", (host) => {
    expect(faviconStorageLocation("env:project", "http://localhost:3000/", host)?.aliases).toEqual([
      host,
    ]);
  });

  it("accepts only bounded base64 PNG data", () => {
    expect(isStorableFaviconDataUrl(PNG)).toBe(true);
    expect(isStorableFaviconDataUrl("data:image/svg+xml;base64,AAAA")).toBe(false);
    expect(isStorableFaviconDataUrl("data:image/png;base64,")).toBe(false);
    expect(isStorableFaviconDataUrl("data:image/png;base64,%%%%")).toBe(false);
    expect(isStorableFaviconDataUrl(`data:image/png;base64,${"A".repeat(8192)}`)).toBe(false);
  });
});
