import {
  AuthOrchestrationOperateScope,
  type ExecutionEnvironmentPlatformOs,
} from "@t3tools/contracts";
import { cliArchiveFileName, type CliArchivePlatformKey } from "@t3tools/shared/cliRelease";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { canMaintainEnvironment, findEnvironmentUpdate } from "./environment-maintenance";

afterEach(() => vi.unstubAllGlobals());

describe("environment maintenance access", () => {
  it("requires a connected authenticated session with operate permission", () => {
    const session = {
      authenticated: true,
      auth: {
        policy: "remote-reachable" as const,
        bootstrapMethods: [],
        sessionMethods: [],
        sessionCookieName: "session",
      },
      scopes: [AuthOrchestrationOperateScope],
    };
    expect(canMaintainEnvironment(session, true)).toBe(true);
    expect(canMaintainEnvironment(session, false)).toBe(false);
    expect(canMaintainEnvironment({ ...session, authenticated: false }, true)).toBe(false);
    expect(canMaintainEnvironment({ ...session, scopes: [] }, true)).toBe(false);
    const { scopes: _, ...legacy } = session;
    expect(canMaintainEnvironment(legacy, true)).toBe(false);
    expect(canMaintainEnvironment(null, true)).toBe(false);
  });

  it.each([
    { permissions: ["environment:maintain"], expected: true },
    { permissions: ["providers:manage"], expected: false },
    { permissions: [], expected: false },
  ] as const)(
    "honors exact permissions over legacy scopes: $permissions",
    ({ permissions, expected }) => {
      expect(
        canMaintainEnvironment(
          {
            authenticated: true,
            auth: {
              policy: "remote-reachable",
              bootstrapMethods: [],
              sessionMethods: [],
              sessionCookieName: "session",
              serverUpdateScope: "environment:maintain",
            },
            scopes: ["orchestration:operate"],
            permissions,
          },
          true,
        ),
      ).toBe(expected);
    },
  );
});

describe("environment release checks", () => {
  const signal = new AbortController().signal;
  const forkReleases = "https://github.com/YmSaki/t3codeJP/releases";
  const forkIndex = "https://api.github.com/repos/YmSaki/t3codeJP/releases?per_page=100";
  const feed = (releasePage: string, ...tags: ReadonlyArray<string>) =>
    new Response(
      `<feed><id>tag:github.com,2008:${releasePage}</id>${tags
        .map((tag) => `<entry><id>tag:github.com,2008:Repository/1/${tag}</id></entry>`)
        .join("")}</feed>`,
    );
  const linux = { os: "linux", arch: "x64" } as const;
  const release = (
    version: string,
    keys: ReadonlyArray<CliArchivePlatformKey> = ["linux-x64"],
    draft = false,
  ) => ({
    tag_name: `v${version}`,
    draft,
    assets: keys.map((key) => ({ name: cliArchiveFileName(version, key) })),
  });

  it("keeps nightly and preview hosts on their channel, using the API only to confirm an update", async () => {
    const fetchRelease = vi.fn(async (url: string) => {
      if (url === `${forkReleases}.atom`) {
        return feed(
          forkReleases,
          "desktop-preview",
          "v1.0.0-preview.20260924.3",
          "v1.0.0-nightly.20260924.2",
          "v1.0.0",
          "v1.0.0-nightly.20260923.1",
        );
      }
      if (url === `${forkIndex}&page=1`) {
        return Response.json(
          ["1.0.0-preview.20260924.3", "1.0.0-nightly.20260924.2", "1.0.0"].map((version) =>
            release(version),
          ),
        );
      }
      throw new Error(`Unexpected release request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchRelease);
    expect(await findEnvironmentUpdate("1.0.0-nightly.20260923.1", linux, signal)).toBe(
      "1.0.0-nightly.20260924.2",
    );
    expect(await findEnvironmentUpdate("1.0.0-preview.20260923.1", linux, signal)).toBe(
      "1.0.0-preview.20260924.3",
    );
    fetchRelease.mockClear();
    expect(await findEnvironmentUpdate("1.0.0-nightly.20260924.2", linux, signal)).toBeNull();
    expect(await findEnvironmentUpdate("1.0.0-preview.20260925.1", linux, signal)).toBeNull();
    // Current hosts stay off the anonymous API quota shared by devices on the same network.
    expect(fetchRelease.mock.calls.map(([url]) => url)).toEqual([
      `${forkReleases}.atom`,
      `${forkReleases}.atom`,
    ]);
  });

  it("finds a published preview beyond the ten-entry feed and first API page", async () => {
    const nightlies = Array.from({ length: 10 }, (_, i) => `v1.0.0-nightly.20260930.${i}`);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === `${forkReleases}.atom`) return feed(forkReleases, ...nightlies);
        if (url === `${forkIndex}&page=1`) {
          return Response.json(Array.from({ length: 100 }, () => release("2.0.0")));
        }
        if (url === `${forkIndex}&page=2`) {
          return Response.json([
            release("1.0.0-preview.20260925.1", undefined, true),
            release("1.0.0-preview.20260924.3"),
          ]);
        }
        throw new Error(`Unexpected release request: ${url}`);
      }),
    );
    expect(await findEnvironmentUpdate("1.0.0-preview.20260923.1", linux, signal)).toBe(
      "1.0.0-preview.20260924.3",
    );
  });

  it("offers only a release with the environment's archive, checking assets the feeds omit", async () => {
    const windowsOnly = ["win32-x64", "win32-arm64", "linux-x64", "linux-arm64"] as const;
    const everywhere = [...windowsOnly, "darwin-arm64"] as const;
    const nightly = "1.0.1-nightly.20261001.1";
    const oldNightly = "1.0.0-nightly.20260930.1";
    const fetchRelease = vi.fn(async (url: string) => {
      switch (url) {
        case `${forkReleases}/latest`:
          return Response.json({ tag_name: "v1.0.1" });
        case `${forkReleases}.atom`:
          return feed(forkReleases, `v${nightly}`, `v${oldNightly}`);
        case `${forkIndex}&page=1`:
          return Response.json([
            release(nightly, windowsOnly),
            release("1.0.1", windowsOnly),
            release(oldNightly, everywhere),
            release("1.0.0", everywhere),
          ]);
        default:
          throw new Error(`Unexpected release request: ${url}`);
      }
    });
    vi.stubGlobal("fetch", fetchRelease);
    const check = (version: string, os: ExecutionEnvironmentPlatformOs, arch: "arm64" | "x64") =>
      findEnvironmentUpdate(version, { os, arch }, signal);

    // No CLI archive is built for these, so no release can be confirmed for them.
    for (const [os, arch] of [
      ["darwin", "x64"],
      ["unknown", "arm64"],
    ] as const) {
      await expect(check("1.0.0", os, arch)).rejects.toThrow("not published");
    }
    expect(fetchRelease).not.toHaveBeenCalled();
    expect(await check("1.0.0", "darwin", "arm64")).toBeNull();
    expect(await check("1.0.0", "linux", "x64")).toBe("1.0.1");
    expect(await check("1.0.0", "windows", "x64")).toBe("1.0.1");
    fetchRelease.mockClear();
    expect(await check(oldNightly, "darwin", "arm64")).toBeNull();
    expect(fetchRelease.mock.calls.map(([url]) => url)).toEqual([
      `${forkReleases}.atom`,
      `${forkIndex}&page=1`,
    ]);
    expect(await check(oldNightly, "windows", "arm64")).toBe(nightly);
  });

  it("reports failed checks instead of claiming the server is current", async () => {
    for (const status of [403, 429]) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status })));
      await expect(findEnvironmentUpdate("1.0.0", linux, signal)).rejects.toThrow(String(status));
    }
    const upstreamReleases = "https://github.com/pingdotgg/t3code/releases";
    const upstreamNightly = "v1.0.0-nightly.20260924.2";
    const fetchRelease = vi.fn(async (url: string) => {
      switch (url) {
        case `${forkReleases}/latest`:
          return new Response(null, { status: 404 });
        case `${forkReleases}.atom`:
          return feed(forkReleases, "v1.0.0");
        case `${forkIndex}&page=1`:
          return Response.json([{ tag_name: "v1.0.0" }]);
        case `${upstreamReleases}/latest`:
          return Response.json({ tag_name: "v2.0.0" });
        case `${upstreamReleases}.atom`:
          return feed(upstreamReleases, upstreamNightly);
        case "https://api.github.com/repos/pingdotgg/t3code/releases?per_page=100&page=1":
          return Response.json([{ tag_name: upstreamNightly }]);
        default:
          throw new Error(`Unexpected release request: ${url}`);
      }
    });
    vi.stubGlobal("fetch", fetchRelease);
    await expect(findEnvironmentUpdate("1.0.0", linux, signal)).rejects.toThrow("404");
    await expect(findEnvironmentUpdate("1.0.0-nightly.20260923.1", linux, signal)).rejects.toThrow(
      "No nightly release",
    );
    expect(fetchRelease.mock.calls.map(([url]) => url)).toEqual([
      `${forkReleases}/latest`,
      `${forkReleases}.atom`,
      `${forkIndex}&page=1`,
    ]);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ error: "invalid" })));
    await expect(findEnvironmentUpdate("1.0.0", linux, signal)).rejects.toThrow();
  });
});
