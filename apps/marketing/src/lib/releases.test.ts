import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createLatestReleaseLoader, fetchLatestRelease, withChannel } from "./releases";

const NOW = Date.parse("2026-12-09T12:00:00Z");
const MINUTE = 60_000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function makeAsset(name = "T3-Code-0.1.13-x64.exe", url = `https://example.com/${name}`) {
  return { name, browser_download_url: url };
}

function makeRelease(overrides: Record<string, unknown> = {}) {
  return {
    tag_name: "v0.1.13",
    html_url: "https://github.com/pingdotgg/t3code/releases/tag/v0.1.13",
    published_at: "2026-12-01T00:00:00Z",
    assets: [makeAsset()],
    ...overrides,
  };
}

function makeNightly(overrides: Record<string, unknown> = {}) {
  return makeRelease({
    tag_name: "v0.1.14-nightly.20261209.1",
    html_url: "https://github.com/pingdotgg/t3code/releases/tag/v0.1.14-nightly.20261209.1",
    ...overrides,
  });
}

function stubStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  });
  return store;
}

function stubFetch(body: unknown, status = 200) {
  const fetchMock = vi.fn(async () => Response.json(body, { status }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const NIGHTLY_KEY = "t3code-nightly-release";
const STABLE_KEY = "t3code-stable-release";

describe("fetchLatestRelease", () => {
  it("rejects a GitHub API error response instead of returning it as a release", async () => {
    vi.stubGlobal("sessionStorage", { getItem: () => null });
    vi.stubGlobal("fetch", async () =>
      Response.json({ message: "API rate limit exceeded" }, { status: 403 }),
    );

    await expect(fetchLatestRelease("stable")).rejects.toThrow("403");
  });
});

describe("fetchLatestRelease cache", () => {
  it("stores a fresh release wrapped with a timestamp", async () => {
    const store = stubStorage();
    stubFetch(makeRelease());

    await fetchLatestRelease("stable");

    expect(JSON.parse(store.get(STABLE_KEY)!)).toEqual({ cachedAt: NOW, release: makeRelease() });
  });

  it("serves a fresh cached release without fetching", async () => {
    stubStorage({
      [STABLE_KEY]: JSON.stringify({ cachedAt: NOW - 14 * MINUTE, release: makeRelease() }),
    });
    const fetchMock = stubFetch(makeRelease({ tag_name: "v9.9.9" }));

    await expect(fetchLatestRelease("stable")).resolves.toEqual(makeRelease());
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refetches and replaces an entry once the TTL has elapsed", async () => {
    const store = stubStorage({
      [STABLE_KEY]: JSON.stringify({ cachedAt: NOW - 15 * MINUTE, release: makeRelease() }),
    });
    const fresh = makeRelease({ tag_name: "v0.1.14" });
    const fetchMock = stubFetch(fresh);

    await expect(fetchLatestRelease("stable")).resolves.toEqual(fresh);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(store.get(STABLE_KEY)!).release).toEqual(fresh);
  });

  it.each([
    ["corrupt JSON", "{not json"],
    ["a JSON primitive", "42"],
    ["a JSON null", "null"],
    ["a legacy unwrapped release", JSON.stringify(makeRelease())],
    ["a missing cachedAt", JSON.stringify({ release: makeRelease() })],
    ["a string cachedAt", JSON.stringify({ cachedAt: String(NOW), release: makeRelease() })],
    ["a null cachedAt", JSON.stringify({ cachedAt: null, release: makeRelease() })],
    ["a future cachedAt", JSON.stringify({ cachedAt: NOW + MINUTE, release: makeRelease() })],
    ["an infinite cachedAt", `{"cachedAt":1e999,"release":${JSON.stringify(makeRelease())}}`],
    [
      "a negative infinite cachedAt",
      `{"cachedAt":-1e999,"release":${JSON.stringify(makeRelease())}}`,
    ],
    ["a missing release", JSON.stringify({ cachedAt: NOW })],
    [
      "an invalid cached release",
      JSON.stringify({ cachedAt: NOW, release: makeRelease({ assets: [] }) }),
    ],
  ])("evicts %s and falls back to a fetch", async (_label, raw) => {
    const store = stubStorage({ [STABLE_KEY]: raw });
    const fresh = makeRelease({ tag_name: "v0.1.15" });
    const fetchMock = stubFetch(fresh);

    await expect(fetchLatestRelease("stable")).resolves.toEqual(fresh);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(store.get(STABLE_KEY)!)).toEqual({ cachedAt: NOW, release: fresh });
  });

  it("evicts a cached stable-looking release from the nightly slot", async () => {
    const store = stubStorage({
      [NIGHTLY_KEY]: JSON.stringify({ cachedAt: NOW, release: makeRelease() }),
    });
    const nightly = makeNightly();
    stubFetch([nightly]);

    await expect(fetchLatestRelease("nightly")).resolves.toEqual(nightly);
    expect(JSON.parse(store.get(NIGHTLY_KEY)!).release).toEqual(nightly);
  });

  it("keeps working when sessionStorage throws on every call", async () => {
    vi.stubGlobal("sessionStorage", {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
      removeItem: () => {
        throw new Error("denied");
      },
    });
    stubFetch(makeRelease());

    await expect(fetchLatestRelease("stable")).resolves.toEqual(makeRelease());
  });

  it("still returns a fresh fetch when removeItem throws on a corrupt entry", async () => {
    vi.stubGlobal("sessionStorage", {
      getItem: () => "{not json",
      setItem: () => {},
      removeItem: () => {
        throw new Error("denied");
      },
    });
    stubFetch(makeRelease());

    await expect(fetchLatestRelease("stable")).resolves.toEqual(makeRelease());
  });

  it("works when sessionStorage is not defined at all", async () => {
    vi.stubGlobal("sessionStorage", undefined);
    stubFetch(makeRelease());

    await expect(fetchLatestRelease("stable")).resolves.toEqual(makeRelease());
  });
});

describe("fetchLatestRelease validation", () => {
  it.each([
    ["a draft", { draft: true }],
    ["a blank tag", { tag_name: "   " }],
    ["a non-string tag", { tag_name: 7 }],
    ["an http html_url", { html_url: "http://github.com/pingdotgg/t3code/releases/tag/v1" }],
    ["a relative html_url", { html_url: "/releases/tag/v1" }],
    ["a javascript html_url", { html_url: "javascript:alert(1)" }],
    ["a missing html_url", { html_url: undefined }],
    ["an unparseable published_at", { published_at: "not a date" }],
    ["a missing published_at", { published_at: undefined }],
    ["no assets", { assets: [] }],
    ["non-array assets", { assets: "nope" }],
    ["only malformed assets", { assets: [null, makeAsset("a.exe", "http://example.com/a.exe")] }],
  ])("rejects a stable release with %s without caching it", async (_label, overrides) => {
    const store = stubStorage();
    stubFetch(makeRelease(overrides));

    await expect(fetchLatestRelease("stable")).rejects.toThrow();
    expect(store.size).toBe(0);
  });

  it("rejects a non-object stable response", async () => {
    const store = stubStorage();
    stubFetch(null);

    await expect(fetchLatestRelease("stable")).rejects.toThrow();
    expect(store.size).toBe(0);
  });

  it("drops malformed assets and keeps the healthy ones", async () => {
    stubStorage();
    const good = makeAsset("T3-Code-0.1.13-arm64.dmg");
    stubFetch(
      makeRelease({
        assets: [
          null,
          "str",
          { name: "", browser_download_url: "https://example.com/empty-name" },
          { name: "no-url" },
          makeAsset("http.exe", "http://example.com/http.exe"),
          makeAsset("relative.exe", "/relative.exe"),
          makeAsset("js.exe", "javascript:alert(1)"),
          good,
        ],
      }),
    );

    const release = await fetchLatestRelease("stable");
    expect(release.assets).toEqual([good]);
  });

  it("trims the tag name", async () => {
    stubStorage();
    stubFetch(makeRelease({ tag_name: "  v0.1.13  " }));

    await expect(fetchLatestRelease("stable")).resolves.toMatchObject({ tag_name: "v0.1.13" });
  });
});

describe("fetchLatestRelease nightly", () => {
  it("skips drafts, assetless, and invalid entries to find the first valid nightly", async () => {
    const store = stubStorage();
    const valid = makeNightly({ tag_name: "v0.1.12-nightly.20261207.1" });
    stubFetch([
      null,
      "junk",
      makeNightly({ draft: true }),
      makeNightly({ assets: [] }),
      makeNightly({ published_at: "garbage" }),
      makeNightly({ html_url: "http://github.com/x" }),
      makeNightly({ assets: [makeAsset("a.exe", "http://example.com/a.exe")] }),
      makeRelease(),
      valid,
      makeNightly({ tag_name: "v0.1.11-nightly.20261206.1" }),
    ]);

    await expect(fetchLatestRelease("nightly")).resolves.toEqual(valid);
    expect(JSON.parse(store.get(NIGHTLY_KEY)!)).toEqual({ cachedAt: NOW, release: valid });
  });

  it("throws cleanly and caches nothing when no nightly entry is valid", async () => {
    const store = stubStorage();
    stubFetch([null, makeNightly({ draft: true }), makeNightly({ assets: [] }), makeRelease()]);

    await expect(fetchLatestRelease("nightly")).rejects.toThrow("nightly");
    expect(store.size).toBe(0);
  });

  it("throws when the release list is not an array", async () => {
    const store = stubStorage();
    stubFetch({ message: "oops" });

    await expect(fetchLatestRelease("nightly")).rejects.toThrow();
    expect(store.size).toBe(0);
  });

  it("does not cache a failed HTTP response", async () => {
    const store = stubStorage();
    stubFetch({ message: "rate limited" }, 403);

    await expect(fetchLatestRelease("nightly")).rejects.toThrow("403");
    expect(store.size).toBe(0);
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
});
