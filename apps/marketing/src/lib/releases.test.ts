import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { fetchLatestRelease, withChannel } from "./releases";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fetchLatestRelease", () => {
  it("rejects a GitHub API error response instead of returning it as a release", async () => {
    vi.stubGlobal("sessionStorage", { getItem: () => null });
    vi.stubGlobal("fetch", async () =>
      Response.json({ message: "API rate limit exceeded" }, { status: 403 }),
    );

    await expect(fetchLatestRelease("stable")).rejects.toThrow("403");
  });

  it("fetches release data when session storage access fails", async () => {
    const release = {
      tag_name: "v1.0.0",
      html_url: "https://github.com/pingdotgg/t3code/releases/tag/v1.0.0",
      published_at: "2026-01-01T00:00:00Z",
      assets: [],
    };
    vi.stubGlobal("sessionStorage", {
      getItem: () => {
        throw new Error("Storage access denied");
      },
      setItem: () => {
        throw new Error("Storage access denied");
      },
    });
    vi.stubGlobal("fetch", async () => Response.json(release));

    await expect(fetchLatestRelease("stable")).resolves.toEqual(release);
  });
});

describe("withChannel", () => {
  it("carries the nightly channel onto a localized language link", () => {
    expect(withChannel("/fr/download", "nightly")).toBe("/fr/download?channel=nightly");
    expect(withChannel("/download", "nightly")).toBe("/download?channel=nightly");
  });

  it("drops the channel when switching back to stable", () => {
    expect(withChannel("/fr/download?channel=nightly", "stable")).toBe("/fr/download");
  });
});
