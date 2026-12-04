/// <reference types="node" />

import * as NodeCrypto from "node:crypto";

import { beforeEach, vi } from "vite-plus/test";
import { describe, expect, it } from "@effect/vitest";
import Constants from "expo-constants";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import { ManagedRelaySessionError, managedRelaySessionAtom } from "@t3tools/client-runtime/relay";

import type { EnvironmentId } from "@t3tools/contracts";
import {
  clearAgentAwarenessPendingUnregistration,
  clearAgentAwarenessRegistrationRecord,
  loadAgentAwarenessPendingUnregistration,
  loadAgentAwarenessRegistrationRecord,
  loadOrCreateAgentAwarenessDeviceId,
  loadPreferences,
  saveAgentAwarenessPendingUnregistration,
  saveAgentAwarenessRegistrationRecord,
} from "../../persistence/imperative";
import {
  MobilePreferencesLoadError,
  MobilePreferencesStore,
} from "../../persistence/mobile-preferences";
import { MobileSecureStorageError } from "../../persistence/mobile-secure-storage";
import * as MobileStorage from "../../persistence/mobile-storage";
import {
  AgentAwarenessOperationError,
  __resetAgentAwarenessRemoteRegistrationForTest,
  agentAwarenessNotificationsReady,
  armAgentAwarenessLiveActivityForLocalWork,
  getAgentAwarenessRegistrationStatus,
  refreshActiveLiveActivityRemoteRegistration,
  refreshAgentAwarenessRegistration,
  registerAgentAwarenessConnection,
  registerLiveActivityPushToken,
  releaseAgentAwarenessAccount,
  setAgentAwarenessAccount,
  unregisterAgentAwarenessDevice,
  updateAgentAwarenessRegistrationPreferences,
  type AgentAwarenessRegistrationServices,
} from "./remoteRegistration";
import * as Notifications from "expo-notifications";
import { Platform } from "react-native";
import {
  configureAndroidAgentNotifications,
  clearAndroidAgentNotifications,
} from "./androidNotifications";

vi.mock("./androidNotifications", () => ({
  supportsAndroidAgentNotifications: vi.fn(() => true),
  configureAndroidAgentNotifications: vi.fn(),
  clearAndroidAgentNotifications: vi.fn(),
}));

const secureStore = vi.hoisted(() => new Map<string, string>());
const widgetMocks = vi.hoisted(() => ({
  dismissEnded: vi.fn(),
  getInstances: vi.fn(() => []),
  start: vi.fn(() => ({})),
}));
const publishWidgetMock = vi.hoisted(() => vi.fn((_source: unknown) => Promise.resolve()));
const environmentConfigsMock = vi.hoisted(() => ({
  configs: new Map<
    string,
    { environment: { capabilities: { agentActivityPublishing?: boolean } } }
  >(),
  // The account's linked machines, as relay discovery lists them.
  discovery: { machines: [] as Array<{ environmentId: string }> },
  discoveryAtom: Symbol("relayEnvironmentDiscovery.stateValueAtom"),
}));
const backgroundRuntime = vi.hoisted(() => ({
  pending: [] as Array<{
    readonly operation: unknown;
    readonly resolve: (exit: Exit.Exit<unknown, unknown>) => void;
  }>,
}));
const appStateMock = vi.hoisted(() => ({
  listeners: [] as Array<(state: string) => void>,
}));
const registrationRecordStore = vi.hoisted(() => ({
  current: null as {
    readonly identity: string;
    readonly signature: string;
  } | null,
  pendingUnregistration: null as {
    readonly deviceId: string;
    readonly pushTokens: ReadonlyArray<string>;
  } | null,
}));

vi.mock("expo-constants", () => ({
  default: {
    expoConfig: {
      version: "1.0.0",
      extra: {},
    },
  },
}));

vi.mock("expo-widgets", () => ({}));

vi.mock("../../widgets/publishAgentActivityWidget", () => ({
  publishAgentActivityWidget: publishWidgetMock,
}));

vi.mock("./agentLiveActivity", () => ({
  dismissEndedAgentLiveActivities: widgetMocks.dismissEnded,
  getAgentLiveActivities: widgetMocks.getInstances,
  startAgentLiveActivity: widgetMocks.start,
}));

const liveAgentsMock = vi.hoisted(() => ({
  session: null as unknown,
  fail: false,
  agentActivity: "",
  calls: [] as Array<{ readonly name: string; readonly token?: string; readonly args: unknown }>,
}));

// Every reducer and procedure records the call and the token it ran as; a
// procedure answers with `agentActivity`.
vi.mock("@t3tools/client-runtime/live-agents", () => ({
  callLiveAgents: (
    options: { readonly token?: string },
    call: (conn: unknown) => Promise<unknown>,
  ) => {
    const record = (name: string) => (args: unknown) => {
      liveAgentsMock.calls.push({ name, token: options.token, args });
      return liveAgentsMock.fail
        ? Promise.reject(new Error("offline"))
        : Promise.resolve(liveAgentsMock.agentActivity);
    };
    return Effect.tryPromise({
      try: () =>
        call({
          reducers: {
            registerPushDevice: record("registerPushDevice"),
            registerLiveActivity: record("registerLiveActivity"),
            unregisterPushToken: record("unregisterPushToken"),
            unregisterDevice: record("unregisterDevice"),
          },
          procedures: { getAgentActivity: record("getAgentActivity") },
        }),
      catch: (cause) => new ConnectionTransientError({ reason: "network", detail: String(cause) }),
    });
  },
}));

// The state modules pull the whole connection stack (and native expo modules)
// into the import graph; registration only needs the session and configs.
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: {
    get: (atom: unknown) =>
      atom === managedRelaySessionAtom
        ? liveAgentsMock.session
        : atom === environmentConfigsMock.discoveryAtom
          ? environmentConfigsMock.discovery
          : environmentConfigsMock.configs,
  },
}));

vi.mock("../../state/relay", () => ({
  relayEnvironmentDiscovery: { stateValueAtom: environmentConfigsMock.discoveryAtom },
}));

vi.mock("../../state/server", () => ({
  environmentServerConfigsAtom: Symbol("environmentServerConfigsAtom"),
}));

vi.mock("expo-notifications", () => ({
  addPushTokenListener: vi.fn(() => ({ remove: vi.fn() })),
  getDevicePushTokenAsync: vi.fn(() => Promise.resolve({ type: "ios", data: "apns-token" })),
  getPermissionsAsync: vi.fn(() => Promise.resolve({ granted: true })),
}));

vi.mock("expo-crypto", () => ({
  CryptoDigestAlgorithm: {
    SHA1: "SHA-1",
    SHA256: "SHA-256",
    SHA384: "SHA-384",
    SHA512: "SHA-512",
  },
  getRandomBytes: (byteCount: number) => new Uint8Array(NodeCrypto.randomBytes(byteCount)),
  getRandomBytesAsync: (byteCount: number) =>
    Promise.resolve(new Uint8Array(NodeCrypto.randomBytes(byteCount))),
  digest: (algorithm: string, data: unknown) => {
    if (!(data instanceof Uint8Array)) {
      return Promise.reject(new TypeError("expo-crypto digest data must be a typed array."));
    }
    return Promise.resolve(
      new Uint8Array(NodeCrypto.createHash(algorithm).update(data).digest()).buffer,
    );
  },
}));

vi.mock("expo", async () => {
  const { createNodeDpopKeysModule } = await import("../cloud/dpop.testing");
  const dpopKeys = createNodeDpopKeysModule();
  return { requireNativeModule: () => dpopKeys };
});

vi.mock("expo-secure-store", () => ({
  getItemAsync: (key: string) => Promise.resolve(secureStore.get(key) ?? null),
  setItemAsync: (key: string, value: string) => {
    secureStore.set(key, value);
    return Promise.resolve();
  },
}));

vi.mock("react-native", () => ({
  Platform: {
    get OS() {
      return "ios";
    },
    Version: "18.2",
  },
  AppState: {
    addEventListener: (_event: string, listener: (state: string) => void) => {
      appStateMock.listeners.push(listener);
      return {
        remove: () => {
          const index = appStateMock.listeners.indexOf(listener);
          if (index >= 0) {
            appStateMock.listeners.splice(index, 1);
          }
        },
      };
    },
  },
}));

vi.mock("../../lib/runtime", () => ({
  runtime: {
    runPromiseExit: (operation: unknown) =>
      new Promise((resolve) => {
        backgroundRuntime.pending.push({ operation, resolve });
      }),
  },
}));

vi.mock("../../persistence/imperative", () => ({
  loadOrCreateAgentAwarenessDeviceId: vi.fn(() => Promise.resolve("device-1")),
  loadPreferences: vi.fn(() => Promise.resolve({ liveActivitiesEnabled: false })),
  loadAgentAwarenessRegistrationRecord: vi.fn(() =>
    Promise.resolve(registrationRecordStore.current),
  ),
  saveAgentAwarenessRegistrationRecord: vi.fn((record: { identity: string; signature: string }) => {
    registrationRecordStore.current = record;
    return Promise.resolve();
  }),
  clearAgentAwarenessRegistrationRecord: vi.fn(() => {
    registrationRecordStore.current = null;
    return Promise.resolve();
  }),
  loadAgentAwarenessPendingUnregistration: vi.fn(() =>
    Promise.resolve(registrationRecordStore.pendingUnregistration),
  ),
  saveAgentAwarenessPendingUnregistration: vi.fn(
    (pending: typeof registrationRecordStore.pendingUnregistration) => {
      registrationRecordStore.pendingUnregistration = pending;
      return Promise.resolve();
    },
  ),
  clearAgentAwarenessPendingUnregistration: vi.fn(() => {
    registrationRecordStore.pendingUnregistration = null;
    return Promise.resolve();
  }),
}));

const storageFailure = (cause: unknown) =>
  new MobileSecureStorageError({ operation: "read", key: "test", cause });
const unexpectedStorage = () => Effect.die("Unexpected storage request");

// Delegates to the persistence/imperative mocks so each test steers both paths the same way.
const layerPersistenceTest = Layer.merge(
  Layer.succeed(
    MobileStorage.MobileStorage,
    MobileStorage.MobileStorage.of({
      loadOrCreateAgentAwarenessDeviceId: Effect.tryPromise({
        try: () => loadOrCreateAgentAwarenessDeviceId(),
        catch: storageFailure,
      }),
      loadOrCreateAnalyticsDeviceId: Effect.succeed("analytics-device-1"),
      loadAgentAwarenessRegistrationRecord: Effect.tryPromise({
        try: () => loadAgentAwarenessRegistrationRecord(),
        catch: storageFailure,
      }),
      saveAgentAwarenessRegistrationRecord: (record) =>
        Effect.tryPromise({
          try: () => saveAgentAwarenessRegistrationRecord(record),
          catch: storageFailure,
        }),
      clearAgentAwarenessRegistrationRecord: Effect.tryPromise({
        try: () => clearAgentAwarenessRegistrationRecord(),
        catch: storageFailure,
      }),
      loadAgentAwarenessPendingUnregistration: Effect.tryPromise({
        try: () => loadAgentAwarenessPendingUnregistration(),
        catch: storageFailure,
      }),
      saveAgentAwarenessPendingUnregistration: (pending) =>
        Effect.tryPromise({
          try: () => saveAgentAwarenessPendingUnregistration(pending),
          catch: storageFailure,
        }),
      clearAgentAwarenessPendingUnregistration: Effect.tryPromise({
        try: () => clearAgentAwarenessPendingUnregistration(),
        catch: storageFailure,
      }),
      loadRecentThreadShortcuts: unexpectedStorage(),
      saveRecentThreadShortcuts: unexpectedStorage,
    }),
  ),
  Layer.succeed(
    MobilePreferencesStore,
    MobilePreferencesStore.of({
      load: Effect.tryPromise({
        try: () => loadPreferences(),
        catch: (cause) => new MobilePreferencesLoadError({ cause }),
      }),
      savePatch: unexpectedStorage,
      update: unexpectedStorage,
    }),
  ),
);

const withPersistence = <A, E>(
  effect: Effect.Effect<A, E, AgentAwarenessRegistrationServices>,
): Effect.Effect<A, E> => effect.pipe(Effect.provide(layerPersistenceTest));

const callsTo = (name: string) => liveAgentsMock.calls.filter((call) => call.name === name);

const iosDevice = {
  deviceId: "device-1",
  accountId: "user-a",
  platform: "ios",
  pushToken: "apns-token",
  bundleId: "",
  apsEnvironment: "production",
  label: "iOS device",
  liveActivitiesEnabled: false,
  appVersion: "1.0.0",
  osVersion: "18",
};

const permission = (granted: boolean) =>
  ({ granted }) as Awaited<ReturnType<typeof Notifications.getPermissionsAsync>>;

const liveActivitiesOn = () =>
  vi.mocked(loadPreferences).mockResolvedValue({ liveActivitiesEnabled: true });

const armLocalWork = (environmentId: string) =>
  armAgentAwarenessLiveActivityForLocalWork({
    environmentId: environmentId as EnvironmentId,
    threadTitle: "Fix the flaky test",
    projectTitle: "t3code",
  });

const signedInAs = <A, E>(accountId: string, effect: Effect.Effect<A, E>) => {
  setAgentAwarenessAccount(accountId);
  return effect;
};

const runBackgroundOperations = Effect.fn("TestRemoteRegistration.runBackgroundOperations")(
  function* () {
    let idlePasses = 0;
    // oxlint-disable-next-line t3code/no-polling-loop-in-tests -- This harness drains mocked runtime jobs and their promise continuations, not external I/O or elapsed time.
    for (;;) {
      yield* Effect.promise(() => Promise.resolve());
      const pending = backgroundRuntime.pending.shift();
      if (!pending) {
        idlePasses++;
        if (idlePasses >= 3) {
          return;
        }
        continue;
      }
      idlePasses = 0;
      const exit = yield* Effect.exit(
        withPersistence(
          // @effect-diagnostics-next-line anyUnknownInErrorContext:off -- the harness runs whatever the module scheduled.
          pending.operation as Effect.Effect<unknown, unknown, AgentAwarenessRegistrationServices>,
        ),
      );
      yield* Effect.sync(() => {
        pending.resolve(exit);
      });
    }
  },
);

describe("agent awareness remote registration", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.stubGlobal("__DEV__", false);
    vi.mocked(Notifications.getDevicePushTokenAsync).mockResolvedValue({
      type: "ios",
      data: "apns-token",
    });
    backgroundRuntime.pending.length = 0;
    Constants.expoConfig!.extra = { spacetime: { url: "wss://spacetime.example.test" } };
    __resetAgentAwarenessRemoteRegistrationForTest();
    appStateMock.listeners.length = 0;
    registrationRecordStore.current = null;
    registrationRecordStore.pendingUnregistration = null;
    vi.mocked(saveAgentAwarenessRegistrationRecord).mockClear();
    vi.mocked(clearAgentAwarenessRegistrationRecord).mockClear();
    vi.mocked(loadOrCreateAgentAwarenessDeviceId).mockReset().mockResolvedValue("device-1");
    vi.mocked(loadPreferences).mockReset().mockResolvedValue({ liveActivitiesEnabled: false });
    vi.mocked(Notifications.getPermissionsAsync).mockReset().mockResolvedValue(permission(true));
    vi.mocked(configureAndroidAgentNotifications).mockClear();
    vi.mocked(clearAndroidAgentNotifications).mockClear();
    widgetMocks.getInstances.mockReset();
    widgetMocks.getInstances.mockReturnValue([]);
    widgetMocks.start.mockClear();
    widgetMocks.dismissEnded.mockReset();
    publishWidgetMock.mockClear();
    environmentConfigsMock.configs.clear();
    environmentConfigsMock.discovery.machines = [];
    liveAgentsMock.session = {
      accountId: "user-a",
      readClerkSessionToken: () => Effect.succeed("session-a"),
    };
    liveAgentsMock.fail = false;
    liveAgentsMock.agentActivity = JSON.stringify({ aggregate: null });
    liveAgentsMock.calls.length = 0;
  });

  it.effect("registers the device with Live agents as the signed-in account", () => {
    setAgentAwarenessAccount("user-a");
    return Effect.gen(function* () {
      yield* runBackgroundOperations();
      expect(callsTo("registerPushDevice")).toEqual([
        { name: "registerPushDevice", token: "session-a", args: iosDevice },
      ]);
      expect(getAgentAwarenessRegistrationStatus()).toBe("registered");
      expect(agentAwarenessNotificationsReady()).toBe(true);
    });
  });

  it.effect("re-registers with the new Live Activity preference when the toggle changes", () => {
    setAgentAwarenessAccount("user-a");
    return Effect.gen(function* () {
      yield* runBackgroundOperations();
      yield* withPersistence(
        updateAgentAwarenessRegistrationPreferences({ liveActivitiesEnabled: true }),
      );
      expect(callsTo("registerPushDevice").map((call) => call.args)).toEqual([
        iosDevice,
        { ...iosDevice, liveActivitiesEnabled: true },
      ]);
    });
  });

  it.effect("does not register Personal Team builds, which cannot receive pushes", () => {
    Constants.expoConfig!.extra = {
      spacetime: { url: "wss://spacetime.example.test" },
      iosPersonalTeamBuild: true,
    };
    setAgentAwarenessAccount("user-a");
    return Effect.gen(function* () {
      yield* runBackgroundOperations();
      expect(callsTo("registerPushDevice")).toEqual([]);
      expect(getAgentAwarenessRegistrationStatus()).toBe("unknown");
    });
  });

  it.effect("registers one push-token listener per Live Activity across wrappers", () => {
    registerAgentAwarenessConnection();
    const addPushTokenListener = vi.fn();
    const getPushToken = vi.fn(() => Promise.resolve(null));
    // getInstances() returns a new wrapper for the same native activity each call.
    const wrapper = () => ({ getId: () => "activity-1", getPushToken, addPushTokenListener });

    return Effect.gen(function* () {
      expect(
        yield* withPersistence(registerLiveActivityPushToken({ activity: wrapper() as never })),
      ).toBe(false);
      expect(
        yield* withPersistence(registerLiveActivityPushToken({ activity: wrapper() as never })),
      ).toBe(false);

      expect(getPushToken).toHaveBeenCalledTimes(2);
      expect(addPushTokenListener).toHaveBeenCalledTimes(1);
    });
  });

  it.effect("preserves Live Activity push-token lookup failures", () => {
    const cause = new Error("native token lookup failed");
    const activity = {
      getId: () => "activity-1",
      getPushToken: vi.fn(() => Promise.reject(cause)),
      addPushTokenListener: vi.fn(),
    };

    return Effect.gen(function* () {
      const error = yield* Effect.flip(
        withPersistence(registerLiveActivityPushToken({ activity: activity as never })),
      );

      expect(error).toBeInstanceOf(AgentAwarenessOperationError);
      expect(error).toMatchObject({
        _tag: "AgentAwarenessOperationError",
        operation: "read-live-activity-push-token",
        cause,
        message: "Agent awareness operation read-live-activity-push-token failed.",
      });
    });
  });

  it.effect("reports Live Activity token registration as skipped when signed out", () => {
    registerAgentAwarenessConnection();
    const activity = {
      getId: () => "activity-1",
      getPushToken: vi.fn(() => Promise.resolve("activity-token")),
      addPushTokenListener: vi.fn(),
    };

    return Effect.gen(function* () {
      expect(
        yield* withPersistence(registerLiveActivityPushToken({ activity: activity as never })),
      ).toBe(false);
      expect(callsTo("registerLiveActivity")).toEqual([]);
    });
  });

  it.effect(
    "registers running Live Activities with Live agents after the device, without mutating them locally",
    () => {
      const activity = {
        getId: () => "activity-1",
        getPushToken: vi.fn(() => Promise.resolve("activity-token")),
        addPushTokenListener: vi.fn(),
        start: vi.fn(),
        update: vi.fn(),
        end: vi.fn(),
      };
      widgetMocks.getInstances.mockReturnValue([activity] as never);
      setAgentAwarenessAccount("user-a");

      return Effect.gen(function* () {
        yield* runBackgroundOperations();

        // The home-screen widget repaints from a snapshot after the card's token is in.
        expect(liveAgentsMock.calls.map((call) => call.name)).toEqual([
          "registerPushDevice",
          "registerLiveActivity",
          "getAgentActivity",
        ]);
        expect(callsTo("registerLiveActivity")).toEqual([
          {
            name: "registerLiveActivity",
            token: "session-a",
            args: { deviceId: "device-1", activityPushToken: "activity-token" },
          },
        ]);
        expect(activity.start).not.toHaveBeenCalled();
        expect(activity.update).not.toHaveBeenCalled();
        expect(activity.end).not.toHaveBeenCalled();
      });
    },
  );

  it.effect(
    "re-registers active Live Activity tokens when the app returns to the foreground",
    () => {
      const activity = {
        getId: () => "activity-1",
        getPushToken: vi.fn(() => Promise.resolve("activity-token")),
        addPushTokenListener: vi.fn(),
      };
      widgetMocks.getInstances.mockReturnValue([activity] as never);
      setAgentAwarenessAccount("user-a");

      return Effect.gen(function* () {
        yield* runBackgroundOperations();
        activity.getPushToken.mockClear();

        expect(appStateMock.listeners).toHaveLength(1);
        for (const listener of appStateMock.listeners) {
          listener("background");
        }
        yield* runBackgroundOperations();
        expect(activity.getPushToken).not.toHaveBeenCalled();

        for (const listener of appStateMock.listeners) {
          listener("active");
        }
        yield* runBackgroundOperations();
        expect(activity.getPushToken).toHaveBeenCalled();
      });
    },
  );

  it.effect("arms a Live Activity only when Live agents reports running agents", () => {
    const aggregate = {
      title: "T3 Code",
      subtitle: "1 agent working",
      activeCount: 1,
      updatedAt: "2026-09-24T00:00:00.000Z",
      activities: [
        {
          environmentId: "env-1",
          threadId: "thread-1",
          projectTitle: "t3code",
          threadTitle: "Fix the flaky test",
          modelTitle: "Opus",
          phase: "running",
          status: "Working",
          updatedAt: "2026-09-24T00:00:00.000Z",
          deepLink: "/threads/thread-1",
        },
      ],
    };
    liveActivitiesOn();
    setAgentAwarenessAccount("user-a");

    return Effect.gen(function* () {
      yield* runBackgroundOperations();
      expect(callsTo("getAgentActivity")).toMatchObject([{ token: "session-a" }]);
      expect(widgetMocks.start).not.toHaveBeenCalled();

      liveAgentsMock.agentActivity = JSON.stringify({ aggregate });
      widgetMocks.start.mockReturnValueOnce({
        getId: () => "activity-1",
        getPushToken: () => Promise.resolve(null),
        addPushTokenListener: vi.fn(),
      } as never);
      yield* withPersistence(refreshActiveLiveActivityRemoteRegistration());
      // Primed with the module's rows and a stale date, so a card whose updates stop expires.
      expect(widgetMocks.start).toHaveBeenCalledWith(
        expect.objectContaining(aggregate),
        expect.any(Date),
      );
    });
  });

  it("ends local Live Activities and stops foreground reconciliation on cloud sign-out", () => {
    const end = vi.fn(() => Promise.resolve());
    const activity = {
      getId: () => "activity-1",
      getPushToken: vi.fn(() => Promise.resolve("activity-token")),
      addPushTokenListener: vi.fn(),
      end,
    };
    widgetMocks.getInstances.mockReturnValue([activity] as never);
    setAgentAwarenessAccount("user-a");
    expect(appStateMock.listeners).toHaveLength(1);

    setAgentAwarenessAccount(null);

    expect(widgetMocks.dismissEnded).toHaveBeenCalled();
    expect(end).toHaveBeenCalledWith("immediate");
    expect(appStateMock.listeners).toHaveLength(0);
    expect(getAgentAwarenessRegistrationStatus()).toBe("unknown");
    expect(clearAgentAwarenessRegistrationRecord).toHaveBeenCalled();
  });

  it.effect("retries a sign-out unregistration that failed when the app returns", () =>
    Effect.gen(function* () {
      liveAgentsMock.fail = true;
      yield* withPersistence(unregisterAgentAwarenessDevice());
      expect(registrationRecordStore.pendingUnregistration).toEqual({
        deviceId: "device-1",
        pushTokens: ["apns-token"],
      });

      liveAgentsMock.fail = false;
      liveAgentsMock.calls.length = 0;
      for (const listener of appStateMock.listeners) listener("active");
      yield* runBackgroundOperations();
      expect(liveAgentsMock.calls.map((call) => call.name)).toEqual([
        "unregisterDevice",
        "unregisterPushToken",
      ]);
      expect(registrationRecordStore.pendingUnregistration).toBeNull();
      expect(appStateMock.listeners).toHaveLength(0);
    }),
  );

  it.effect("releases a pending unregistration before registering the next account", () => {
    registrationRecordStore.pendingUnregistration = {
      deviceId: "device-1",
      pushTokens: ["old-token"],
    };
    setAgentAwarenessAccount("user-a");
    return Effect.gen(function* () {
      yield* runBackgroundOperations();
      expect(liveAgentsMock.calls.map((call) => [call.name, call.token])).toEqual([
        ["unregisterDevice", undefined],
        ["unregisterPushToken", undefined],
        ["registerPushDevice", "session-a"],
        ["getAgentActivity", "session-a"],
      ]);
      expect(registrationRecordStore.pendingUnregistration).toBeNull();
    });
  });

  it.effect("refreshes the push token after settings changes", () => {
    registerAgentAwarenessConnection();
    return Effect.gen(function* () {
      yield* runBackgroundOperations();
      vi.mocked(Notifications.getDevicePushTokenAsync).mockClear();

      yield* withPersistence(refreshAgentAwarenessRegistration());

      expect(Notifications.getDevicePushTokenAsync).toHaveBeenCalledTimes(1);
    });
  });

  it.effect("marks registration failed when device registration cannot complete", () => {
    vi.mocked(loadOrCreateAgentAwarenessDeviceId).mockRejectedValueOnce(
      new Error("registration failed"),
    );
    setAgentAwarenessAccount("user-a");

    return Effect.gen(function* () {
      // Drive the registration directly so the assertion does not depend on the
      // background queue draining; refreshAgentAwarenessRegistration swallows the
      // error but must record the failed status so the settings toggles cannot
      // read as enabled.
      yield* withPersistence(refreshAgentAwarenessRegistration());
      expect(getAgentAwarenessRegistrationStatus()).toBe("failed");
    });
  });

  it.effect("marks registration failed while Live agents rejects the device, then recovers", () => {
    liveAgentsMock.fail = true;
    setAgentAwarenessAccount("user-a");

    return Effect.gen(function* () {
      const result = yield* Effect.exit(
        withPersistence(
          updateAgentAwarenessRegistrationPreferences({ liveActivitiesEnabled: true }),
        ),
      );
      expect(Exit.isFailure(result)).toBe(true);
      expect(getAgentAwarenessRegistrationStatus()).toBe("failed");
      expect(saveAgentAwarenessRegistrationRecord).not.toHaveBeenCalled();

      liveAgentsMock.fail = false;
      yield* runBackgroundOperations();
      expect(getAgentAwarenessRegistrationStatus()).toBe("registered");
    });
  });

  it("releases the account without ending activities or clearing the registration", () => {
    const end = vi.fn(() => Promise.resolve());
    const activity = {
      getId: () => "activity-1",
      getPushToken: vi.fn(() => Promise.resolve("activity-token")),
      addPushTokenListener: vi.fn(),
      end,
    };
    widgetMocks.getInstances.mockReturnValue([activity] as never);
    registrationRecordStore.current = { identity: "user-a", signature: "sig" };
    setAgentAwarenessAccount("user-a");
    expect(appStateMock.listeners).toHaveLength(1);

    releaseAgentAwarenessAccount();

    expect(appStateMock.listeners).toHaveLength(0);
    expect(end).not.toHaveBeenCalled();
    expect(clearAgentAwarenessRegistrationRecord).not.toHaveBeenCalled();
    expect(registrationRecordStore.current).not.toBeNull();
  });

  it.effect("has no remote push when Live agents is not configured", () => {
    Constants.expoConfig!.extra = {};
    setAgentAwarenessAccount("user-a");

    return Effect.gen(function* () {
      yield* runBackgroundOperations();
      yield* withPersistence(unregisterAgentAwarenessDevice());
      // Nothing can ever succeed, so the status must not stick at "pending".
      expect(getAgentAwarenessRegistrationStatus()).toBe("unknown");
      expect(liveAgentsMock.calls).toEqual([]);
    });
  });

  it.effect("keeps a registered status when a later refresh fails", () => {
    setAgentAwarenessAccount("user-a");

    return Effect.gen(function* () {
      yield* runBackgroundOperations();
      expect(getAgentAwarenessRegistrationStatus()).toBe("registered");

      // Live agents still holds the accepted registration; a transient refresh
      // failure must not flip the settings toggles off.
      vi.mocked(loadOrCreateAgentAwarenessDeviceId).mockRejectedValueOnce(
        new Error("transient failure"),
      );
      yield* withPersistence(refreshAgentAwarenessRegistration());
      expect(getAgentAwarenessRegistrationStatus()).toBe("registered");
    });
  });

  it.effect("does not re-register the same account when nothing has changed", () => {
    setAgentAwarenessAccount("user-a");

    return Effect.gen(function* () {
      yield* withPersistence(refreshAgentAwarenessRegistration());
      expect(getAgentAwarenessRegistrationStatus()).toBe("registered");
      expect(saveAgentAwarenessRegistrationRecord).toHaveBeenCalledTimes(1);

      yield* withPersistence(refreshAgentAwarenessRegistration());
      expect(getAgentAwarenessRegistrationStatus()).toBe("registered");
      expect(saveAgentAwarenessRegistrationRecord).toHaveBeenCalledTimes(1);
      expect(callsTo("registerPushDevice")).toHaveLength(1);
    });
  });

  it.effect("dedupes rapid activity-token re-registrations within the replay window", () => {
    const activity = {
      getId: () => "activity-1",
      getPushToken: vi.fn(() => Promise.resolve("activity-token")),
      addPushTokenListener: vi.fn(),
    };
    widgetMocks.getInstances.mockReturnValue([activity] as never);
    setAgentAwarenessAccount("user-a");

    return Effect.gen(function* () {
      // Drains the sign-in refresh, which registers the activity token.
      yield* runBackgroundOperations();
      expect(callsTo("registerLiveActivity")).toHaveLength(1);

      // A burst refresh (foreground / connection update seconds later) reads
      // the token but must not register it again.
      activity.getPushToken.mockClear();
      yield* withPersistence(refreshActiveLiveActivityRemoteRegistration());
      expect(activity.getPushToken).toHaveBeenCalled();
      expect(callsTo("registerLiveActivity")).toHaveLength(1);
    });
  });

  it.effect("re-registers when the stored account identity differs", () => {
    registrationRecordStore.current = { identity: "someone-else", signature: "stale" };
    setAgentAwarenessAccount("user-a");

    return Effect.gen(function* () {
      yield* withPersistence(refreshAgentAwarenessRegistration());
      expect(saveAgentAwarenessRegistrationRecord).toHaveBeenCalledTimes(1);
    });
  });

  it.effect("coalesces simultaneous sign-in and environment connection registrations", () => {
    vi.mocked(Notifications.getPermissionsAsync).mockClear();
    setAgentAwarenessAccount("user-a");
    registerAgentAwarenessConnection();

    return Effect.gen(function* () {
      yield* runBackgroundOperations();
      expect(Notifications.getPermissionsAsync).toHaveBeenCalledTimes(1);
    });
  });

  it.effect("continues queued device registration after a failed session token lookup", () => {
    const readClerkSessionToken = vi
      .fn<() => Effect.Effect<string | null, ManagedRelaySessionError>>()
      .mockReturnValueOnce(
        Effect.fail(new ManagedRelaySessionError({ message: "auth unavailable" })),
      )
      .mockReturnValue(Effect.succeed("session-a"));
    liveAgentsMock.session = { accountId: "user-a", readClerkSessionToken };
    setAgentAwarenessAccount("user-a");
    const tokenListener = vi.mocked(Notifications.addPushTokenListener).mock.calls.at(-1)?.[0];
    expect(tokenListener).toBeDefined();
    tokenListener?.({ type: "ios", data: "rotated-apns-token" } as never);

    return Effect.gen(function* () {
      yield* runBackgroundOperations();

      expect(backgroundRuntime.pending).toHaveLength(0);
      // The failed registration, the widget's snapshot read, and the retried registration.
      expect(readClerkSessionToken).toHaveBeenCalledTimes(3);
      expect(callsTo("registerPushDevice")).toMatchObject([
        { args: { pushToken: "rotated-apns-token" } },
      ]);
    });
  });

  it.effect("registers rotated push tokens without rereading the native token", () => {
    vi.mocked(Notifications.getDevicePushTokenAsync).mockClear();
    setAgentAwarenessAccount("user-a");

    const tokenListener = vi.mocked(Notifications.addPushTokenListener).mock.calls.at(-1)?.[0];
    expect(tokenListener).toBeDefined();
    tokenListener?.({ type: "ios", data: "rotated-apns-token" } as never);

    return Effect.gen(function* () {
      yield* runBackgroundOperations();
      expect(Notifications.getDevicePushTokenAsync).toHaveBeenCalledTimes(1);
    });
  });

  it.effect("skips the Live Activity seed for an environment not linked to this account", () => {
    liveActivitiesOn();
    environmentConfigsMock.discovery.machines = [{ environmentId: "env-linked" }];
    return signedInAs(
      "user-a",
      Effect.gen(function* () {
        armLocalWork("env-1");
        yield* runBackgroundOperations();
        expect(widgetMocks.start).not.toHaveBeenCalled();
      }),
    );
  });

  it.effect("skips the Live Activity seed when the environment reports publishing disabled", () => {
    liveActivitiesOn();
    environmentConfigsMock.discovery.machines = [{ environmentId: "env-1" }];
    environmentConfigsMock.configs.set("env-1", {
      environment: { capabilities: { agentActivityPublishing: false } },
    });
    return signedInAs(
      "user-a",
      Effect.gen(function* () {
        armLocalWork("env-1");
        yield* runBackgroundOperations();
        expect(widgetMocks.start).not.toHaveBeenCalled();
      }),
    );
  });

  it.effect("seeds the Live Activity for publishing and pre-capability environments", () => {
    liveActivitiesOn();
    environmentConfigsMock.discovery.machines = [
      { environmentId: "env-publishing" },
      { environmentId: "env-pre-capability" },
    ];
    environmentConfigsMock.configs.set("env-publishing", {
      environment: { capabilities: { agentActivityPublishing: true } },
    });
    return signedInAs(
      "user-a",
      Effect.gen(function* () {
        armLocalWork("env-publishing");
        yield* runBackgroundOperations();
        expect(widgetMocks.start).toHaveBeenCalledTimes(1);

        // An environment without the capability may run an older server that
        // still publishes; only an explicit false skips the seed.
        widgetMocks.start.mockClear();
        armLocalWork("env-pre-capability");
        yield* runBackgroundOperations();
        expect(widgetMocks.start).toHaveBeenCalledTimes(1);
      }),
    );
  });

  it.effect.each(["ios", "android"] as const)(
    "registers %s without a push token once notification permission is revoked",
    (os) => {
      vi.spyOn(Platform, "OS", "get").mockReturnValue(os);
      vi.mocked(Notifications.getDevicePushTokenAsync).mockResolvedValue({
        type: os,
        data: "initial",
      });
      setAgentAwarenessAccount("user-a");
      return Effect.gen(function* () {
        yield* runBackgroundOperations();
        expect(callsTo("registerPushDevice")).toMatchObject([{ args: { pushToken: "initial" } }]);
        vi.mocked(Notifications.getPermissionsAsync).mockResolvedValueOnce(permission(false));
        const listener = vi.mocked(Notifications.addPushTokenListener).mock.calls.at(-1)![0];
        listener({ type: os, data: "rotated" });
        yield* runBackgroundOperations();
        // The module learns it gets no more alerts; the rotated token isn't sent.
        expect(callsTo("registerPushDevice")).toMatchObject([
          { args: { pushToken: "initial" } },
          { args: { pushToken: "" } },
        ]);
      });
    },
  );

  it.effect("registers an iPhone for Live Activities without notification permission", () => {
    vi.mocked(Notifications.getPermissionsAsync).mockResolvedValue(permission(false));
    liveActivitiesOn();
    setAgentAwarenessAccount("user-a");
    return Effect.gen(function* () {
      yield* runBackgroundOperations();
      expect(callsTo("registerPushDevice").map((call) => call.args)).toEqual([
        { ...iosDevice, pushToken: "", liveActivitiesEnabled: true },
      ]);
      // Registered for Live Activities only: notifications must not read as on.
      expect(getAgentAwarenessRegistrationStatus()).toBe("registered");
      expect(agentAwarenessNotificationsReady()).toBe(false);
    });
  });

  it.effect(
    "releases the phone's push and Live Activity tokens over a throwaway identity after sign-out",
    () => {
      const activity = {
        getId: () => "activity-1",
        getPushToken: vi.fn(() => Promise.resolve("activity-token")),
        addPushTokenListener: vi.fn(),
        start: vi.fn(),
        update: vi.fn(),
        end: vi.fn(),
      };
      widgetMocks.getInstances.mockReturnValue([activity] as never);
      setAgentAwarenessAccount("user-a");
      return Effect.gen(function* () {
        yield* runBackgroundOperations();
        setAgentAwarenessAccount(null);
        yield* withPersistence(unregisterAgentAwarenessDevice());
        expect(callsTo("unregisterPushToken")).toEqual([
          { name: "unregisterPushToken", token: undefined, args: { pushToken: "apns-token" } },
          { name: "unregisterPushToken", token: undefined, args: { pushToken: "activity-token" } },
        ]);
        expect(callsTo("unregisterDevice")).toEqual([
          { name: "unregisterDevice", token: undefined, args: { deviceId: "device-1" } },
        ]);
      });
    },
  );

  it.effect("registers an Android FCM token without invoking Apple Live Activities", () => {
    vi.spyOn(Platform, "OS", "get").mockReturnValue("android");
    vi.mocked(Notifications.getDevicePushTokenAsync).mockResolvedValue({
      type: "android",
      data: "fcm-token",
    });
    vi.mocked(loadPreferences).mockResolvedValue({});
    setAgentAwarenessAccount("user-a");
    return Effect.gen(function* () {
      yield* withPersistence(refreshAgentAwarenessRegistration());
      expect(callsTo("registerPushDevice").at(-1)?.args).toEqual({
        deviceId: "device-1",
        accountId: "user-a",
        platform: "android",
        pushToken: "fcm-token",
        bundleId: "",
        apsEnvironment: "",
        label: "Android device",
        liveActivitiesEnabled: true,
        appVersion: "1.0.0",
        osVersion: "",
      });
      expect(widgetMocks.getInstances).not.toHaveBeenCalled();
      expect(configureAndroidAgentNotifications).toHaveBeenCalledWith("device-1", "user-a", true);
      setAgentAwarenessAccount("user-b");
      expect(clearAndroidAgentNotifications).toHaveBeenCalled();
    });
  });

  it.effect(
    "preserves same-account Android notifications and replays on remount and later foreground",
    () => {
      vi.spyOn(Platform, "OS", "get").mockReturnValue("android");
      vi.mocked(Notifications.getDevicePushTokenAsync).mockResolvedValue({
        type: "android",
        data: "fcm-token",
      });
      setAgentAwarenessAccount("user-a");
      return Effect.gen(function* () {
        yield* runBackgroundOperations();
        expect(getAgentAwarenessRegistrationStatus()).toBe("registered");
        expect(saveAgentAwarenessRegistrationRecord).toHaveBeenCalledTimes(1);
        yield* withPersistence(refreshAgentAwarenessRegistration());
        expect(saveAgentAwarenessRegistrationRecord).toHaveBeenCalledTimes(1);
        releaseAgentAwarenessAccount();
        setAgentAwarenessAccount("user-a");
        yield* runBackgroundOperations();
        expect(clearAndroidAgentNotifications).not.toHaveBeenCalled();
        expect(saveAgentAwarenessRegistrationRecord).toHaveBeenCalledTimes(2);
        for (const listener of appStateMock.listeners) listener("active");
        yield* runBackgroundOperations();
        expect(saveAgentAwarenessRegistrationRecord).toHaveBeenCalledTimes(2);
        yield* TestClock.adjust("60001 millis");
        for (const listener of appStateMock.listeners) listener("active");
        yield* runBackgroundOperations();
        expect(saveAgentAwarenessRegistrationRecord).toHaveBeenCalledTimes(3);
        expect(clearAndroidAgentNotifications).not.toHaveBeenCalled();
        expect(widgetMocks.getInstances).not.toHaveBeenCalled();
        setAgentAwarenessAccount(null);
        expect(clearAndroidAgentNotifications).toHaveBeenCalled();
        expect(clearAgentAwarenessRegistrationRecord).toHaveBeenCalled();
      });
    },
  );

  it.effect(
    "does not reconfigure or register a detached Android account from an in-flight operation",
    () => {
      vi.spyOn(Platform, "OS", "get").mockReturnValue("android");
      setAgentAwarenessAccount("user-a");
      releaseAgentAwarenessAccount();
      vi.mocked(configureAndroidAgentNotifications).mockClear();
      return Effect.gen(function* () {
        yield* runBackgroundOperations();
        expect(configureAndroidAgentNotifications).not.toHaveBeenCalled();
        expect(saveAgentAwarenessRegistrationRecord).not.toHaveBeenCalled();
      });
    },
  );
});
