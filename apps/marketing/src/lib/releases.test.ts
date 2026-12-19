import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createLatestReleaseLoader, fetchLatestRelease, withChannel } from "./releases";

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

describe("createLatestReleaseLoader", () => {
  it("ignores an older load's failure once a newer load for the same channel resolved", async () => {
    const release = {
      tag_name: "v0.1.13",
      html_url: "https://github.com/pingdotgg/t3code/releases/tag/v0.1.13",
      published_at: "2026-12-01T00:00:00Z",
      assets: [
        { name: "T3-Code-0.1.13-x64.exe", browser_download_url: "https://example.com/x64.exe" },
      ],
    };
    const responses = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>()];
    let call = 0;
    vi.stubGlobal("sessionStorage", { getItem: () => null, setItem: () => {} });
    vi.stubGlobal("fetch", () => responses[call++]!.promise);

    const loadLatestRelease = createLatestReleaseLoader();
    const first = loadLatestRelease("stable");
    const second = loadLatestRelease("stable");
    responses[1]!.resolve(Response.json(release));
    await expect(second).resolves.toEqual(release);
    responses[0]!.resolve(new Response("", { status: 503 }));

    await expect(first).resolves.toBeUndefined();
  });

  it("fetches a fresh release when the page reloads in a tab with a cached one", async () => {
    vi.resetModules();
    const cached = { tag_name: "v1.0.0", html_url: "", published_at: "", assets: [] };
    const fresh = {
      tag_name: "v1.0.1",
      html_url: "https://github.com/pingdotgg/t3code/releases/tag/v1.0.1",
      published_at: "2026-01-02T00:00:00Z",
      assets: [
        { name: "T3-Code-1.0.1-x64.exe", browser_download_url: "https://example.com/1.0.1.exe" },
      ],
    };
    const storage = new Map([["t3code-stable-release", JSON.stringify(cached)]]);
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    });
    vi.stubGlobal("performance", { getEntriesByType: () => [{ type: "reload" }] });
    const fetchMock = vi.fn(async () => Response.json(fresh));
    vi.stubGlobal("fetch", fetchMock);
    const { fetchLatestRelease: fetchAfterReload } = await import("./releases");

    await expect(fetchAfterReload("stable")).resolves.toEqual(fresh);
    await expect(fetchAfterReload("stable")).resolves.toEqual(fresh);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
