import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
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
  const feedUrl = "https://downloads.bpafreereceipts.com/desktop/latest-mac.yml";
  const feed = (version: string) =>
    new Response(`version: ${version}\nfiles:\n  - url: S3-Code-${version}-arm64.zip\n`);

  it("reads the newest release from S3 Code's feed, not GitHub", async () => {
    const fetchMock = vi.fn(async (url: string) =>
      url === feedUrl ? feed("1.0.0-s3.2") : new Response(null, { status: 404 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    expect(await findEnvironmentUpdate("1.0.0-s3.1", signal)).toBe("1.0.0-s3.2");
    expect(await findEnvironmentUpdate("1.0.0-s3.2", signal)).toBeNull();
    expect(await findEnvironmentUpdate("1.0.0-s3.10", signal)).toBeNull();
    expect(fetchMock.mock.calls.every(([url]) => url === feedUrl)).toBe(true);
  });

  it("reports failed checks instead of claiming the server is current", async () => {
    for (const status of [403, 429]) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status })));
      await expect(findEnvironmentUpdate("1.0.0", signal)).rejects.toThrow(String(status));
    }
    // S3 Code publishes only stable releases.
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(feed("1.0.0")));
    await expect(findEnvironmentUpdate("1.0.0-nightly.20260923.1", signal)).rejects.toThrow(
      "No nightly release",
    );
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("<html>not a feed</html>")));
    await expect(findEnvironmentUpdate("1.0.0", signal)).rejects.toThrow();
  });
});
