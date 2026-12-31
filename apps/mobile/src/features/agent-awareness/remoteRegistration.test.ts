/// <reference types="node" />

import * as NodeCrypto from "node:crypto";

import { beforeEach, vi } from "vite-plus/test";
import { describe, expect, it } from "@effect/vitest";
import Constants from "expo-constants";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";
import { ManagedRelay } from "@t3tools/client-runtime/relay";

import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RelayAgentActivityAggregateState } from "@t3tools/contracts/relay";
import { verifyDpopProof } from "@t3tools/shared/dpop";
import * as Dpop from "../cloud/dpop";
import * as ManagedRelayLayer from "../cloud/managedRelayLayer";
import {
  clearAgentAwarenessRegistrationRecord,
  loadAgentAwarenessDeviceId,
  loadAgentAwarenessRegistrationRecord,
  loadOrCreateAgentAwarenessDeviceId,
  loadPreferences,
  saveAgentAwarenessRegistrationRecord,
} from "../../persistence/imperative";
import {
  MobilePreferencesLoadError,
  MobilePreferencesStore,
  type Preferences,
} from "../../persistence/mobile-preferences";
import { MobileSecureStorageError } from "../../persistence/mobile-secure-storage";
import * as MobileStorage from "../../persistence/mobile-storage";
import {
  __resetAgentAwarenessRemoteRegistrationForTest,
  agentAwarenessNotificationsReady,
  armAgentAwarenessLiveActivityForLocalWork,
  getAgentAwarenessRegistrationStatus,
  refreshActiveLiveActivityRemoteRegistration,
  refreshAgentAwarenessRegistration,
  registerLiveActivityPushToken,
  setAgentAwarenessRelayTokenProvider,
  type AgentAwarenessRegistrationError,
  type AgentAwarenessRegistrationServices,
} from "./remoteRegistration";
import * as Notifications from "expo-notifications";
import { Platform } from "react-native";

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
}));
const backgroundRuntime = vi.hoisted(() => ({
  pending: [] as Array<{
    readonly operation: unknown;
    readonly resolve: (exit: Exit.Exit<unknown, unknown>) => void;
  }>,
}));
const appStateMock = vi.hoisted(() => ({
  currentState: "active",
  listeners: [] as Array<(state: string) => void>,
}));
const registrationRecordStore = vi.hoisted(() => ({
  current: null as {
    readonly identity: string;
    readonly signature: string;
    readonly pushToStartToken?: string;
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

vi.mock("expo-widgets", () => ({
  addPushToStartTokenListener: vi.fn(() => ({ remove: vi.fn() })),
}));

vi.mock("../../widgets/publishAgentActivityWidget", () => ({
  publishAgentActivityWidget: publishWidgetMock,
}));

vi.mock("./agentLiveActivity", () => ({
  dismissEndedAgentLiveActivities: widgetMocks.dismissEnded,
  getAgentLiveActivities: widgetMocks.getInstances,
  startAgentLiveActivity: widgetMocks.start,
}));

// Avoid importing the native connection stack; this gate only needs configs.
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: {
    get: () => environmentConfigsMock.configs,
  },
}));

vi.mock("../../state/server", () => ({
  environmentServerConfigsAtom: Symbol("environmentServerConfigsAtom"),
}));

vi.mock("expo-notifications", () => ({
  AndroidImportance: { NONE: 0, HIGH: 4 },
  getNotificationChannelAsync: vi.fn(() => Promise.resolve(null)),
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
    get Version() {
      return "18.0";
    },
  },
  AppState: {
    get currentState() {
      return appStateMock.currentState;
    },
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
  loadAgentAwarenessDeviceId: vi.fn(() => Promise.resolve("device-1")),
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
}));

function proofIat(proof: string): number {
  const payload = proof.split(".")[1];
  if (!payload) {
    throw new Error("Missing DPoP payload.");
  }
  const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
    readonly iat: number;
  };
  return decoded.iat;
}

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
      loadAgentAwarenessDeviceId: Effect.tryPromise({
        try: () => loadAgentAwarenessDeviceId(),
        catch: storageFailure,
      }),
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

const layerRelayTest = ManagedRelayLayer.layer("https://relay.example.test").pipe(
  Layer.provide(Layer.mergeAll(FetchHttpClient.layer, Dpop.layer)),
  Layer.merge(layerPersistenceTest),
);

// A relay that issues a DPoP token and accepts every registration.
const stubRelayFetch = () => {
  const fetchMock = vi.fn((request: RequestInfo | URL) => {
    const url = request instanceof Request ? request.url : String(request);
    return Promise.resolve(
      Response.json(
        url.endsWith("/v1/client/dpop-token")
          ? {
              access_token: "relay-dpop-token",
              issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
              token_type: "DPoP",
              expires_in: 300,
              scope: "mobile:registration",
            }
          : { ok: true },
      ),
    );
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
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
        pending.operation as Effect.Effect<
          unknown,
          AgentAwarenessRegistrationError,
          AgentAwarenessRegistrationServices
        >,
      );
      yield* Effect.sync(() => {
        pending.resolve(exit);
      });
    }
  },
);

describe("makeRelayDeviceRegistrationRequest", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.mocked(Notifications.getDevicePushTokenAsync).mockResolvedValue({
      type: "ios",
      data: "apns-token",
    });
    vi.mocked(Notifications.getPermissionsAsync).mockReset();
    vi.mocked(Notifications.getPermissionsAsync).mockResolvedValue({
      granted: true,
    } as Awaited<ReturnType<typeof Notifications.getPermissionsAsync>>);
    vi.mocked(Notifications.getNotificationChannelAsync).mockResolvedValue(null);
    vi.unstubAllGlobals();
    vi.stubGlobal("__DEV__", false);
    secureStore.clear();
    backgroundRuntime.pending.length = 0;
    Constants.expoConfig!.extra = {};
    __resetAgentAwarenessRemoteRegistrationForTest();
    appStateMock.listeners.length = 0;
    appStateMock.currentState = "active";
    registrationRecordStore.current = null;
    vi.mocked(saveAgentAwarenessRegistrationRecord).mockClear();
    vi.mocked(loadAgentAwarenessRegistrationRecord).mockClear();
    vi.mocked(clearAgentAwarenessRegistrationRecord).mockClear();
    vi.mocked(loadOrCreateAgentAwarenessDeviceId).mockResolvedValue("device-1");
    vi.mocked(loadPreferences).mockResolvedValue({ liveActivitiesEnabled: false });
    widgetMocks.getInstances.mockReset();
    widgetMocks.getInstances.mockReturnValue([]);
    widgetMocks.start.mockClear();
    publishWidgetMock.mockClear();
    widgetMocks.dismissEnded.mockReset();
    environmentConfigsMock.configs.clear();
  });

  it.effect("registers a Live Activity push token that rotates after registration", () => {
    const registeredTokens: Array<string> = [];
    vi.stubGlobal("fetch", async (request: RequestInfo | URL, init?: RequestInit) => {
      const url = request instanceof Request ? request.url : String(request);
      if (url.endsWith("/v1/client/dpop-token")) {
        return Response.json({
          access_token: "relay-dpop-token",
          issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
          token_type: "DPoP",
          expires_in: 300,
          scope: "mobile:registration",
        });
      }
      if (url.endsWith("/v1/mobile/live-activities")) {
        const body = request instanceof Request ? await request.text() : String(init?.body);
        registeredTokens.push(
          (JSON.parse(body) as { readonly activityPushToken: string }).activityPushToken,
        );
      }
      return Response.json({ ok: true });
    });
    Constants.expoConfig!.extra = { relay: { url: "https://relay.example.test/" } };
    setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-user-a"));
    let tokenListener: ((event: { readonly pushToken: string }) => void) | undefined;
    const activity = {
      getId: () => "activity-1",
      getPushToken: vi.fn(() => Promise.resolve("activity-token")),
      addPushTokenListener: vi.fn((listener: typeof tokenListener) => {
        tokenListener = listener;
        return { remove: vi.fn() };
      }),
    };

    return Effect.gen(function* () {
      yield* runBackgroundOperations();
      expect(yield* registerLiveActivityPushToken({ activity: activity as never })).toBe(true);

      tokenListener?.({ pushToken: "rotated-activity-token" });
      yield* runBackgroundOperations();

      expect(registeredTokens).toEqual(["activity-token", "rotated-activity-token"]);
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
      Effect.provide(layerRelayTest),
    );
  });

  it.effect("registers the device again when the relay no longer has it", () => {
    const calls: Array<string> = [];
    let rejectLiveActivity = true;
    vi.stubGlobal("fetch", (request: RequestInfo | URL) => {
      const url = request instanceof Request ? request.url : String(request);
      if (url.endsWith("/v1/client/dpop-token")) {
        return Promise.resolve(
          Response.json({
            access_token: "relay-dpop-token",
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
            token_type: "DPoP",
            expires_in: 300,
            scope: "mobile:registration",
          }),
        );
      }
      const path = new URL(url).pathname;
      if (path === "/v1/mobile/devices" || path === "/v1/mobile/live-activities") calls.push(path);
      if (url.endsWith("/v1/mobile/live-activities") && rejectLiveActivity) {
        rejectLiveActivity = false;
        return Promise.resolve(
          Response.json(
            {
              _tag: "RelayMobileDeviceNotRegisteredError",
              code: "mobile_device_not_registered",
              traceId: "trace-1",
            },
            { status: 404 },
          ),
        );
      }
      return Promise.resolve(Response.json({ ok: true }));
    });
    Constants.expoConfig!.extra = { relay: { url: "https://relay.example.test/" } };
    setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-user-a"));
    const activity = {
      getId: () => "activity-1",
      getPushToken: vi.fn(() => Promise.resolve("activity-token")),
      addPushTokenListener: vi.fn(() => ({ remove: vi.fn() })),
    };

    return Effect.gen(function* () {
      yield* runBackgroundOperations();
      expect(registrationRecordStore.current).not.toBeNull();

      expect(yield* registerLiveActivityPushToken({ activity: activity as never })).toBe(true);
      expect(calls).toEqual([
        "/v1/mobile/devices",
        "/v1/mobile/live-activities",
        "/v1/mobile/devices",
        "/v1/mobile/live-activities",
      ]);
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
      Effect.provide(layerRelayTest),
    );
  });

  // Stubbed before the effect is built, so the provided Fetch service is the stub.
  function stubLiveActivityRelay() {
    const registrations: unknown[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/v1/client/dpop-token")) {
        return Response.json({
          access_token: "relay-dpop-token",
          issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
          token_type: "DPoP",
          expires_in: 300,
          scope: "mobile:registration",
        });
      }
      if (request.url.endsWith("/v1/mobile/live-activities")) {
        registrations.push(await request.json());
      }
      return Response.json({ ok: true });
    });
    Constants.expoConfig!.extra = { relay: { url: "https://relay.example.test/" } };
    return registrations;
  }

  const armCardOnSend = Effect.fn("TestRemoteRegistration.armCardOnSend")(function* (activity: {
    readonly getId: () => string;
  }) {
    vi.mocked(loadPreferences).mockResolvedValue({} as Preferences);
    setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-user-a"));
    yield* runBackgroundOperations();

    const started = new Promise<void>((resolve) => {
      widgetMocks.start.mockImplementationOnce(() => {
        widgetMocks.getInstances.mockReturnValue([activity] as never);
        resolve();
        return activity;
      });
    });
    armAgentAwarenessLiveActivityForLocalWork({
      environmentId: "env-1" as EnvironmentId,
      threadTitle: "Fix the widget",
      projectTitle: "t3code",
    });
    yield* Effect.promise(() => started);
    yield* runBackgroundOperations();
  });

  it.effect.each(["missed", "rejected"] as const)(
    "retries a card armed on send after its token event was %s",
    (tokenEvent) => {
      const registrations = stubLiveActivityRelay();
      let pushToken: string | null = null;
      let tokenListener: ((event: { readonly pushToken: string }) => void) | undefined;
      const activity = {
        getId: () => "activity-1",
        getPushToken: vi.fn(() => Promise.resolve(pushToken)),
        addPushTokenListener: vi.fn((listener: typeof tokenListener) => {
          tokenListener = listener;
        }),
        end: vi.fn(() => Promise.resolve()),
      };
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

      return Effect.gen(function* () {
        yield* armCardOnSend(activity);
        expect(registrations).toEqual([]);

        pushToken = "activity-token";
        if (tokenEvent === "rejected") {
          const client = yield* ManagedRelay.ManagedRelayClient;
          vi.spyOn(client, "registerLiveActivity").mockReturnValueOnce(
            Effect.fail(
              new ManagedRelay.ManagedRelayRequestFailedError({
                action: "register relay live activity",
                cause: new Error("Offline"),
                transportFailed: true,
              }),
            ),
          );
          tokenListener?.({ pushToken });
          yield* runBackgroundOperations();
          expect(registrations).toEqual([]);
        }
        vi.advanceTimersByTime(15_000);
        yield* runBackgroundOperations();
        expect(registrations).toEqual([
          { deviceId: "device-1", activityPushToken: "activity-token" },
        ]);

        appStateMock.currentState = "background";
        for (const listener of appStateMock.listeners) listener("background");
        yield* runBackgroundOperations();
        expect(activity.end).not.toHaveBeenCalled();
      }).pipe(
        Effect.ensuring(Effect.sync(() => vi.useRealTimers())),
        Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
        Effect.provide(layerRelayTest),
      );
    },
  );

  it.effect(
    "keeps a card whose first token read was still pending when the app backgrounded",
    () => {
      const registrations = stubLiveActivityRelay();
      let tokenListener: ((event: { readonly pushToken: string }) => void) | undefined;
      const firstReadStarted = Promise.withResolvers<void>();
      const firstRead = Promise.withResolvers<string | null>();
      const activity = {
        getId: () => "activity-1",
        getPushToken: vi
          .fn((): Promise<string | null> => Promise.resolve(null))
          .mockImplementationOnce(() => {
            firstReadStarted.resolve();
            return firstRead.promise;
          }),
        addPushTokenListener: vi.fn((listener: typeof tokenListener) => {
          tokenListener = listener;
        }),
        end: vi.fn(() => Promise.resolve()),
      };

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      return Effect.gen(function* () {
        const arming = yield* Effect.forkChild(armCardOnSend(activity));
        yield* Effect.promise(() => firstReadStarted.promise);

        appStateMock.currentState = "background";
        for (const listener of appStateMock.listeners) listener("background");
        const cleanup = backgroundRuntime.pending.shift()!;
        const cleaningUp = yield* Effect.forkChild(
          cleanup.operation as Effect.Effect<unknown, never, ManagedRelay.ManagedRelayClient>,
        );
        firstRead.resolve(null);
        yield* Fiber.join(arming);
        yield* TestClock.adjust("1 second");
        expect(activity.end).not.toHaveBeenCalled();

        tokenListener?.({ pushToken: "activity-token" });
        yield* runBackgroundOperations();
        yield* Fiber.join(cleaningUp);
        expect(registrations).toEqual([
          { deviceId: "device-1", activityPushToken: "activity-token" },
        ]);
        expect(activity.end).not.toHaveBeenCalled();
      }).pipe(
        Effect.ensuring(Effect.sync(() => vi.useRealTimers())),
        Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
        Effect.provide(layerRelayTest),
      );
    },
  );

  it.effect.each(["never arrives", "arrives after the app backgrounds"] as const)(
    "settles a card armed without a token when the token %s",
    (token) => {
      const registrations = stubLiveActivityRelay();
      let tokenListener: ((event: { readonly pushToken: string }) => void) | undefined;
      const activity = {
        getId: () => "activity-1",
        getPushToken: vi.fn((): Promise<string | null> => Promise.resolve(null)),
        addPushTokenListener: vi.fn((listener: typeof tokenListener) => {
          tokenListener = listener;
        }),
        end: vi.fn(() => Promise.resolve()),
      };

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      return Effect.gen(function* () {
        // iOS reports inactive while Control Center or a call covers the app.
        appStateMock.currentState = "inactive";
        yield* armCardOnSend(activity);
        expect(activity.end).not.toHaveBeenCalled();

        appStateMock.currentState = "background";
        for (const listener of appStateMock.listeners) listener("background");
        const cleanup = yield* Effect.forkChild(runBackgroundOperations());
        if (token === "never arrives") {
          yield* TestClock.adjust("3 seconds");
          yield* Fiber.join(cleanup);
          expect(registrations).toEqual([]);
          expect(activity.end).toHaveBeenCalledWith("immediate");
          expect(vi.getTimerCount()).toBe(0);
          return;
        }

        // ActivityKit issues the token while iOS still runs the backgrounded app.
        yield* TestClock.adjust("1 second");
        expect(activity.end).not.toHaveBeenCalled();
        tokenListener?.({ pushToken: "activity-token" });
        const registration = backgroundRuntime.pending.shift()!;
        yield* registration.operation as Effect.Effect<
          unknown,
          AgentAwarenessRegistrationError,
          ManagedRelay.ManagedRelayClient
        >;
        yield* Fiber.join(cleanup);
        expect(registrations).toEqual([
          { deviceId: "device-1", activityPushToken: "activity-token" },
        ]);
        expect(activity.end).not.toHaveBeenCalled();
      }).pipe(
        Effect.ensuring(Effect.sync(() => vi.useRealTimers())),
        Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
        Effect.provide(layerRelayTest),
      );
    },
  );

  it.effect.each([
    ["accepted", "token listener"],
    ["rejected", "token listener"],
    ["rejected", "retry"],
    ["accepted", "background cleanup"],
    ["rejected", "background cleanup"],
  ] as const)(
    "settles a card whose registration is still in flight in the background once the relay has %s it (%s)",
    ([outcome, registeredBy]) => {
      const registrations = stubLiveActivityRelay();
      let pushToken: string | null = null;
      let tokenListener: ((event: { readonly pushToken: string }) => void) | undefined;
      const activity = {
        getId: () => "activity-1",
        getPushToken: vi.fn(() => Promise.resolve(pushToken)),
        addPushTokenListener: vi.fn((listener: typeof tokenListener) => {
          tokenListener = listener;
        }),
        end: vi.fn(() => Promise.resolve()),
      };

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      return Effect.gen(function* () {
        yield* armCardOnSend(activity);

        const relayRequested = yield* Deferred.make<void>();
        const relayReply = yield* Deferred.make<void>();
        const relaySettled = yield* Deferred.make<void>();
        const client = yield* ManagedRelay.ManagedRelayClient;
        const register = client.registerLiveActivity;
        vi.spyOn(client, "registerLiveActivity").mockImplementationOnce((...args) =>
          Deferred.succeed(relayRequested, undefined).pipe(
            Effect.andThen(Deferred.await(relayReply)),
            Effect.andThen(
              outcome === "accepted"
                ? register(...args)
                : Effect.fail(
                    new ManagedRelay.ManagedRelayRequestFailedError({
                      action: "register relay live activity",
                      cause: new Error("Offline"),
                      transportFailed: true,
                    }),
                  ),
            ),
            Effect.ensuring(Deferred.succeed(relaySettled, undefined)),
          ),
        );
        let inFlight: Fiber.Fiber<unknown, AgentAwarenessRegistrationError> | undefined;
        if (registeredBy === "background cleanup") {
          pushToken = "activity-token";
        } else {
          if (registeredBy === "retry") {
            pushToken = "activity-token";
            vi.advanceTimersByTime(15_000);
          } else {
            tokenListener?.({ pushToken: "activity-token" });
          }
          const registration = backgroundRuntime.pending.shift()!;
          inFlight = yield* Effect.forkChild(
            registration.operation as Effect.Effect<
              unknown,
              AgentAwarenessRegistrationError,
              ManagedRelay.ManagedRelayClient
            >,
          );
        }

        appStateMock.currentState = "background";
        for (const listener of appStateMock.listeners) listener("background");
        const cleanup = yield* Effect.forkChild(runBackgroundOperations());
        yield* Deferred.await(relayRequested);
        yield* TestClock.adjust("3 seconds");
        yield* Fiber.join(cleanup);
        // Ending it now would let the late token replace a newer card's on the relay.
        expect(activity.end).not.toHaveBeenCalled();

        yield* Deferred.succeed(relayReply, undefined);
        if (inFlight) {
          yield* Fiber.join(inFlight);
        } else {
          yield* Deferred.await(relaySettled);
          // Let the detached probe finish its post-failure cleanup before asserting.
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
        }
        if (outcome === "accepted") {
          expect(registrations).toEqual([
            { deviceId: "device-1", activityPushToken: "activity-token" },
          ]);
          expect(activity.end).not.toHaveBeenCalled();
          return;
        }
        expect(activity.end).toHaveBeenCalledWith("immediate");
        tokenListener?.({ pushToken: "activity-token-2" });
        yield* runBackgroundOperations();
        expect(registrations).toEqual([]);
      }).pipe(
        Effect.ensuring(Effect.sync(() => vi.useRealTimers())),
        Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
        Effect.provide(layerRelayTest),
      );
    },
  );

  it("ends local Live Activities and stops foreground reconciliation on cloud sign-out", () => {
    const end = vi.fn(() => Promise.resolve());
    const activity = {
      getId: () => "activity-1",
      getPushToken: vi.fn(() => Promise.resolve("activity-token")),
      addPushTokenListener: vi.fn(),
      end,
    };
    widgetMocks.getInstances.mockReturnValue([activity] as never);
    setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-user-a"));
    expect(appStateMock.listeners).toHaveLength(1);

    setAgentAwarenessRelayTokenProvider(null);

    expect(end).toHaveBeenCalledWith("immediate");
    expect(widgetMocks.dismissEnded).toHaveBeenCalled();
    expect(appStateMock.listeners).toHaveLength(0);
  });

  it.effect("registers the APNs device when cloud auth becomes available", () => {
    const fetchMock = stubRelayFetch();
    Constants.expoConfig!.extra = {
      relay: {
        url: "https://relay.example.test/",
      },
    };

    setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-user-a"));

    return Effect.gen(function* () {
      yield* runBackgroundOperations();

      const requestUrl = (request: unknown) =>
        request instanceof Request ? request.url : String(request);
      const deviceCalls = fetchMock.mock.calls.filter(([request]) =>
        requestUrl(request).endsWith("/v1/mobile/devices"),
      );
      expect(deviceCalls).toHaveLength(1);
      const [request, init] = deviceCalls[0] as unknown as [unknown, RequestInit | undefined];
      const url = requestUrl(request);
      const method = request instanceof Request ? request.method : init?.method;
      const headers = request instanceof Request ? request.headers : new Headers(init?.headers);
      const dpop = headers.get("dpop");
      expect(url).toBe("https://relay.example.test/v1/mobile/devices");
      expect(method).toBe("POST");
      expect(headers.get("authorization")).toBe("DPoP relay-dpop-token");
      expect(dpop).toEqual(expect.any(String));
      if (!dpop) {
        throw new Error("Missing DPoP header.");
      }
      expect(
        verifyDpopProof({
          proof: dpop,
          method: "POST",
          url: "https://relay.example.test/v1/mobile/devices",
          expectedAccessToken: "relay-dpop-token",
          nowEpochSeconds: proofIat(dpop),
        }),
      ).toMatchObject({ ok: true });
      expect(getAgentAwarenessRegistrationStatus()).toBe("registered");
    }).pipe(Effect.provide(layerRelayTest));
  });

  it.effect("keeps a registered status when a later refresh fails", () => {
    stubRelayFetch();
    Constants.expoConfig!.extra = {
      relay: {
        url: "https://relay.example.test/",
      },
    };
    setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-user-a"));

    return Effect.gen(function* () {
      yield* runBackgroundOperations();
      expect(getAgentAwarenessRegistrationStatus()).toBe("registered");

      vi.mocked(loadOrCreateAgentAwarenessDeviceId).mockRejectedValueOnce(
        new Error("transient failure"),
      );
      yield* refreshAgentAwarenessRegistration();
      expect(getAgentAwarenessRegistrationStatus()).toBe("registered");
    }).pipe(Effect.provide(layerRelayTest));
  });

  it.effect("does not re-register the same account when nothing has changed", () => {
    stubRelayFetch();
    Constants.expoConfig!.extra = {
      relay: {
        url: "https://relay.example.test/",
      },
    };
    setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-user-a"));

    return Effect.gen(function* () {
      yield* refreshAgentAwarenessRegistration();
      expect(getAgentAwarenessRegistrationStatus()).toBe("registered");
      expect(saveAgentAwarenessRegistrationRecord).toHaveBeenCalledTimes(1);
      expect(registrationRecordStore.current).not.toBeNull();

      vi.mocked(saveAgentAwarenessRegistrationRecord).mockClear();
      yield* refreshAgentAwarenessRegistration();
      expect(getAgentAwarenessRegistrationStatus()).toBe("registered");
      expect(saveAgentAwarenessRegistrationRecord).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layerRelayTest));
  });

  it.effect("continues queued device registration after a failed auth lookup", () => {
    Constants.expoConfig!.extra = {
      relay: {
        url: "https://relay.example.test/",
      },
    };

    // Sign-in first reads the widget snapshot, then registers the device; fail
    // both lookups so the queued registration is the one that must recover.
    const tokenProvider = vi
      .fn<() => Promise<string | null>>()
      .mockRejectedValueOnce(new Error("auth unavailable"))
      .mockRejectedValueOnce(new Error("auth unavailable"))
      .mockResolvedValue("clerk-token-user-a");
    setAgentAwarenessRelayTokenProvider(tokenProvider);
    const tokenListener = vi.mocked(Notifications.addPushTokenListener).mock.calls.at(-1)?.[0];
    expect(tokenListener).toBeDefined();
    tokenListener?.({ type: "ios", data: "rotated-apns-token" } as never);

    return Effect.gen(function* () {
      yield* runBackgroundOperations();

      expect(backgroundRuntime.pending).toHaveLength(0);
      expect(tokenProvider).toHaveBeenCalledTimes(3);
    }).pipe(Effect.provide(layerRelayTest));
  });

  const stubAndroidDeviceRelay = () => {
    vi.spyOn(Platform, "OS", "get").mockReturnValue("android");
    vi.spyOn(Platform, "Version", "get").mockReturnValue(36);
    const registrations: Array<{
      readonly preferences: { readonly notificationsEnabled: boolean };
    }> = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/v1/client/dpop-token")) {
        return Response.json({
          access_token: "relay-dpop-token",
          issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
          token_type: "DPoP",
          expires_in: 300,
          scope: "mobile:registration",
        });
      }
      if (request.url.endsWith("/v1/mobile/devices")) {
        registrations.push(await request.json());
      }
      return Response.json({ ok: true });
    });
    Constants.expoConfig!.extra = { relay: { url: "https://relay.example.test" } };
    return registrations;
  };

  it.effect("keeps notifications enabled when a refresh cannot read the push token", () => {
    const registrations = stubAndroidDeviceRelay();
    vi.mocked(Notifications.getDevicePushTokenAsync).mockResolvedValue({
      type: "android",
      data: "fcm-token",
    });
    setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-user-a"), "user-a");

    return Effect.gen(function* () {
      yield* runBackgroundOperations();
      expect(registrations).toMatchObject([{ preferences: { notificationsEnabled: true } }]);
      expect(getAgentAwarenessRegistrationStatus()).toBe("registered");

      vi.mocked(Notifications.getDevicePushTokenAsync).mockRejectedValueOnce(
        new Error("SERVICE_NOT_AVAILABLE"),
      );
      yield* refreshAgentAwarenessRegistration();

      expect(registrations).toMatchObject([{ preferences: { notificationsEnabled: true } }]);
      expect(agentAwarenessNotificationsReady()).toBe(true);

      // A lookup that started before a rotation must not replace the rotated token.
      let resolveStaleLookup: (token: { type: "android"; data: string }) => void = () => {};
      let markLookupStarted: () => void = () => {};
      const lookupStarted = new Promise<void>((resolve) => {
        markLookupStarted = resolve;
      });
      vi.mocked(Notifications.getDevicePushTokenAsync).mockImplementationOnce(() => {
        markLookupStarted();
        return new Promise((resolve) => {
          resolveStaleLookup = resolve;
        });
      });
      const staleRefresh = yield* Effect.forkChild(refreshAgentAwarenessRegistration());
      yield* Effect.promise(() => lookupStarted);
      const listener = vi.mocked(Notifications.addPushTokenListener).mock.calls.at(-1)![0];
      listener({ type: "android", data: "rotated-fcm-token" } as never);
      yield* runBackgroundOperations();
      resolveStaleLookup({ type: "android", data: "fcm-token" });
      yield* Fiber.join(staleRefresh);
      vi.mocked(Notifications.getDevicePushTokenAsync).mockRejectedValueOnce(
        new Error("SERVICE_NOT_AVAILABLE"),
      );
      yield* refreshAgentAwarenessRegistration();

      expect(registrations.at(-1)).toMatchObject({ pushToken: "rotated-fcm-token" });
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
      Effect.provide(layerRelayTest),
    );
  });

  it.effect.each(["blocked", "unavailable"] as const)(
    "keeps Android push delivery registered when the alert channel is %s",
    (channelState) => {
      vi.mocked(loadPreferences).mockResolvedValue({ liveActivitiesEnabled: true });
      vi.spyOn(Platform, "OS", "get").mockReturnValue("android");
      vi.spyOn(Platform, "Version", "get").mockReturnValue(36);
      vi.mocked(Notifications.getDevicePushTokenAsync).mockResolvedValue({
        type: "android",
        data: "fcm-token",
      });
      vi.mocked(Notifications.getNotificationChannelAsync).mockResolvedValue({
        id: "agent-alerts",
        name: "Agent alerts",
        importance: Notifications.AndroidImportance.NONE,
      } as Awaited<ReturnType<typeof Notifications.getNotificationChannelAsync>>);
      if (channelState === "unavailable") {
        vi.mocked(Notifications.getNotificationChannelAsync).mockRejectedValue(
          new Error("Android channel lookup failed"),
        );
      }
      const registrations: unknown[] = [];
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        if (request.url.endsWith("/v1/client/dpop-token")) {
          return Response.json({
            access_token: "dpop",
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
            token_type: "DPoP",
            expires_in: 300,
            scope: "mobile:registration",
          });
        }
        registrations.push(await request.json());
        return Response.json({ ok: true });
      });
      Constants.expoConfig!.extra = { relay: { url: "https://relay.example.test" } };
      setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk"), "user-a");
      return Effect.gen(function* () {
        yield* runBackgroundOperations();
        expect(registrations.at(-1)).toMatchObject({
          pushToken: "fcm-token",
          preferences: { notificationsEnabled: false, liveActivitiesEnabled: true },
        });
        expect(getAgentAwarenessRegistrationStatus()).toBe("registered");

        const listener = vi.mocked(Notifications.addPushTokenListener).mock.calls.at(-1)![0];
        listener({ type: "android", data: "rotated-fcm-token" });
        yield* runBackgroundOperations();
        expect(registrations.at(-1)).toMatchObject({
          pushToken: "rotated-fcm-token",
          preferences: { notificationsEnabled: false, liveActivitiesEnabled: true },
        });

        vi.mocked(Notifications.getNotificationChannelAsync).mockResolvedValue(null);
        yield* refreshAgentAwarenessRegistration();
        expect(registrations.at(-1)).toMatchObject({
          pushToken: "fcm-token",
          preferences: { notificationsEnabled: true },
        });
      }).pipe(
        Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
        Effect.provide(layerRelayTest),
      );
    },
  );

  describe("home-screen widget", () => {
    // These cover the widget path only, so keep the Live Activity from priming.
    beforeEach(() => {
      vi.mocked(loadPreferences).mockResolvedValue({ liveActivitiesEnabled: false } as Preferences);
    });

    const aggregate: RelayAgentActivityAggregateState = {
      title: "T3 Code",
      subtitle: "Agent work in progress",
      activeCount: 1,
      updatedAt: "2026-10-18T10:00:00.000Z",
      activities: [
        {
          environmentId: "env-1" as EnvironmentId,
          threadId: "thread-1" as ThreadId,
          projectTitle: "t3code",
          threadTitle: "Fix the widget",
          modelTitle: "GPT-5.5",
          phase: "running",
          status: "Working",
          updatedAt: "2026-10-18T10:00:00.000Z",
          deepLink: "/threads/env-1/thread-1",
        },
      ],
    };

    // The shared fetch-backed relay layer keeps the first test's fetch stub,
    // so these tests answer the snapshot read through a fake client instead.
    function fakeRelay(
      getAgentActivitySnapshot: () => Effect.Effect<
        { readonly aggregate: typeof aggregate },
        ManagedRelay.ManagedRelayRequestFailedError
      >,
    ) {
      Constants.expoConfig!.extra = { relay: { url: "https://relay.example.test/" } };
      const unexpected = () => Effect.die("Unexpected relay request");
      return Layer.succeed(
        ManagedRelay.ManagedRelayClient,
        ManagedRelay.ManagedRelayClient.of({
          relayUrl: "https://relay.example.test",
          listEnvironments: unexpected,
          listDevices: unexpected,
          getT3ChatLink: unexpected,
          createT3ChatLinkRequest: unexpected,
          unlinkT3Chat: unexpected,
          listHostRequests: unexpected,
          approveHostRequest: unexpected,
          rejectHostRequest: unexpected,
          createEnvironmentLinkChallenge: unexpected,
          linkEnvironment: unexpected,
          unlinkEnvironment: unexpected,
          getEnvironmentStatus: unexpected,
          connectEnvironment: unexpected,
          registerDevice: unexpected,
          unregisterDevice: unexpected,
          registerLiveActivity: unexpected,
          getAgentActivitySnapshot,
          resetTokenCache: Effect.void,
        }),
      ).pipe(Layer.merge(layerPersistenceTest));
    }

    it.effect("registers an existing Live Activity before waiting on the widget read", () => {
      const order: Array<string> = [];
      const activity = {
        getId: () => "activity-1",
        getPushToken: vi.fn(() => {
          order.push("push-token");
          return Promise.resolve(null);
        }),
        addPushTokenListener: vi.fn(),
      };
      widgetMocks.getInstances.mockReturnValue([activity] as never);
      const relay = fakeRelay(() =>
        Effect.sync(() => {
          order.push("widget-snapshot");
          return { aggregate };
        }),
      );
      setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token"), "user-a");

      return Effect.gen(function* () {
        yield* refreshActiveLiveActivityRemoteRegistration();

        expect(order).toEqual(["push-token", "widget-snapshot"]);
        expect(publishWidgetMock).toHaveBeenLastCalledWith({
          kind: "snapshot",
          aggregate,
        });
      }).pipe(Effect.provide(relay));
    });

    it.effect("drops a snapshot that arrives after a sign-out, even on re-sign-in", () =>
      Effect.gen(function* () {
        const requested = yield* Deferred.make<void>();
        const response = yield* Deferred.make<{ readonly aggregate: typeof aggregate }>();
        const relay = fakeRelay(() =>
          Deferred.succeed(requested, undefined).pipe(Effect.andThen(Deferred.await(response))),
        );
        setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-a"), "user-a");

        const refresh = yield* Effect.forkChild(
          refreshActiveLiveActivityRemoteRegistration().pipe(Effect.provide(relay)),
        );
        yield* Deferred.await(requested);
        setAgentAwarenessRelayTokenProvider(null);
        setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-a"), "user-a");
        publishWidgetMock.mockClear();
        yield* Deferred.succeed(response, { aggregate });
        yield* Fiber.join(refresh);

        expect(publishWidgetMock).not.toHaveBeenCalled();
      }),
    );
  });
});
