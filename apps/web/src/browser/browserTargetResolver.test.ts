<<<<<<< HEAD
import { EnvironmentId, type DesktopPortForward } from "@t3tools/contracts";
import { isPrivateNetworkHost, isPublicFaviconHost } from "@t3tools/shared/hostClassification";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
||||||| 163c174803
import { EnvironmentId } from "@t3tools/contracts";
import { isPrivateNetworkHost, isPublicFaviconHost } from "@t3tools/shared/hostClassification";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
=======
import { EnvironmentId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
>>>>>>> 48308f146c

const readPreparedConnection = vi.fn();
const readPortForwards = vi.fn<() => ReadonlyArray<DesktopPortForward>>();
const env = vi.hoisted(() => ({ isElectron: false }));

vi.mock("~/state/session", () => ({ readPreparedConnection }));
vi.mock("~/state/environments", () => ({ readEnvironment: vi.fn() }));
vi.mock(import("~/state/portForwards"), async (original) => ({
  ...(await original()),
  readPortForwards,
}));
vi.mock("~/env", () => env);

describe("iter8 external page routes", () => {
  const environmentId = EnvironmentId.make("environment-1");
  const differentEnvironmentId = EnvironmentId.make("environment-2");
  const url = "http://design.localhost:3991/docs?x=1#top";
  const remoteTarget = { _tag: "BearerConnectionTarget", connectionId: "saved:remote" };
  const forward = { environmentId, remotePort: 3991, localPort: 45000 };
  const unreachable = { kind: "unavailable", reason: "unreachable" };
  const noForward = { kind: "unavailable", reason: "no-forward" };

  beforeEach(() => {
    readPreparedConnection.mockReset().mockReturnValue({
      httpBaseUrl: "https://relay.example.com",
      target: remoteTarget,
    });
    readPortForwards.mockReset().mockReturnValue([]);
    env.isElectron = false;
  });

  afterEach(() => {
    env.isElectron = false;
  });

  describe("any client", () => {
    it("is unreachable when the address is not an iter8 page", async () => {
      const { resolveIter8PageExternalUrl } = await import("./browserTargetResolver");
      for (const electron of [false, true]) {
        env.isElectron = electron;
        readPreparedConnection.mockReturnValue({
          httpBaseUrl: "http://localhost:3773",
          target: { _tag: "PrimaryConnectionTarget" },
        });
        readPortForwards.mockReturnValue([forward]);
        expect(resolveIter8PageExternalUrl(environmentId, "http://localhost:3991")).toEqual(
          unreachable,
        );
        expect(resolveIter8PageExternalUrl(environmentId, "https://example.com/")).toEqual(
          unreachable,
        );
      }
    });

    it("is unreachable without a prepared connection even if a forward remains listed", async () => {
      const { resolveIter8PageExternalUrl } = await import("./browserTargetResolver");
      readPreparedConnection.mockReturnValue(null);
      readPortForwards.mockReturnValue([forward]);
      for (const electron of [false, true]) {
        env.isElectron = electron;
        expect(resolveIter8PageExternalUrl(environmentId, url)).toEqual(unreachable);
      }
    });
  });

  describe("web client", () => {
    it.each([
      ["localhost", "http://localhost:3773"],
      ["127.0.0.1", "http://127.0.0.1:3773"],
      ["[::1]", "http://[::1]:3773"],
    ])("opens the address unchanged when the environment is on %s", async (_name, httpBaseUrl) => {
      const { resolveIter8PageExternalUrl } = await import("./browserTargetResolver");
      readPreparedConnection.mockReturnValue({ httpBaseUrl, target: remoteTarget });
      expect(resolveIter8PageExternalUrl(environmentId, url)).toEqual({ kind: "open", url });
    });

    it.each([
      ["a public relay host", "https://relay.example.com", remoteTarget],
      ["a private network address", "http://192.168.1.25:3773", remoteTarget],
      [
        "a private network address on the primary connection",
        "http://192.168.1.25:3773",
        { _tag: "PrimaryConnectionTarget" },
      ],
    ])("is unreachable when the environment is on %s", async (_name, httpBaseUrl, target) => {
      const { resolveIter8PageExternalUrl } = await import("./browserTargetResolver");
      readPreparedConnection.mockReturnValue({ httpBaseUrl, target });
      readPortForwards.mockReturnValue([forward]);
      expect(resolveIter8PageExternalUrl(environmentId, url)).toEqual(unreachable);
    });
  });

  describe("desktop client", () => {
    beforeEach(() => {
      env.isElectron = true;
    });

    it.each([
      [
        "the primary environment",
        { httpBaseUrl: "http://localhost:3773", target: { _tag: "PrimaryConnectionTarget" } },
      ],
      [
        "a local WSL environment",
        {
          httpBaseUrl: "http://172.24.66.27:3773",
          target: { _tag: "BearerConnectionTarget", connectionId: "local:wsl:Ubuntu" },
        },
      ],
    ])(
      "opens the address unchanged for %s, with or without a forward",
      async (_name, connection) => {
        const { resolveIter8PageExternalUrl } = await import("./browserTargetResolver");
        readPreparedConnection.mockReturnValue(connection);
        expect(resolveIter8PageExternalUrl(environmentId, url)).toEqual({ kind: "open", url });
        readPortForwards.mockReturnValue([forward]);
        expect(resolveIter8PageExternalUrl(environmentId, url)).toEqual({ kind: "open", url });
      },
    );

    it("opens the current forward for this environment and exact port", async () => {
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
      expect(resolveIter8PageExternalUrl(environmentId, url)).toEqual(noForward);
    });

    it.each([
      [1, 65535, "http://design.localhost:1/", "http://design.localhost:65535/"],
      [65535, 1, "http://design.localhost:65535/", "http://design.localhost:1/"],
      [3991, 3991, "http://design.localhost:3991/", "http://design.localhost:3991/"],
    ])(
      "swaps only the port for a forward from port %i to %i",
      async (remotePort, localPort, pageUrl, expected) => {
        const { resolveIter8PageExternalUrl } = await import("./browserTargetResolver");
        readPortForwards.mockReturnValue([{ environmentId, remotePort, localPort }]);
        expect(resolveIter8PageExternalUrl(environmentId, pageUrl)).toEqual({
          kind: "open",
          url: expected,
        });
      },
    );

    it.each([
      ["no forwards", []],
      [
        "a forward for another environment",
        [{ ...forward, environmentId: differentEnvironmentId }],
      ],
      ["a forward for the preceding port", [{ ...forward, remotePort: 3990 }]],
      ["a forward for the following port", [{ ...forward, remotePort: 3992 }]],
    ])("returns no-forward for a remote environment with %s", async (_name, forwards) => {
      const { resolveIter8PageExternalUrl } = await import("./browserTargetResolver");
      readPortForwards.mockReturnValue(forwards);
      expect(resolveIter8PageExternalUrl(environmentId, url)).toEqual(noForward);
    });

    it("keeps the page hostname for a private-address remote environment", async () => {
      const { resolveIter8PageExternalUrl } = await import("./browserTargetResolver");
      readPreparedConnection.mockReturnValue({
        httpBaseUrl: "http://192.168.1.25:3773",
        target: remoteTarget,
      });
      expect(resolveIter8PageExternalUrl(environmentId, url)).toEqual(noForward);
      readPortForwards.mockReturnValue([forward]);
      expect(resolveIter8PageExternalUrl(environmentId, url)).toEqual({
        kind: "open",
        url: "http://design.localhost:45000/docs?x=1#top",
      });
    });
  });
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
    expect(() => resolveReachableExternalServerUrl(environmentId, "http://[::]:8000/")).toThrow();
    readPreparedConnection.mockReturnValue(undefined);
    expect(() =>
      resolveReachableExternalServerUrl(environmentId, "http://localhost:3000/docs"),
    ).toThrow();
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "http://192.168.1.25:3773" });
    expect(
      resolveReachableExternalServerUrl(environmentId, "http://localhost:3000/docs?x=1#top"),
    ).toBe("http://192.168.1.25:3000/docs?x=1#top");
    expect(resolveReachableExternalServerUrl(environmentId, "http://[::]:8000/")).toBe(
      "http://192.168.1.25:8000/",
    );
  });

  it("maps discovered loopback servers onto a remote environment host", async () => {
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "http://192.168.1.25:3773" });
    const { resolveDiscoveredServerUrl } = await import("./browserTargetResolver");
    expect(
      resolveDiscoveredServerUrl(EnvironmentId.make("environment-1"), "localhost:3000/app"),
    ).toBe("http://192.168.1.25:3000/app");
  });

  it("keeps an explicit loopback host when the web client reaches the environment on loopback", async () => {
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "http://127.0.0.1:3773" });
    const { resolveReachableExternalServerUrl } = await import("./browserTargetResolver");
    const environmentId = EnvironmentId.make("environment-1");
    expect(
      resolveReachableExternalServerUrl(environmentId, "http://127.0.0.1:8081/config?q=1#top"),
    ).toBe("http://127.0.0.1:8081/config?q=1#top");
    expect(resolveReachableExternalServerUrl(environmentId, "http://[::1]:8081/config")).toBe(
      "http://[::1]:8081/config",
    );
    expect(resolveReachableExternalServerUrl(environmentId, "http://0.0.0.0:8081/config")).toBe(
      "http://localhost:8081/config",
    );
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
      readPreparedConnection.mockReturnValue({
        httpBaseUrl: "http://127.0.0.1:43123",
        target: { _tag: "SshConnectionTarget" },
      });
      expect(
        resolveExternalServerUrl(EnvironmentId.make("environment-1"), "http://[::1]:8081/config"),
      ).toBe("http://localhost:8081/config");
    } finally {
      env.isElectron = false;
    }
  });
});
