import { EnvironmentId, type DesktopPortForward } from "@t3tools/contracts";
import { isPrivateNetworkHost, isPublicFaviconHost } from "@t3tools/shared/hostClassification";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const readPreparedConnection = vi.fn();
const readEnvironment = vi.fn();
const readPortForwards = vi.fn<() => ReadonlyArray<DesktopPortForward>>();
const env = vi.hoisted(() => ({ isElectron: false }));

vi.mock("~/state/session", () => ({ readPreparedConnection }));
vi.mock("~/state/environments", () => ({ readEnvironment }));
vi.mock(import("~/state/portForwards"), async (original) => ({
  ...(await original()),
  readPortForwards,
}));
vi.mock("~/env", () => env);

describe("iter8 external page routes", () => {
  const environmentId = EnvironmentId.make("environment-1");
  const differentEnvironmentId = EnvironmentId.make("environment-2");
  const url = "http://design.localhost:3991/docs?x=1#top";
  const target = { _tag: "BearerConnectionTarget", connectionId: "saved:remote" };
  const forward = { environmentId, remotePort: 3991, localPort: 45000 };

  beforeEach(() => {
    readPreparedConnection.mockReset().mockReturnValue({
      httpBaseUrl: "https://relay.example.com",
      target,
    });
    readEnvironment.mockReset().mockReturnValue(null);
    readPortForwards.mockReset().mockReturnValue([]);
  });

  it("uses the current forward for this environment and exact port", async () => {
    const { resolveIter8PageExternalUrl } = await import("./browserTargetResolver");
    readPortForwards.mockReturnValue([
      { ...forward, environmentId: differentEnvironmentId, localPort: 45001 },
      { ...forward, remotePort: 3990, localPort: 45002 },
      { ...forward, remotePort: 3992, localPort: 45003 },
      forward,
    ]);
    const forwarded = { kind: "open", url: "http://design.localhost:45000/docs?x=1#top" };
    expect(resolveIter8PageExternalUrl(environmentId, url)).toEqual(forwarded);
    expect(resolveIter8PageExternalUrl(environmentId, url)).toEqual(forwarded);

    readPortForwards.mockReturnValue([{ ...forward, localPort: 45004 }]);
    expect(resolveIter8PageExternalUrl(environmentId, url)).toEqual({
      kind: "open",
      url: "http://design.localhost:45004/docs?x=1#top",
    });
    readPortForwards.mockReturnValue([]);
    expect(resolveIter8PageExternalUrl(environmentId, url)).toEqual({
      kind: "unavailable",
      reason: "no-forward",
    });
  });

  it.each([
    [1, 65535, "http://design.localhost:1/", "http://design.localhost:65535/"],
    [65535, 1, "http://design.localhost:65535/", "http://design.localhost:1/"],
    [3991, 3991, "http://design.localhost:3991/", "http://design.localhost:3991/"],
  ])(
    "opens a matching forward from port %i to %i",
    async (remotePort, localPort, url, expected) => {
      const { resolveIter8PageExternalUrl } = await import("./browserTargetResolver");
      readPortForwards.mockReturnValue([{ environmentId, remotePort, localPort }]);
      expect(resolveIter8PageExternalUrl(environmentId, url)).toEqual({
        kind: "open",
        url: expected,
      });
    },
  );

  it.each([
    ["no forwards", []],
    ["a forward for another environment", [{ ...forward, environmentId: differentEnvironmentId }]],
    ["a forward for the preceding port", [{ ...forward, remotePort: 3990 }]],
    ["a forward for the following port", [{ ...forward, remotePort: 3992 }]],
  ])("returns no-forward with %s", async (_name, forwards) => {
    const { resolveIter8PageExternalUrl } = await import("./browserTargetResolver");
    readPortForwards.mockReturnValue(forwards);
    expect(resolveIter8PageExternalUrl(environmentId, url)).toEqual({
      kind: "unavailable",
      reason: "no-forward",
    });
  });

  it("does not replace the hostname with an environment's private address", async () => {
    const { resolveIter8PageExternalUrl } = await import("./browserTargetResolver");
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "http://192.168.1.25:3773", target });
    expect(resolveIter8PageExternalUrl(environmentId, url)).toEqual({
      kind: "unavailable",
      reason: "no-forward",
    });
  });

  it("returns unreachable without an environment route even if a forward remains listed", async () => {
    const { resolveIter8PageExternalUrl } = await import("./browserTargetResolver");
    readPreparedConnection.mockReturnValue(null);
    readPortForwards.mockReturnValue([forward]);
    expect(resolveIter8PageExternalUrl(environmentId, url)).toEqual({
      kind: "unavailable",
      reason: "unreachable",
    });
  });

  it("opens the primary environment's address unchanged without a forward", async () => {
    const { resolveIter8PageExternalUrl } = await import("./browserTargetResolver");
    readPreparedConnection.mockReturnValue({
      httpBaseUrl: "http://localhost:3773",
      target: { _tag: "PrimaryConnectionTarget" },
    });
    const primaryUrl = "http://design.localhost:3991";
    expect(resolveIter8PageExternalUrl(environmentId, primaryUrl)).toEqual({
      kind: "open",
      url: primaryUrl,
    });
    expect(resolveIter8PageExternalUrl(environmentId, "http://localhost:3991")).toEqual({
      kind: "unavailable",
      reason: "unreachable",
    });
  });

  it.each([
    { desktop: true, enabled: true, policyDenies: false, opens: true },
    { desktop: true, enabled: false, policyDenies: false, opens: false },
    { desktop: true, enabled: true, policyDenies: true, opens: false },
    { desktop: false, enabled: true, policyDenies: false, opens: false },
  ])(
    "routes desktop=$desktop tunnel enabled=$enabled policy denies=$policyDenies",
    async ({ desktop, enabled, policyDenies, opens }) => {
      const { resolveIter8PageExternalUrl } = await import("./browserTargetResolver");
      readEnvironment.mockReturnValue({
        entry: { target },
        serverConfig: {
          settings: { enablePreviewTunnel: enabled },
          managedPolicy: { limits: { previewTunnel: !policyDenies } },
        },
      });
      env.isElectron = desktop;
      vi.stubGlobal("window", { desktopBridge: { preview: {} } });
      try {
        expect(resolveIter8PageExternalUrl(environmentId, url)).toEqual(
          opens ? { kind: "open", url } : { kind: "unavailable", reason: "no-forward" },
        );
      } finally {
        vi.unstubAllGlobals();
        env.isElectron = false;
      }
    },
  );
});

describe("browser target resolver", () => {
  beforeEach(() => readPreparedConnection.mockReset());

  it("refuses public relay hosts until the authenticated gateway exists", async () => {
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "https://relay.example.com" });
    const { resolveDiscoveredServerUrl } = await import("./browserTargetResolver");
    expect(
      resolveDiscoveredServerUrl(EnvironmentId.make("environment-1"), "http://localhost:5173"),
    ).toBe("http://localhost:5173");
  });

  it("refuses a system-browser localhost URL the client has no route to", async () => {
    const { resolveReachableExternalServerUrl } = await import("./browserTargetResolver");
    const environmentId = EnvironmentId.make("environment-1");
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "https://relay.example.com" });
    expect(() =>
      resolveReachableExternalServerUrl(environmentId, "http://localhost:3000/docs"),
    ).toThrow();
    readPreparedConnection.mockReturnValue(undefined);
    expect(() =>
      resolveReachableExternalServerUrl(environmentId, "http://localhost:3000/docs"),
    ).toThrow();
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "http://192.168.1.25:3773" });
    expect(
      resolveReachableExternalServerUrl(environmentId, "http://localhost:3000/docs?x=1#top"),
    ).toBe("http://192.168.1.25:3000/docs?x=1#top");
  });

  it("normalizes schemeless localhost server-picker values", async () => {
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "http://localhost:3773" });
    const { resolveDiscoveredServerUrl } = await import("./browserTargetResolver");
    expect(resolveDiscoveredServerUrl(EnvironmentId.make("environment-1"), "localhost:5173")).toBe(
      "http://localhost:5173/",
    );
    expect(
      resolveDiscoveredServerUrl(EnvironmentId.make("environment-1"), "0.0.0.0:3000/app"),
    ).toBe("http://localhost:3000/app");
  });

  it("maps discovered loopback servers onto a remote environment host", async () => {
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "http://192.168.1.25:3773" });
    const { resolveDiscoveredServerUrl } = await import("./browserTargetResolver");
    expect(
      resolveDiscoveredServerUrl(EnvironmentId.make("environment-1"), "localhost:3000/app"),
    ).toBe("http://192.168.1.25:3000/app");
  });

  it("keeps localhost for servers on the desktop's own WSL or primary backend", async () => {
    // WSL NAT advertises a distro IP, but loopback-bound servers only answer on localhost.
    const { resolveDiscoveredServerUrl, resolveExternalServerUrl } =
      await import("./browserTargetResolver");
    env.isElectron = true;
    try {
      for (const target of [
        { _tag: "BearerConnectionTarget", connectionId: "local:wsl:Ubuntu" },
        { _tag: "PrimaryConnectionTarget" },
      ]) {
        readPreparedConnection.mockReturnValue({ httpBaseUrl: "http://172.24.66.27:3773", target });
        expect(
          resolveDiscoveredServerUrl(EnvironmentId.make("environment-1"), "localhost:3001/"),
        ).toBe("http://localhost:3001/");
      }
      readPreparedConnection.mockReturnValue({
        httpBaseUrl: "http://192.168.1.25:3773",
        target: { _tag: "BearerConnectionTarget", connectionId: "saved:remote" },
      });
      // The webview's partition tunnels to the environment; the system browser has no tunnel.
      expect(
        resolveDiscoveredServerUrl(EnvironmentId.make("environment-1"), "localhost:3001/"),
      ).toBe("http://localhost:3001/");
      expect(resolveExternalServerUrl(EnvironmentId.make("environment-1"), "localhost:3001/")).toBe(
        "http://192.168.1.25:3001/",
      );
    } finally {
      env.isElectron = false;
    }
  });

  it("classifies exact private IPv4 and IPv6 boundaries", async () => {
    const privateHosts = [
      "0.0.0.0",
      "10.0.0.0",
      "10.255.255.255",
      "100.64.0.0",
      "100.127.255.255",
      "127.0.0.0",
      "127.255.255.255",
      "169.254.0.0",
      "169.254.255.255",
      "172.16.0.0",
      "172.31.255.255",
      "192.168.0.0",
      "192.168.255.255",
      "198.18.0.0",
      "198.19.255.255",
      "fc00::",
      "fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
      "fe80::",
      "febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
      "::ffff:192.168.1.1",
      "localhost.",
      "localhost..",
      "devbox.",
      "devbox..",
      "printer.local.",
      "printer.local..",
      "printer.home.arpa.",
      "printer.home.arpa..",
      "devbox.example.ts.net.",
      "devbox.example.ts.net..",
    ];
    const publicHosts = [
      "1.0.0.0",
      "100.63.255.255",
      "100.128.0.0",
      "169.253.255.255",
      "169.255.0.0",
      "172.15.255.255",
      "172.32.0.0",
      "192.167.255.255",
      "192.169.0.0",
      "198.17.255.255",
      "198.20.0.0",
      "fbff:ffff::",
      "fec0::",
      "2001:4860:4860::8888",
      "::ffff:8.8.8.8",
      "example.com.",
    ];
    expect(privateHosts.filter((host) => !isPrivateNetworkHost(host))).toEqual([]);
    expect(publicHosts.filter(isPrivateNetworkHost)).toEqual([]);
  });

  it("allows only globally routable hosts to reach a public favicon provider", async () => {
    const nonPublic = [
      "192.0.0.0",
      "192.0.0.255",
      "192.0.2.0",
      "192.0.2.255",
      "192.88.99.0",
      "192.88.99.255",
      "198.51.100.0",
      "198.51.100.255",
      "203.0.113.0",
      "203.0.113.255",
      "224.0.0.0",
      "255.255.255.255",
      "::2",
      "100::",
      "100::ffff:ffff:ffff:ffff",
      "100:0:0:1::",
      "100:0:0:1:ffff:ffff:ffff:ffff",
      "64:ff9b:1::1",
      "64:ff9b::a00:1",
      "64:ff9b::7f00:1",
      "64:ff9b::c0a8:101",
      "64:ff9b::c000:201",
      "2001:5::1",
      "2001:2::",
      "2001:2:0:ffff:ffff:ffff:ffff:ffff",
      "2001:db8::",
      "2001:db8:ffff:ffff:ffff:ffff:ffff:ffff",
      "3fff::",
      "3fff:fff:ffff:ffff:ffff:ffff:ffff:ffff",
      "5f00::1",
      "fec0::",
      "ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
      "::ffff:192.0.2.1",
      "app.test",
      "app.test..",
      "printer.local..",
      "printer.home.arpa..",
      "devbox.example.ts.net..",
      "127.0.0.1..",
      "127.1..",
      "10.1..",
      "172.16.1..",
      "192.168.1..",
      "service.internal",
      "hidden.onion",
    ];
    const publicHosts = [
      "191.255.255.255",
      "192.0.1.255",
      "192.0.3.0",
      "198.51.99.255",
      "198.51.101.0",
      "203.0.112.255",
      "203.0.114.0",
      "223.255.255.255",
      "1.1.1.1",
      "2001:4860:4860::8888",
      "2606:4700:4700::1111",
      "64:ff9b::808:808",
      "2001:1::1",
      "2001:3::1",
      "2001:4:112::1",
      "2001:20::1",
      "2001:30::1",
      "::ffff:8.8.8.8",
      "example.com",
      "example.com.",
    ];
    expect(nonPublic.filter(isPublicFaviconHost)).toEqual([]);
    expect(publicHosts.filter((host) => !isPublicFaviconHost(host))).toEqual([]);
  });
});
