import {
  BearerConnectionProfile,
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionProfile,
  SshConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { buildRemoteOpenUrl } from "@t3tools/contracts/editor";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import { remoteFallbackEditors, resolveRemoteOpenState } from "./remoteOpen";

const environmentId = EnvironmentId.make("environment-1");

const primaryTarget = (httpBaseUrl: string) =>
  new PrimaryConnectionTarget({
    environmentId,
    label: "sol",
    httpBaseUrl,
    wsBaseUrl: httpBaseUrl.replace("http", "ws"),
  });

const sshRoute = (
  target: { readonly alias: string; readonly username: string | null },
  connectionId = "ssh-1",
) => ({
  target: new SshConnectionTarget({ environmentId, label: "sol", connectionId }),
  profile: Option.some(
    new SshConnectionProfile({
      connectionId,
      environmentId,
      label: "sol",
      target: { ...target, hostname: "sol.tail1234.ts.net", port: null },
    }),
  ),
});

const directRoute = (connectionId: string, httpBaseUrl: string) => ({
  target: new BearerConnectionTarget({ environmentId, label: "sol", connectionId }),
  profile: Option.some(
    new BearerConnectionProfile({
      connectionId,
      environmentId,
      label: "sol",
      httpBaseUrl,
      wsBaseUrl: httpBaseUrl.replace("http", "ws"),
    }),
  ),
});

const TAILSCALE_TARGETS = [
  { kind: "tailscale", host: "sol.tail1234.ts.net" },
  { kind: "mdns", host: "sol.local" },
] as const;

describe("resolveRemoteOpenState", () => {
  it("keeps exec behavior for a loopback primary target", () => {
    expect(
      resolveRemoteOpenState({
        target: primaryTarget("http://127.0.0.1:8000"),
        routes: [],
        activeRouteId: null,
        isDesktopRenderer: false,
        remoteOpenTargets: TAILSCALE_TARGETS,
        hostEnvironmentId: null,
      }),
    ).toEqual({ mode: "local-exec" });
  });

  it("uses deep links for a primary target reached over the network", () => {
    expect(
      resolveRemoteOpenState({
        target: primaryTarget("https://sol.tail1234.ts.net"),
        routes: [],
        activeRouteId: null,
        isDesktopRenderer: false,
        remoteOpenTargets: TAILSCALE_TARGETS,
        hostEnvironmentId: null,
      }),
    ).toEqual({
      mode: "remote-links",
      host: { kind: "tailscale", host: "sol.tail1234.ts.net" },
    });
  });

  it("leaves a bare desktop SSH alias for the editor to resolve through SSH config", () => {
    const state = resolveRemoteOpenState({
      target: new SshConnectionTarget({ environmentId, label: "sol", connectionId: "ssh-1" }),
      routes: [sshRoute({ alias: "sol", username: null })],
      activeRouteId: "ssh-1",
      isDesktopRenderer: true,
      remoteOpenTargets: [
        { kind: "tailscale", host: "sol.tail1234.ts.net", username: "server-user" },
      ],
      hostEnvironmentId: null,
    });
    expect(state).toEqual({ mode: "remote-links", host: { kind: "ssh-alias", host: "sol" } });
    if (state.mode !== "remote-links") throw new Error("Expected a remote link");
    expect(
      buildRemoteOpenUrl({ editor: "vscode", ...state.host, absolutePath: "/work/project" }),
    ).toBe("vscode://vscode-remote/ssh-remote+sol/work/project?windowId=_blank");
    expect(
      buildRemoteOpenUrl({ editor: "zed", ...state.host, absolutePath: "/work/project" }),
    ).toBe("zed://ssh/sol/work/project");
    expect(
      buildRemoteOpenUrl({ editor: "idea", ...state.host, absolutePath: "/work/project" }),
    ).toBe(
      "jetbrains://gateway/ssh/environment?h=sol&launchIde=true&ideHint=IU&projectHint=%2Fwork%2Fproject",
    );
  });

  it.each([
    { alias: "server", username: "admin-user" },
    { alias: "admin-user@server", username: null },
  ])("keeps one login username in editor links for $alias (username: '$username')", (sshTarget) => {
    const state = resolveRemoteOpenState({
      target: new SshConnectionTarget({ environmentId, label: "server", connectionId: "ssh-1" }),
      routes: [sshRoute(sshTarget)],
      activeRouteId: "ssh-1",
      isDesktopRenderer: true,
      remoteOpenTargets: TAILSCALE_TARGETS,
      hostEnvironmentId: null,
    });
    expect(state.mode).toBe("remote-links");
    if (state.mode !== "remote-links") throw new Error("Expected a remote link");
    expect(
      buildRemoteOpenUrl({ editor: "vscode", ...state.host, absolutePath: "/work/project" }),
    ).toBe("vscode://vscode-remote/ssh-remote+admin-user%40server/work/project?windowId=_blank");
    expect(
      buildRemoteOpenUrl({ editor: "zed", ...state.host, absolutePath: "/work/project" }),
    ).toBe("zed://ssh/admin-user@server/work/project");
    expect(
      buildRemoteOpenUrl({ editor: "idea", ...state.host, absolutePath: "/work/project" }),
    ).toBe(
      "jetbrains://gateway/ssh/environment?h=server&launchIde=true&ideHint=IU&projectHint=%2Fwork%2Fproject&u=admin-user",
    );
  });

  describe("with several routes", () => {
    const routes = [
      directRoute("tailnet", "http://100.64.1.2:3773"),
      directRoute("lan", "http://192.168.10.20:3773"),
      directRoute("mdns", "http://SOL.local:3773"),
    ];
    const remoteOpenTargets = [
      ...TAILSCALE_TARGETS,
      { kind: "lan", host: "192.168.10.20" },
    ] as const;

    it.each([
      { activeRouteId: "lan", host: { kind: "lan", host: "192.168.10.20" } },
      { activeRouteId: "mdns", host: { kind: "mdns", host: "sol.local" } },
      { activeRouteId: "tailnet", host: TAILSCALE_TARGETS[0] },
      { activeRouteId: "relay", host: TAILSCALE_TARGETS[0] },
      { activeRouteId: null, host: TAILSCALE_TARGETS[0] },
    ])("links to the host of the route in use ($activeRouteId)", ({ activeRouteId, host }) => {
      expect(
        resolveRemoteOpenState({
          target: routes[0]!.target,
          routes,
          activeRouteId,
          isDesktopRenderer: false,
          remoteOpenTargets,
          hostEnvironmentId: null,
        }),
      ).toEqual({ mode: "remote-links", host });
    });

    it("never falls back to a LAN address the client does not reach the server on", () => {
      expect(
        resolveRemoteOpenState({
          target: routes[0]!.target,
          routes,
          activeRouteId: "tailnet",
          isDesktopRenderer: false,
          remoteOpenTargets: [{ kind: "lan", host: "192.168.10.20" }],
          hostEnvironmentId: null,
        }),
      ).toEqual({ mode: "remote-unavailable" });
    });

    it("prefers the SSH route in use over an earlier saved one", () => {
      const sshRoutes = [
        sshRoute({ alias: "sol.local", username: null }, "ssh-home"),
        sshRoute({ alias: "sol.tail1234.ts.net", username: null }, "ssh-tailnet"),
      ];
      const resolve = (activeRouteId: string | null) =>
        resolveRemoteOpenState({
          target: sshRoutes[0]!.target,
          routes: sshRoutes,
          activeRouteId,
          isDesktopRenderer: true,
          remoteOpenTargets,
          hostEnvironmentId: null,
        });
      expect(resolve("ssh-tailnet")).toEqual({
        mode: "remote-links",
        host: { kind: "ssh-alias", host: "sol.tail1234.ts.net" },
      });
      expect(resolve(null)).toEqual({
        mode: "remote-links",
        host: { kind: "ssh-alias", host: "sol.local" },
      });
    });
  });

  it("reports unavailable when a remote environment advertises no hosts", () => {
    for (const remoteOpenTargets of [[], undefined] as const) {
      expect(
        resolveRemoteOpenState({
          target: new RelayConnectionTarget({ environmentId, label: "sol" }),
          routes: [],
          activeRouteId: null,
          isDesktopRenderer: false,
          remoteOpenTargets,
          hostEnvironmentId: null,
        }),
      ).toEqual({ mode: "remote-unavailable" });
    }
  });
});

describe("remoteFallbackEditors", () => {
  it("keeps the VS Code fallback for remote links on a Mac", () => {
    expect(
      remoteFallbackEditors({
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
        platform: "MacIntel",
        maxTouchPoints: 0,
      }),
    ).toEqual(["vscode"]);
  });
});

describe("buildRemoteOpenUrl", () => {
  it("adds a file position only for confirmed VS Code-family file targets", () => {
    const targets = [
      ["vscode", true, "vscode://vscode-remote/ssh-remote+sol/tmp/my%20file.md:1:1"],
      ["cursor", true, "cursor://vscode-remote/ssh-remote+sol/tmp/my%20file.md:1:1"],
      ["vscode", false, "vscode://vscode-remote/ssh-remote+sol/tmp/my%20file.md?windowId=_blank"],
      [
        "vscode",
        undefined,
        "vscode://vscode-remote/ssh-remote+sol/tmp/my%20file.md?windowId=_blank",
      ],
      ["zed", true, "zed://ssh/sol/tmp/my%20file.md"],
      [
        "pycharm",
        true,
        "jetbrains://gateway/ssh/environment?h=sol&launchIde=true&ideHint=PY&projectHint=%2Ftmp%2Fmy+file.md",
      ],
    ] as const;

    for (const [editor, isFile, expected] of targets) {
      expect(
        buildRemoteOpenUrl({
          editor,
          host: "sol",
          absolutePath: "/tmp/my file.md",
          ...(isFile === undefined ? {} : { isFile }),
        }),
        `${editor}, isFile=${isFile}`,
      ).toBe(expected);
    }
  });
});
