import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { fetchLatestRelease } from "./releases";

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

  it("keeps the refreshed release across channel switches when the first cache write fails", async () => {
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
    const nightly = { ...fresh, tag_name: "v1.0.2-nightly.1" };
    const storage = new Map([["t3code-stable-release", JSON.stringify(cached)]]);
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: vi
        .fn((key: string, value: string) => storage.set(key, value))
        .mockImplementationOnce(() => {
          throw new DOMException("Storage full", "QuotaExceededError");
        }),
    });
    vi.stubGlobal("performance", { getEntriesByType: () => [{ type: "reload" }] });
    const fetchMock = vi.fn(async (url: string) =>
      Response.json(url.endsWith("/latest") ? fresh : [nightly]),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { fetchLatestRelease: fetchAfterReload } = await import("./releases");

    await expect(fetchAfterReload("stable")).resolves.toEqual(fresh);
    await expect(fetchAfterReload("nightly")).resolves.toEqual(nightly);
    await expect(fetchAfterReload("stable")).resolves.toEqual(fresh);
    await expect(fetchAfterReload("stable")).resolves.toEqual(fresh);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
