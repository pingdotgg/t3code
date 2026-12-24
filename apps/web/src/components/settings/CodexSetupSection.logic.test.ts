import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
  type ConnectionTarget,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import type { ProviderAuthState, ProviderInstallState } from "@t3tools/contracts/providerSetup";
import { describe, expect, it } from "vite-plus/test";

import { desktopLocalConnectionId } from "../../connection/desktopLocal";
import { settleAuthorizationPage, settleProviderInstall } from "./CodexSetupSection.logic";
import { isLocalConnection } from "./providerSignInRouting";

const install = (overrides: Partial<ProviderInstallState>) =>
  ({
    driver: "codex",
    operationId: "op-1",
    phase: "downloading",
    downloadedBytes: 0,
    totalBytes: null,
    version: "0.2.0",
    installedVersion: "0.1.0",
    canRemove: true,
    message: null,
    ...overrides,
  }) as ProviderInstallState;

const auth = (overrides: Partial<ProviderAuthState>) =>
  ({
    instanceId: "codex",
    phase: "starting",
    flowId: "flow-1",
    authorizationUrl: null,
    expiresAt: null,
    message: null,
    ...overrides,
  }) as ProviderAuthState;

describe("settleProviderInstall", () => {
  it("settles on the started operation's terminal phase", () => {
    const started = install({ operationId: "op-2" });
    expect(
      settleProviderInstall(
        started,
        install({ operationId: "op-2", phase: "succeeded", installedVersion: "0.2.0" }),
      ),
    ).toBe(true);
    expect(settleProviderInstall(started, install({ operationId: "op-2", phase: "failed" }))).toBe(
      false,
    );
    expect(
      settleProviderInstall(started, install({ operationId: "op-2", phase: "cancelled" })),
    ).toBe(false);
  });

  it("settles immediately when start reused an existing runtime", () => {
    expect(settleProviderInstall(install({ operationId: null, phase: "succeeded" }), null)).toBe(
      true,
    );
    expect(
      settleProviderInstall(
        install({ operationId: null, phase: "idle", installedVersion: null }),
        null,
      ),
    ).toBe(false);
  });
});

describe("settleAuthorizationPage", () => {
  it("waits for its own flow to reach the browser step", () => {
    expect(settleAuthorizationPage(null, "flow-1")).toBeUndefined();
    expect(settleAuthorizationPage(auth({ phase: "starting" }), "flow-1")).toBeUndefined();
    expect(
      settleAuthorizationPage(auth({ phase: "waiting", authorizationUrl: "https://a" }), "flow-1"),
    ).toBe("https://a");
    expect(
      settleAuthorizationPage(
        auth({
          phase: "waiting",
          authorizationUrl: "https://a",
          interaction: {
            type: "browser",
            id: "interaction-1",
            url: "https://b",
            requiresConsent: false,
          } as ProviderAuthState["interaction"],
        }),
        "flow-1",
      ),
    ).toBe("https://b");
  });
});

const envId = EnvironmentId.make("env-test");

function preparedConnection(
  target: ConnectionTarget,
  httpBaseUrl = "http://127.0.0.1:3773",
  descriptor?: ExecutionEnvironmentDescriptor,
): PreparedConnection {
  return {
    environmentId: envId,
    label: target.label,
    httpBaseUrl,
    socketUrl: httpBaseUrl.replace(/^http/, "ws"),
    httpAuthorization: null,
    target,
    ...(descriptor ? { descriptor } : {}),
  };
}

function platformDescriptor(
  os: "darwin" | "linux" | "windows" | "unknown",
  machine?: "cloud" | "laptop" | "desktop" | "linux",
): Pick<ExecutionEnvironmentDescriptor, "platform"> {
  return {
    platform: {
      os,
      arch: "x64",
      ...(machine ? { machine } : {}),
    },
  };
}

describe("isLocalConnection", () => {
  it("returns false for null, SSH, relay, non-loopback URLs, and marked sandboxes", () => {
    expect(isLocalConnection(null)).toBe(false);
    expect(
      isLocalConnection(
        preparedConnection(
          new SshConnectionTarget({ environmentId: envId, label: "sbx", connectionId: "ssh-1" }),
        ),
      ),
    ).toBe(false);
    expect(
      isLocalConnection(
        preparedConnection(new RelayConnectionTarget({ environmentId: envId, label: "relay" })),
      ),
    ).toBe(false);
    expect(
      isLocalConnection(
        preparedConnection(
          new BearerConnectionTarget({
            environmentId: envId,
            label: "lan",
            connectionId: "bearer-1",
          }),
          "https://remote.example:3773",
        ),
      ),
    ).toBe(false);
    expect(
      isLocalConnection(
        preparedConnection(
          new BearerConnectionTarget({
            environmentId: envId,
            label: "sbx-box",
            connectionId: "bearer-2",
          }),
          "http://127.0.0.1:4123",
        ),
        { isSandbox: true, clientOs: "darwin" },
      ),
    ).toBe(false);
  });

  it("treats cloud machines and cross-OS loopback forwards as remote", () => {
    const primary = new PrimaryConnectionTarget({
      environmentId: envId,
      label: "sbx-box",
      httpBaseUrl: "http://localhost:5733",
      wsBaseUrl: "ws://localhost:5733",
    });
    expect(
      isLocalConnection(preparedConnection(primary, "http://localhost:5733"), {
        descriptor: platformDescriptor("linux", "cloud"),
        clientOs: "linux",
        isDesktopPrimary: false,
      }),
    ).toBe(false);
    expect(
      isLocalConnection(preparedConnection(primary, "http://localhost:5733"), {
        descriptor: platformDescriptor("linux"),
        clientOs: "darwin",
        isDesktopPrimary: false,
      }),
    ).toBe(false);
  });

  it("treats desktop-local WSL2 backends, desktop primary, and same-OS non-cloud loopback as local", () => {
    const wslLocal = new BearerConnectionTarget({
      environmentId: envId,
      label: "Ubuntu WSL",
      connectionId: desktopLocalConnectionId("wsl:Ubuntu"),
    });
    expect(
      isLocalConnection(preparedConnection(wslLocal, "http://127.0.0.1:4001"), {
        descriptor: platformDescriptor("linux", "linux"),
        clientOs: "windows",
      }),
    ).toBe(true);

    const desktopPrimary = new PrimaryConnectionTarget({
      environmentId: envId,
      label: "Windows WSL",
      httpBaseUrl: "http://127.0.0.1:3773",
      wsBaseUrl: "ws://127.0.0.1:3773",
    });
    expect(
      isLocalConnection(preparedConnection(desktopPrimary), {
        descriptor: platformDescriptor("linux", "linux"),
        clientOs: "windows",
        isDesktopPrimary: true,
      }),
    ).toBe(true);

    const macBrowserPrimary = new PrimaryConnectionTarget({
      environmentId: envId,
      label: "MacBook",
      httpBaseUrl: "http://127.0.0.1:3773",
      wsBaseUrl: "ws://127.0.0.1:3773",
    });
    expect(
      isLocalConnection(preparedConnection(macBrowserPrimary), {
        descriptor: platformDescriptor("darwin", "laptop"),
        clientOs: "darwin",
        isDesktopPrimary: false,
      }),
    ).toBe(true);
  });
});
