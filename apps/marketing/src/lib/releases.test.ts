import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  fetchLatestRelease,
  NIGHTLY_RELEASES_URL,
  RELEASES_URL,
  updateReleaseAssetLinks,
} from "./releases";

afterEach(() => {
  vi.unstubAllGlobals();
});

function assetLink(asset: string) {
  const attributes = new Map([["aria-disabled", "true"]]);
  return {
    dataset: { asset },
    setAttribute: (name: string, value: string) => attributes.set(name, value),
    removeAttribute: (name: string) => attributes.delete(name),
    attributes,
  };
}

describe("download page release links", () => {
  it("enables only the matching desktop assets in v0.1.12", () => {
    const macArm = assetLink("arm64.dmg");
    const windows = assetLink("x64.exe");
    const unavailable = [
      assetLink("x64.dmg"),
      assetLink("amd64.deb"),
      assetLink("x86_64.AppImage"),
      assetLink("arm64.deb"),
      assetLink("arm64.AppImage"),
    ];
    const base = `${RELEASES_URL}/download/v0.1.12`;
    const assets = [
      "SimplyCode-0.1.12-arm64.dmg",
      "SimplyCode-0.1.12-x64.exe",
      "t3-0.1.12-linux-x64.tar.gz",
    ].map((name) => ({ name, browser_download_url: `${base}/${name}` }));

    updateReleaseAssetLinks([macArm, windows, ...unavailable], assets);

    expect(macArm.attributes).toEqual(new Map([["href", assets[0]!.browser_download_url]]));
    expect(windows.attributes).toEqual(new Map([["href", assets[1]!.browser_download_url]]));
    for (const link of unavailable) {
      expect(link.attributes).toEqual(new Map([["aria-disabled", "true"]]));
    }
  });

  it("clears a previous channel's download while the new release loads", () => {
    const intel = assetLink("x64.dmg");
    const name = "SimplyCode-0.1.13-x64.dmg";
    const url = `${RELEASES_URL}/download/v0.1.13/${name}`;
    updateReleaseAssetLinks([intel], [{ name, browser_download_url: url }]);
    expect(intel.attributes).toEqual(new Map([["href", url]]));

    updateReleaseAssetLinks([intel]);
    expect(intel.attributes).toEqual(new Map([["aria-disabled", "true"]]));
  });

  it.each([RELEASES_URL, NIGHTLY_RELEASES_URL])(
    "re-enables all asset links with the channel fallback %s after a fetch failure",
    (fallback) => {
      const links = [assetLink("x64.dmg"), assetLink("amd64.deb"), assetLink("arm64.dmg")];

      updateReleaseAssetLinks(links, undefined, fallback);

      for (const link of links) {
        expect(link.attributes).toEqual(new Map([["href", fallback]]));
      }
    },
  );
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
