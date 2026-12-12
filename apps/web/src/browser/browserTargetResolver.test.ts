import { EnvironmentId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const readPreparedConnection = vi.fn();
const env = vi.hoisted(() => ({ isElectron: false }));

vi.mock("~/state/session", () => ({ readPreparedConnection }));
vi.mock("~/env", () => env);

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
    const { resolveDiscoveredServerUrl, resolveSystemBrowserUrl } =
      await import("./browserTargetResolver");
    expect(
      resolveDiscoveredServerUrl(EnvironmentId.make("environment-1"), "localhost:3000/app"),
    ).toBe("http://192.168.1.25:3000/app");
    // The web client cannot tell whether that address is this computer, so a streamed tab's
    // loopback-only page keeps the URL it answers under.
    expect(
      await resolveSystemBrowserUrl(
        EnvironmentId.make("environment-1"),
        "http://app.localhost:1355/app",
        true,
        async () => "unknown",
      ),
    ).toBe("http://app.localhost:1355/app");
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
    const { resolveDiscoveredServerUrl, resolveExternalServerUrl, resolveSystemBrowserUrl } =
      await import("./browserTargetResolver");
    env.isElectron = true;
    const environmentId = EnvironmentId.make("environment-1");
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
      // The system browser resolves *.localhost on this machine, so it needs the remote address too.
      expect(resolveDiscoveredServerUrl(environmentId, "http://app.localhost:1355/app")).toBe(
        "http://app.localhost:1355/app",
      );
      for (const streamed of [false, true]) {
        expect(
          await resolveSystemBrowserUrl(
            environmentId,
            "http://app.localhost:1355/app?x=1",
            streamed,
            async () => "remote",
          ),
        ).toBe("http://192.168.1.25:1355/app?x=1");
      }
      // A saved route to this computer's own address: loopback-only servers and hostname routers
      // answer only under the original URL.
      readPreparedConnection.mockReturnValue({
        httpBaseUrl: "http://100.100.20.30:3773",
        target: { _tag: "BearerConnectionTarget", connectionId: "saved:same-machine" },
      });
      // The click waits for the probe: a pending answer is not proof of another machine.
      let settle = (_locality: "local") => {};
      const pending = resolveSystemBrowserUrl(
        environmentId,
        "http://app.localhost:1355/",
        false,
        () => new Promise((resolve) => (settle = resolve)),
      );
      settle("local");
      expect(await pending).toBe("http://app.localhost:1355/");
      // Neither is a failed probe (tunnel off, environment unreachable).
      const unknown = async () => "unknown" as const;
      for (const streamed of [false, true]) {
        expect(
          await resolveSystemBrowserUrl(
            environmentId,
            "http://app.localhost:1355/",
            streamed,
            unknown,
          ),
        ).toBe("http://app.localhost:1355/");
      }
      expect(
        await resolveSystemBrowserUrl(environmentId, "http://localhost:3001/", true, unknown),
      ).toBe("http://localhost:3001/");
      expect(
        await resolveSystemBrowserUrl(environmentId, "http://localhost:3001/", false, unknown),
      ).toBe("http://100.100.20.30:3001/");
      readPreparedConnection.mockReturnValue({
        httpBaseUrl: "http://127.0.0.1:43123",
        target: { _tag: "SshConnectionTarget" },
      });
      expect(
        await resolveSystemBrowserUrl(
          environmentId,
          "http://app.localhost:1355/",
          false,
          async () => "remote",
        ),
      ).toBe("http://app.localhost:1355/");
      expect(
        resolveExternalServerUrl(EnvironmentId.make("environment-1"), "http://[::1]:8081/config"),
      ).toBe("http://localhost:8081/config");
    } finally {
      env.isElectron = false;
    }
  });
});
