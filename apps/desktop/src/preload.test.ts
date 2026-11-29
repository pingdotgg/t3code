import type { DesktopBridge } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import * as IpcChannels from "./ipc/channels.ts";

const exposedBridges = new Map<string, unknown>();
const listeners = new Map<string, Set<(...args: unknown[]) => void>>();

const sendSyncMock = vi.fn();
const invokeMock = vi.fn(() => Promise.resolve(undefined));
const onMock = vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
  const set = listeners.get(channel) ?? new Set();
  set.add(listener);
  listeners.set(channel, set);
});
const removeListenerMock = vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
  listeners.get(channel)?.delete(listener);
});
const exposeInMainWorldMock = vi.fn((key: string, api: unknown) => {
  exposedBridges.set(key, api);
});

vi.mock("electron", () => ({
  contextBridge: { exposeInMainWorld: exposeInMainWorldMock },
  ipcRenderer: {
    sendSync: sendSyncMock,
    invoke: invokeMock,
    on: onMock,
    removeListener: removeListenerMock,
  },
  webFrame: { getZoomFactor: () => 1 },
  webUtils: { getPathForFile: (file: { path?: string }) => file.path ?? "" },
}));

function installDomStubs() {
  const storage = new Map<string, string>();
  const windowStub = {
    localStorage: {
      get length() {
        return storage.size;
      },
      key: (index: number) => [...storage.keys()][index] ?? null,
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, value),
      removeItem: (key: string) => void storage.delete(key),
      clear: () => storage.clear(),
    },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  const documentStub = {
    fullscreenElement: null,
    documentElement: {
      style: { setProperty: vi.fn() },
    },
    addEventListener: vi.fn(),
  };
  vi.stubGlobal("window", windowStub);
  vi.stubGlobal("document", documentStub);
  return { storage };
}

describe("preload single-IPC bootConfig bootstrap", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    exposedBridges.clear();
    listeners.clear();
    sendSyncMock.mockReset();
    invokeMock.mockReset();
    invokeMock.mockImplementation(() => Promise.resolve(undefined));
    onMock.mockClear();
    removeListenerMock.mockClear();
    exposeInMainWorldMock.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("reduces 9 startup sendSync IPC round-trips to 1 while preserving full desktopBridge API parity", async () => {
    const { storage } = installDomStubs();
    const bootstrapPayload = {
      legacyLocalStorage: { "t3code:theme": "dark" },
      primaryPasteEnabled: false,
      appBranding: { baseName: "mncode", stageLabel: "Beta", displayName: "mncode (Beta)" },
      relayTelemetryEnabled: true,
      systemLocale: "en-US",
      preferredSystemLanguages: ["en-US", "pt-BR"],
      localEnvironmentBootstraps: [
        {
          id: "local",
          label: "Local",
          runningDistro: null,
          httpBaseUrl: "http://127.0.0.1:3773/",
          wsBaseUrl: "ws://127.0.0.1:3773/",
          bootstrapToken: "tok-boot",
        },
      ],
      localEnvironmentEnabled: true,
      windowFullscreenState: false,
    };

    sendSyncMock.mockImplementation((channel: string) => {
      if (channel === IpcChannels.GET_BOOT_CONFIG_CHANNEL) return bootstrapPayload;
      throw new Error(`Unexpected extra startup sendSync on channel ${channel}`);
    });

    await import("./preload.ts");

    const bridge = exposedBridges.get("desktopBridge") as DesktopBridge;
    expect(bridge).toBeDefined();

    // All 9 startup reads (legacy localStorage + primaryPaste + 7 getters) succeed with ONE sendSync
    expect(storage.get("t3code:theme")).toBe("dark");
    expect(bridge.getPrimaryPasteEnabled?.()).toBe(false);
    expect(bridge.getAppBranding()).toEqual(bootstrapPayload.appBranding);
    expect(bridge.getRelayTelemetryEnabled()).toBe(true);
    expect(bridge.getSystemLocale()).toBe("en-US");
    expect(bridge.getPreferredSystemLanguages()).toEqual(["en-US", "pt-BR"]);
    expect(bridge.getLocalEnvironmentBootstraps()).toEqual(
      bootstrapPayload.localEnvironmentBootstraps,
    );
    expect(bridge.getLocalEnvironmentEnabled()).toBe(true);
    expect(bridge.getWindowFullscreenState()).toBe(false);

    expect(sendSyncMock).toHaveBeenCalledTimes(1);
    expect(sendSyncMock).toHaveBeenCalledWith(IpcChannels.GET_BOOT_CONFIG_CHANNEL);

    // Fullscreen updates stay live without additional sendSync calls
    for (const listener of listeners.get(IpcChannels.WINDOW_FULLSCREEN_STATE_CHANNEL) ?? []) {
      listener({}, true);
    }
    expect(bridge.getWindowFullscreenState()).toBe(true);
    expect(sendSyncMock).toHaveBeenCalledTimes(1);

    // After startup turn completes, subsequent bootstrap reads re-query live backend state
    vi.runAllTimers();
    sendSyncMock.mockImplementation((channel: string) => {
      if (channel === IpcChannels.GET_LOCAL_ENVIRONMENT_BOOTSTRAPS_CHANNEL) {
        return [
          {
            ...bootstrapPayload.localEnvironmentBootstraps[0],
            bootstrapToken: "tok-refreshed",
          },
        ];
      }
      return null;
    });
    expect(bridge.getLocalEnvironmentBootstraps()[0]?.bootstrapToken).toBe("tok-refreshed");
    expect(sendSyncMock).toHaveBeenLastCalledWith(
      IpcChannels.GET_LOCAL_ENVIRONMENT_BOOTSTRAPS_CHANNEL,
    );
  });

  it("re-queries relayTelemetryEnabled only when null at boot, then caches once resolved", async () => {
    installDomStubs();
    let telemetryCalls = 0;
    sendSyncMock.mockImplementation((channel: string) => {
      if (channel === IpcChannels.GET_BOOT_CONFIG_CHANNEL) {
        return {
          legacyLocalStorage: null,
          primaryPasteEnabled: true,
          appBranding: null,
          relayTelemetryEnabled: null,
          systemLocale: "en-US",
          preferredSystemLanguages: [],
          localEnvironmentBootstraps: [],
          localEnvironmentEnabled: true,
          windowFullscreenState: false,
        };
      }
      if (channel === IpcChannels.GET_RELAY_TELEMETRY_ENABLED_CHANNEL) {
        telemetryCalls += 1;
        return telemetryCalls === 1 ? null : false;
      }
      return null;
    });

    await import("./preload.ts");
    const bridge = exposedBridges.get("desktopBridge") as DesktopBridge;

    expect(bridge.getRelayTelemetryEnabled()).toBeNull();
    expect(bridge.getRelayTelemetryEnabled()).toBe(false);
    expect(bridge.getRelayTelemetryEnabled()).toBe(false);
    expect(telemetryCalls).toBe(2);
  });

  it("exposes openConnectAuth bridge methods and state-change subscription", async () => {
    installDomStubs();
    sendSyncMock.mockImplementation((channel: string) => {
      if (channel === IpcChannels.GET_BOOT_CONFIG_CHANNEL) {
        return {
          legacyLocalStorage: null,
          primaryPasteEnabled: true,
          appBranding: null,
          relayTelemetryEnabled: null,
          systemLocale: "en-US",
          preferredSystemLanguages: [],
          localEnvironmentBootstraps: [],
          localEnvironmentEnabled: true,
          windowFullscreenState: false,
        };
      }
      return null;
    });

    await import("./preload.ts");
    const bridge = exposedBridges.get("desktopBridge") as DesktopBridge;
    expect(bridge.openConnectAuth).toBeDefined();

    await bridge.openConnectAuth?.getState();
    await bridge.openConnectAuth?.signIn({
      relayUrl: "https://relay.example.test",
      provider: "github",
    });
    await bridge.openConnectAuth?.getToken();
    await bridge.openConnectAuth?.signOut();

    expect(invokeMock).toHaveBeenCalledWith(IpcChannels.OPENCONNECT_AUTH_GET_STATE_CHANNEL);
    expect(invokeMock).toHaveBeenCalledWith(IpcChannels.OPENCONNECT_AUTH_SIGN_IN_CHANNEL, {
      relayUrl: "https://relay.example.test",
      provider: "github",
    });
    expect(invokeMock).toHaveBeenCalledWith(IpcChannels.OPENCONNECT_AUTH_GET_TOKEN_CHANNEL);
    expect(invokeMock).toHaveBeenCalledWith(IpcChannels.OPENCONNECT_AUTH_SIGN_OUT_CHANNEL);

    const receivedStates: Array<unknown> = [];
    const unsubscribe = bridge.openConnectAuth?.onStateChange((state) => {
      receivedStates.push(state);
    });
    const nextState = {
      relayUrl: "https://relay.example.test",
      signedIn: true,
      accountId: "usr_1",
      email: "user@example.com",
      displayName: "User",
      accessToken: "tok_1",
      accessTokenExpiresAt: 1_700_000_000_000,
    };
    for (const listener of listeners.get(IpcChannels.OPENCONNECT_AUTH_STATE_CHANGE_CHANNEL) ?? []) {
      listener({}, nextState);
    }
    expect(receivedStates).toEqual([nextState]);
    unsubscribe?.();
    expect(removeListenerMock).toHaveBeenCalledWith(
      IpcChannels.OPENCONNECT_AUTH_STATE_CHANGE_CHANNEL,
      expect.any(Function),
    );
  });
});
