import { vi } from "vite-plus/test";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";

const mocks = vi.hoisted(() => ({
  secureStore: new Map<string, string>(),
  tokenListeners: [] as Array<(token: { type: string; data: string }) => void>,
  native: { configure: vi.fn(), clear: vi.fn() },
  token: () => Promise.resolve({ type: "android", data: "token-1" }),
}));

vi.mock("expo-constants", () => ({
  default: { expoConfig: { android: { package: "com.example.t3code" } }, deviceName: "Phone" },
}));
vi.mock("expo", () => ({ requireOptionalNativeModule: () => mocks.native }));
vi.mock("react-native", () => ({
  Platform: { OS: "android" },
  AppState: { addEventListener: () => ({ remove: () => {} }) },
}));
vi.mock("expo-secure-store", () => ({
  getItemAsync: (key: string) => Promise.resolve(mocks.secureStore.get(key) ?? null),
  setItemAsync: (key: string, value: string) => {
    mocks.secureStore.set(key, value);
    return Promise.resolve();
  },
}));
vi.mock("expo-notifications", () => ({
  getPermissionsAsync: () => Promise.resolve({ granted: true }),
  getDevicePushTokenAsync: () => mocks.token(),
  addPushTokenListener: (listener: (token: { type: string; data: string }) => void) => {
    mocks.tokenListeners.push(listener);
    return { remove: () => {} };
  },
}));
vi.mock("../../lib/protectedData", () => ({ whenProtectedDataAvailable: () => Promise.resolve() }));
vi.mock("../../persistence/imperative", () => ({
  loadOrCreateAgentAwarenessDeviceId: () => Promise.resolve("device-1"),
  loadPreferences: () => Promise.resolve({ liveActivitiesEnabled: true }),
}));

import { configureAndroidAgentNotifications } from "../agent-awareness/androidNotifications";
import { forkOwnsAndroidAgentNotifications } from "./nativeOwnership";
import {
  getForkPushRegistrationState,
  resumeForkPush,
  stalePushHosts,
  startForkPushRegistration,
  stopForkPush,
  subscribeForkPushRegistrationState,
  syncForkPushHosts,
} from "./registrar";

const HOST = EnvironmentId.make("env-host");

const settled = (kind: string) =>
  new Promise<void>((resolve) => {
    if (getForkPushRegistrationState().kind === kind) return resolve();
    const unsubscribe = subscribeForkPushRegistrationState(() => {
      if (getForkPushRegistrationState().kind !== kind) return;
      unsubscribe();
      resolve();
    });
  });

describe("fork push registrar", () => {
  it("registers with the push host's identity, follows token rotation, and stops and resumes", async () => {
    const registered: Array<{ token: string; userId: string }> = [];
    const unregistered: string[] = [];
    let onRegister = () => {};
    const nextRegistration = () => new Promise<void>((resolve) => (onRegister = resolve));
    const stop = startForkPushRegistration(HOST, (input) => {
      registered.push({ token: input.token, userId: input.userId });
      onRegister();
      return Promise.resolve({ ok: true });
    });
    await settled("registered");
    expect(registered).toEqual([{ token: "token-1", userId: "t3-fork:env-host" }]);
    expect(mocks.native.configure).toHaveBeenLastCalledWith(
      "device-1",
      "t3-fork:env-host",
      "t3code",
      true,
    );

    // Upstream's T3 Connect registration must not overwrite the push host's identity.
    expect(forkOwnsAndroidAgentNotifications()).toBe(true);
    configureAndroidAgentNotifications("device-1", "clerk-user", true);
    expect(mocks.native.configure).toHaveBeenCalledTimes(1);

    const rotated = nextRegistration();
    mocks.tokenListeners[0]!({ type: "android", data: "token-2" });
    await rotated;
    await settled("registered");
    mocks.token = () => Promise.resolve({ type: "android", data: "token-2" });
    expect(registered.at(-1)).toEqual({ token: "token-2", userId: "t3-fork:env-host" });

    await stopForkPush((deviceId) => {
      unregistered.push(deviceId);
      return Promise.resolve();
    });
    expect(unregistered).toEqual(["device-1"]);
    expect(mocks.native.clear).toHaveBeenCalledTimes(1);
    expect(forkOwnsAndroidAgentNotifications()).toBe(false);

    await resumeForkPush();
    expect(getForkPushRegistrationState().kind).toBe("registered");
    expect(registered).toHaveLength(3);
    expect(registered.at(-1)?.token).toBe("token-2");
    expect(forkOwnsAndroidAgentNotifications()).toBe(true);
    stop();
  });

  it("lets a stop pressed during a pending registration win", async () => {
    mocks.native.configure.mockClear();
    let tokenRequested = () => {};
    const requested = new Promise<void>((resolve) => (tokenRequested = resolve));
    let releaseToken = (_token: { type: string; data: string }) => {};
    mocks.token = () => {
      tokenRequested();
      return new Promise((resolve) => (releaseToken = resolve));
    };
    const registered: string[] = [];
    const stop = startForkPushRegistration(HOST, (input) => {
      registered.push(input.token);
      return Promise.resolve({ ok: true });
    });
    await requested;
    const stopping = stopForkPush(() => Promise.resolve());
    releaseToken({ type: "android", data: "token-3" });
    await stopping;
    expect(registered).toEqual([]);
    expect(mocks.native.configure).not.toHaveBeenCalled();
    expect(forkOwnsAndroidAgentNotifications()).toBe(false);
    expect(getForkPushRegistrationState().kind).toBe("stopped");
    mocks.token = () => Promise.resolve({ type: "android", data: "token-3" });
    await resumeForkPush();
    expect(registered).toEqual(["token-3"]);
    stop();
  });

  it("registers with one push host, the same one each time, and fails over when it leaves", async () => {
    mocks.token = () => Promise.resolve({ type: "android", data: "token-1" });
    const first = EnvironmentId.make("env-a");
    const second = EnvironmentId.make("env-b");
    const calls: string[] = [];
    let onRegister = () => {};
    const nextRegistration = () => new Promise<void>((resolve) => (onRegister = resolve));
    const register = (environmentId: EnvironmentId, input: { readonly userId: string }) => {
      calls.push(`${environmentId} ${input.userId}`);
      onRegister();
      return Promise.resolve({ ok: true as const });
    };
    let registered = nextRegistration();
    syncForkPushHosts([second, first], register);
    await registered;
    registered = nextRegistration();
    syncForkPushHosts([second], register);
    await registered;
    expect(calls).toEqual(["env-a t3-fork:env-a", "env-b t3-fork:env-b"]);
    await settled("registered");
    const hosts = [first, second].map((environmentId) => ({
      environmentId,
      devices: [{ deviceId: "device-1" }],
    }));
    expect(stalePushHosts(getForkPushRegistrationState(), hosts.slice(0, 1))).toEqual([]);
    expect(stalePushHosts(getForkPushRegistrationState(), hosts)).toEqual([first]);
    await stopForkPush(() => Promise.resolve());
    expect(stalePushHosts(getForkPushRegistrationState(), hosts)).toEqual([first, second]);
    syncForkPushHosts([], register);
    expect(stalePushHosts(getForkPushRegistrationState(), hosts)).toEqual([]);
    expect(getForkPushRegistrationState().kind).toBe("idle");
  });
});
