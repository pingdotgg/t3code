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
import { setLiveActivityUpdatesEnabled } from "./liveActivityPreferences";
import {
  __resetAgentAwarenessRemoteRegistrationForTest,
  agentAwarenessNotificationsReady,
  getAgentAwarenessRegistrationStatus,
  refreshActiveLiveActivityRemoteRegistration,
  refreshAgentAwarenessRegistration,
  registerLiveActivityPushToken,
  releaseAgentAwarenessRelayTokenProvider,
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
  selected: null as EnvironmentId | null | undefined,
  catalog: Symbol("catalogValueAtom"),
  catalogReady: true,
  listener: null as ((id: EnvironmentId | null) => void) | null,
  atom: Symbol("liveActivityEnvironmentAtom"),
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

vi.mock("./liveActivityEnvironment", () => ({
  liveActivityEnvironmentAtom: environmentConfigsMock.atom,
}));

vi.mock("../../connection/catalog", () => ({
  environmentCatalog: { catalogValueAtom: environmentConfigsMock.catalog },
}));

// Avoid importing the native connection stack.
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: {
    get: (atom: unknown) =>
      atom === environmentConfigsMock.atom
        ? environmentConfigsMock.selected
        : atom === environmentConfigsMock.catalog
          ? { isReady: environmentConfigsMock.catalogReady, entries: new Map() }
          : environmentConfigsMock.configs,
    subscribe: (_atom: unknown, listener: (id: EnvironmentId | null) => void) => {
      environmentConfigsMock.listener = listener;
      return () => {
        environmentConfigsMock.listener = null;
      };
    },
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
    environmentConfigsMock.selected = null;
    environmentConfigsMock.catalogReady = true;
  });

  it.effect("serializes token rotations with card replacement and drops late events", () => {
    const rotating = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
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
        const { activityPushToken } = JSON.parse(body) as { readonly activityPushToken: string };
        if (activityPushToken === "rotated-activity-token") {
          rotating.resolve();
          await release.promise;
        }
        registeredTokens.push(activityPushToken);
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
      const rotation = yield* Effect.forkChild(runBackgroundOperations());
      yield* Effect.promise(() => rotating.promise);

      // Change the filter while the previous card's token write is still in flight.
      environmentConfigsMock.selected = "env-2" as EnvironmentId;
      environmentConfigsMock.listener?.(environmentConfigsMock.selected);
      yield* runBackgroundOperations();
      const replacement = {
        getId: () => "activity-2",
        getPushToken: vi.fn(() => Promise.resolve("new-card-token")),
        addPushTokenListener: vi.fn(),
      };
      const registration = yield* registerLiveActivityPushToken({
        activity: replacement as never,
      }).pipe(Effect.forkChild({ startImmediately: true }));
      expect(replacement.getPushToken).not.toHaveBeenCalled();
      release.resolve();
      yield* Fiber.join(rotation);
      yield* Fiber.join(registration);
      tokenListener?.({ pushToken: "ended-card-token" });
      yield* runBackgroundOperations();
      expect(registeredTokens).toEqual([
        "activity-token",
        "rotated-activity-token",
        "new-card-token",
      ]);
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

  it("preserves the card through detach, applies filter changes on reattach and ends it on sign-out", () => {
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

    releaseAgentAwarenessRelayTokenProvider();
    setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-user-a"));
    expect(end).not.toHaveBeenCalled();
    releaseAgentAwarenessRelayTokenProvider();
    environmentConfigsMock.selected = "env-2" as EnvironmentId;
    environmentConfigsMock.listener?.(environmentConfigsMock.selected);
    expect(end).not.toHaveBeenCalled();
    setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-user-a"));
    expect(end).toHaveBeenCalledWith("immediate");
    end.mockClear();

    setAgentAwarenessRelayTokenProvider(null);

    expect(end).toHaveBeenCalledWith("immediate");
    expect(widgetMocks.dismissEnded).toHaveBeenCalled();
    expect(appStateMock.listeners).toHaveLength(0);
  });

  it.effect("registers the APNs device when cloud auth becomes available", () => {
    const fetchMock = stubRelayFetch();
    environmentConfigsMock.selected = undefined;
    vi.mocked(loadPreferences).mockResolvedValue({
      threadListFilters: { environmentId: "removed" as EnvironmentId, projectKey: null },
    });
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
      expect(registrationRecordStore.current?.signature).not.toContain("removed");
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

  it.effect("rechecks a provisional registration when the catalog loads before preferences", () => {
    stubRelayFetch();
    Constants.expoConfig!.extra = { relay: { url: "https://relay.example.test/" } };
    environmentConfigsMock.selected = undefined;
    environmentConfigsMock.catalogReady = false;
    vi.mocked(loadPreferences).mockResolvedValue({
      threadListFilters: { environmentId: "removed" as EnvironmentId, projectKey: null },
    });
    setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-user-a"));
    return Effect.gen(function* () {
      yield* runBackgroundOperations();
      expect(registrationRecordStore.current?.signature).toContain("removed");
      environmentConfigsMock.catalogReady = true;
      environmentConfigsMock.selected = null;
      environmentConfigsMock.listener?.(null);
      yield* runBackgroundOperations();
      expect(registrationRecordStore.current?.signature).not.toContain("removed");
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
    vi.mocked(Notifications.getDevicePushTokenAsync).mockResolvedValue({
      type: "android",
      data: "fcm-token",
    });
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

  it.effect("refreshes permission on return from Settings during registration", () => {
    const registrations = stubAndroidDeviceRelay();
    vi.mocked(Notifications.getPermissionsAsync).mockImplementationOnce(async () => {
      // The first read saw notifications off. The user enables them while it is in flight.
      for (const listener of appStateMock.listeners) {
        listener("active");
        listener("active");
      }
      return { granted: false } as Awaited<ReturnType<typeof Notifications.getPermissionsAsync>>;
    });
    setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk"), "user-a");

    return Effect.gen(function* () {
      yield* runBackgroundOperations();
      expect(Notifications.getPermissionsAsync).toHaveBeenCalledTimes(2);
      expect(registrations.map((body) => body.preferences.notificationsEnabled)).toEqual([
        false,
        true,
      ]);
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
      Effect.provide(layerRelayTest),
    );
  });

  it.effect("a slow sign-in lookup cannot undo a newer notification refresh", () => {
    const registrations = stubAndroidDeviceRelay();
    type Permission = Awaited<ReturnType<typeof Notifications.getPermissionsAsync>>;
    const started = Promise.withResolvers<void>();
    const permission = Promise.withResolvers<Permission>();
    vi.mocked(Notifications.getPermissionsAsync).mockImplementationOnce(() => {
      started.resolve();
      return permission.promise;
    });
    setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk"), "user-a");

    return Effect.gen(function* () {
      const signIn = yield* Effect.forkChild(runBackgroundOperations());
      yield* Effect.promise(() => started.promise);
      yield* refreshAgentAwarenessRegistration();
      permission.resolve({ granted: false } as Permission);
      yield* Fiber.join(signIn);
      expect(registrations.map((body) => body.preferences.notificationsEnabled)).toEqual([true]);
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
      Effect.provide(layerRelayTest),
    );
  });

  it.effect("a foreground refresh keeps the Live Activity choice until it is saved", () => {
    const registrations = stubAndroidDeviceRelay();
    const saving = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk"), "user-a");

    return Effect.gen(function* () {
      yield* runBackgroundOperations();
      const update = yield* Effect.forkChild(
        setLiveActivityUpdatesEnabled({
          enabled: true,
          previousEnabled: false,
          clerkToken: null,
          connections: [],
          canConfigureEnvironment: () => false,
          canUpdateEnvironment: () => false,
          updateEnvironment: () => Effect.succeed("unlinked" as const),
          linkEnvironment: () => Effect.void,
          saveLocalPreference: () =>
            Effect.promise(() => {
              saving.resolve();
              return finish.promise;
            }),
        }),
      );
      yield* Effect.promise(() => saving.promise);
      for (const listener of appStateMock.listeners) listener("active");
      yield* runBackgroundOperations();
      finish.resolve();
      yield* Fiber.join(update);
      expect(registrations).toMatchObject([
        { preferences: { liveActivitiesEnabled: false } },
        { preferences: { liveActivitiesEnabled: true } },
      ]);
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch),
      Effect.provide(layerRelayTest),
    );
  });

  it.effect("keeps notifications enabled when a refresh cannot read the push token", () => {
    const registrations = stubAndroidDeviceRelay();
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
      getAgentActivitySnapshot: (input: {
        readonly liveActivityEnvironmentId?: EnvironmentId;
      }) => Effect.Effect<
        { readonly aggregate: typeof aggregate | null },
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
          registerDevice: () => Effect.succeed({ ok: true as const }),
          unregisterDevice: unexpected,
          registerLiveActivity: unexpected,
          getAgentActivitySnapshot,
          resetTokenCache: Effect.void,
        }),
      ).pipe(Layer.merge(layerPersistenceTest));
    }

    it.effect(
      "retries a failed filter change before re-arming the card and restores all environments on clear",
      () => {
        let failRead = true;
        const relay = fakeRelay(({ liveActivityEnvironmentId }) => {
          if (!liveActivityEnvironmentId) return Effect.succeed({ aggregate: null });
          if (failRead) {
            failRead = false;
            return Effect.fail(
              new ManagedRelay.ManagedRelayRequestFailedError({
                action: "read relay agent activity snapshot",
                cause: new Error("offline"),
              }),
            );
          }
          return Effect.succeed({ aggregate, liveActivityAggregate: null });
        });
        vi.mocked(loadPreferences).mockResolvedValue({ liveActivitiesEnabled: true });
        setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-user-a"));
        return Effect.gen(function* () {
          yield* runBackgroundOperations();
          const original = registrationRecordStore.current?.signature;
          const end = vi.fn(() => Promise.resolve());
          widgetMocks.getInstances.mockReturnValueOnce([{ end }] as never);
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          vi.mocked(loadOrCreateAgentAwarenessDeviceId).mockRejectedValueOnce(
            new Error("transient failure"),
          );
          environmentConfigsMock.selected = "env-2" as EnvironmentId;
          environmentConfigsMock.listener?.(environmentConfigsMock.selected);
          yield* runBackgroundOperations();
          expect(end).toHaveBeenCalledWith("immediate");
          expect(registrationRecordStore.current?.signature).toBe(original);

          // A remount cancels the retry timer while the relay still has the old filter.
          releaseAgentAwarenessRelayTokenProvider();
          vi.mocked(loadOrCreateAgentAwarenessDeviceId).mockRejectedValueOnce(
            new Error("still offline"),
          );
          setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token-user-a"));
          publishWidgetMock.mockClear();
          yield* runBackgroundOperations();
          expect(registrationRecordStore.current?.signature).toBe(original);
          expect(publishWidgetMock).not.toHaveBeenCalled();
          vi.advanceTimersByTime(15_000);
          yield* runBackgroundOperations();
          expect(registrationRecordStore.current?.signature).toContain("env-2");
          expect(publishWidgetMock).toHaveBeenLastCalledWith({ kind: "unavailable" });
          vi.advanceTimersByTime(15_000);
          yield* runBackgroundOperations();
          expect(publishWidgetMock).toHaveBeenLastCalledWith({ kind: "snapshot", aggregate });
          expect(widgetMocks.start).not.toHaveBeenCalled();
          publishWidgetMock.mockClear();
          vi.advanceTimersByTime(15_000);
          yield* runBackgroundOperations();
          expect(publishWidgetMock).not.toHaveBeenCalled();
          environmentConfigsMock.selected = null;
          environmentConfigsMock.listener?.(null);
          yield* runBackgroundOperations();
          expect(registrationRecordStore.current?.signature).toBe(original);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              vi.useRealTimers();
            }),
          ),
          Effect.provide(relay),
        );
      },
    );

    it.effect(
      "keeps the widget global and primes the new filter even when the old token arrives late",
      () => {
        const tokenRead = Promise.withResolvers<void>();
        const releaseToken = Promise.withResolvers<null>();
        const requested = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const selected = "env-2" as EnvironmentId;
        const filtered = {
          ...aggregate,
          activities: aggregate.activities.map((row) => ({ ...row, environmentId: selected })),
        };
        const relay = fakeRelay(({ liveActivityEnvironmentId }) =>
          liveActivityEnvironmentId === selected
            ? Effect.promise(async () => {
                requested.resolve();
                await resume.promise;
                return { aggregate, liveActivityAggregate: filtered };
              })
            : Effect.succeed({ aggregate }),
        );
        setAgentAwarenessRelayTokenProvider(() => Promise.resolve("clerk-token"), "user-a");
        return Effect.gen(function* () {
          yield* runBackgroundOperations();
          vi.mocked(loadPreferences).mockResolvedValue({ liveActivitiesEnabled: true });
          widgetMocks.getInstances.mockReturnValueOnce([
            {
              getId: () => "old",
              addPushTokenListener: vi.fn(),
              getPushToken: () => {
                tokenRead.resolve();
                return releaseToken.promise;
              },
            },
          ] as never);
          const old = yield* Effect.forkChild(refreshActiveLiveActivityRemoteRegistration());
          yield* Effect.promise(() => tokenRead.promise);
          environmentConfigsMock.selected = selected;
          environmentConfigsMock.listener?.(selected);
          widgetMocks.start.mockReturnValueOnce(null as never);
          const replacement = yield* Effect.forkChild(runBackgroundOperations());
          yield* Effect.promise(() => requested.promise);
          releaseToken.resolve(null);
          yield* Fiber.join(old);
          resume.resolve();
          yield* Fiber.join(replacement);
          expect(publishWidgetMock).toHaveBeenLastCalledWith({ kind: "snapshot", aggregate });
          expect(widgetMocks.start).toHaveBeenCalledWith(
            expect.objectContaining(filtered),
            expect.anything(),
          );
        }).pipe(Effect.provide(relay));
      },
    );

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
