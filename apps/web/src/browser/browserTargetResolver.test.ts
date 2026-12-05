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
    expect(() =>
      resolveReachableExternalServerUrl(environmentId, "http://app.localhost:5173/dash"),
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

  it("maps discovered loopback servers onto a remote environment host", async () => {
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "http://192.168.1.25:3773" });
    const { resolveDiscoveredServerUrl } = await import("./browserTargetResolver");
    const environmentId = EnvironmentId.make("environment-1");
    expect(resolveDiscoveredServerUrl(environmentId, "localhost:3000/app")).toBe(
      "http://192.168.1.25:3000/app",
    );
    expect(resolveDiscoveredServerUrl(environmentId, "http://app.localhost:5173/dash")).toBe(
      "http://192.168.1.25:5173/dash",
    );
    expect(resolveDiscoveredServerUrl(environmentId, "http://127.0.0.2:5173/")).toBe(
      "http://192.168.1.25:5173/",
    );
  });

  it("preserves *.localhost and 127/8 hosts on local web environments while rewriting localhost aliases", async () => {
    const { resolveDiscoveredServerUrl, resolveReachableExternalServerUrl } =
      await import("./browserTargetResolver");
    const environmentId = EnvironmentId.make("environment-1");
    for (const httpBaseUrl of ["http://localhost:3773", "http://t3.localhost:3773"]) {
      readPreparedConnection.mockReturnValue({ httpBaseUrl });
      for (const url of ["http://app.localhost:5173/dash", "http://127.0.0.2:5173/"]) {
        expect(resolveDiscoveredServerUrl(environmentId, url), `${httpBaseUrl} -> ${url}`).toBe(
          url,
        );
        expect(
          resolveReachableExternalServerUrl(environmentId, url),
          `${httpBaseUrl} -> ${url}`,
        ).toBe(url);
      }
      for (const [input, expected] of [
        ["http://127.0.0.1:5173/", "http://localhost:5173/"],
        ["http://[::1]:5173/", "http://localhost:5173/"],
        ["0.0.0.0:3000/app", "http://localhost:3000/app"],
      ] as const) {
        expect(resolveDiscoveredServerUrl(environmentId, input), `${httpBaseUrl} -> ${input}`).toBe(
          expected,
        );
        expect(
          resolveReachableExternalServerUrl(environmentId, input),
          `${httpBaseUrl} -> ${input}`,
        ).toBe(expected);
      }
    }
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
});
