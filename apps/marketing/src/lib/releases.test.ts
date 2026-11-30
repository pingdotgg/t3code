import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { fetchLatestRelease, RELEASES_URL } from "./releases";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fetchLatestRelease", () => {
  it("fetches and caches the latest SimplyCode release without reusing the upstream cache", async () => {
    const release = { tag_name: "v0.1.12", assets: [] };
    const getItem = vi.fn((key: string) =>
      key === "t3code-stable-release" ? JSON.stringify({ tag_name: "upstream" }) : null,
    );
    const setItem = vi.fn();
    vi.stubGlobal("sessionStorage", { getItem, setItem });
    const fetch = vi.fn(async () => Response.json(release));
    vi.stubGlobal("fetch", fetch);

    expect(RELEASES_URL).toBe("https://github.com/kodji7202-code/simplycode/releases");
    await expect(fetchLatestRelease()).resolves.toEqual(release);
    expect(fetch).toHaveBeenCalledWith(
      "https://api.github.com/repos/kodji7202-code/simplycode/releases/latest",
    );
    const cacheKey = "kodji7202-code/simplycode-stable-release";
    expect(getItem).toHaveBeenCalledWith(cacheKey);
    expect(setItem).toHaveBeenCalledWith(cacheKey, JSON.stringify(release));
  });

  it("reports when SimplyCode has no nightly release", async () => {
    vi.stubGlobal("sessionStorage", { getItem: () => null });
    const fetch = vi.fn(async () => Response.json([]));
    vi.stubGlobal("fetch", fetch);

    await expect(fetchLatestRelease("nightly")).rejects.toThrow("No nightly release");
    expect(fetch).toHaveBeenCalledWith(
      "https://api.github.com/repos/kodji7202-code/simplycode/releases?per_page=10",
    );
  });

  it("rejects a GitHub API error response instead of returning it as a release", async () => {
    vi.stubGlobal("sessionStorage", { getItem: () => null });
    vi.stubGlobal("fetch", async () =>
      Response.json({ message: "API rate limit exceeded" }, { status: 403 }),
    );

    await expect(fetchLatestRelease("stable")).rejects.toThrow("403");
  });
});
