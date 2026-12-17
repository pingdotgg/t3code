import {
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionProfile,
  SshConnectionTarget,
} from "@t3tools/client-runtime/connection";
import {
  buildRemoteOpenUrl,
  EnvironmentId,
  PluginId,
  type PluginEditorDescriptor,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  remoteCapableEditorsAtom,
  remoteFallbackEditors,
  resolveRemoteCapableEditorsForEnvironment,
  resolveRemoteOpenState,
} from "./remoteOpen";

const environmentId = EnvironmentId.make("environment-1");

const primaryTarget = (httpBaseUrl: string) =>
  new PrimaryConnectionTarget({
    environmentId,
    label: "sol",
    httpBaseUrl,
    wsBaseUrl: httpBaseUrl.replace("http", "ws"),
  });

const sshRoute = (target: { readonly alias: string; readonly username: string | null }) => ({
  target: new SshConnectionTarget({ environmentId, label: "sol", connectionId: "ssh-1" }),
  profile: Option.some(
    new SshConnectionProfile({
      connectionId: "ssh-1",
      environmentId,
      label: "sol",
      target: { ...target, hostname: "sol.tail1234.ts.net", port: null },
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

  it("reports unavailable when a remote environment advertises no hosts", () => {
    for (const remoteOpenTargets of [[], undefined] as const) {
      expect(
        resolveRemoteOpenState({
          target: new RelayConnectionTarget({ environmentId, label: "sol" }),
          routes: [],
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

describe("resolveRemoteCapableEditorsForEnvironment", () => {
  const rscodeEditor: PluginEditorDescriptor = {
    pluginId: PluginId.make("rscode"),
    id: "rscode",
    label: "RSCode",
    commands: ["rscode"],
    launchStyle: "goto",
    remoteScheme: "rscode",
  };
  const envWithPlugin = EnvironmentId.make("env-plugin");
  const envWithoutPlugin = EnvironmentId.make("env-plain");

  it("strips foreign plugin editor IDs when the target environment has none", () => {
    expect(
      resolveRemoteCapableEditorsForEnvironment({
        probed: ["vscode", "rscode"],
        environmentId: envWithoutPlugin,
        envPluginEditors: [],
        isDesktopRenderer: true,
        fallbackEditors: ["vscode"],
        isMobileBrowser: false,
      }),
    ).toEqual(["vscode"]);

    expect(
      resolveRemoteCapableEditorsForEnvironment({
        probed: ["vscode", "rscode"],
        environmentId: envWithoutPlugin,
        envPluginEditors: undefined,
        isDesktopRenderer: false,
        fallbackEditors: ["vscode"],
        isMobileBrowser: false,
      }),
    ).toEqual(["vscode"]);

    expect(
      resolveRemoteCapableEditorsForEnvironment({
        probed: ["vscode", "rscode"],
        environmentId: envWithPlugin,
        envPluginEditors: [rscodeEditor],
        isDesktopRenderer: true,
        fallbackEditors: ["vscode"],
        isMobileBrowser: false,
      }),
    ).toEqual(["vscode", "rscode"]);
  });

  it("clears stale probed editors when desktop probing returns an empty list", async () => {
    let probedIds: readonly string[] = ["zed"];
    let onNextUpdate: ((editors: ReadonlyArray<string>) => void) | undefined;
    using _window = {
      [Symbol.dispose]: () => vi.unstubAllGlobals(),
    };
    vi.stubGlobal("navigator", {
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      platform: "MacIntel",
      maxTouchPoints: 0,
    });
    vi.stubGlobal("window", {
      desktopBridge: {
        setPluginEditors: vi.fn(async () => undefined),
        probeRemoteEditors: vi.fn(async () => probedIds),
      },
    });
    const registry = AtomRegistry.make();
    const waitForEditors = (expected: ReadonlyArray<string>) =>
      new Promise<void>((resolve) => {
        onNextUpdate = (editors) => {
          if (JSON.stringify(editors) === JSON.stringify(expected)) {
            onNextUpdate = undefined;
            resolve();
          }
        };
      });
    const unsubscribe = registry.subscribe(remoteCapableEditorsAtom, (editors) => {
      onNextUpdate?.(editors);
    });
    try {
      const sawZed = waitForEditors(["zed"]);
      expect(registry.get(remoteCapableEditorsAtom)).toEqual(["vscode"]);
      await sawZed;
      expect(registry.get(remoteCapableEditorsAtom)).toEqual(["zed"]);

      probedIds = [];
      const sawEmpty = waitForEditors([]);
      registry.refresh(remoteCapableEditorsAtom);
      await sawEmpty;
      expect(registry.get(remoteCapableEditorsAtom)).toEqual([]);
    } finally {
      unsubscribe();
      registry.dispose();
    }
  });
});
