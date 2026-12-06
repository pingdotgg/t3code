import { EnvironmentRegistry, EnvironmentSupervisor } from "@l3tools/client-runtime/connection";
import { EnvironmentId } from "@l3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

const native = vi.hoisted(() => ({
  projectId: undefined as string | undefined,
  tokenRequests: [] as Array<unknown>,
  onAppState: (_next: string) => {},
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  AppState: {
    addEventListener: (_event: string, listener: (next: string) => void) => {
      native.onAppState = listener;
      return { remove: () => {} };
    },
  },
}));

vi.mock("expo-constants", () => ({
  default: {
    get expoConfig() {
      return { extra: { eas: { projectId: native.projectId } } };
    },
  },
}));

vi.mock("expo-notifications", () => ({
  getPermissionsAsync: async () => ({ granted: true }),
  getExpoPushTokenAsync: async (options: unknown) => {
    native.tokenRequests.push(options);
    return { data: "ExponentPushToken[device]" };
  },
  addPushTokenListener: () => ({ remove: () => {} }),
}));

vi.mock("./androidNotifications", () => ({ supportsAndroidAgentNotifications: () => true }));

const sent = vi.hoisted((): Array<{ method: string; input: unknown }> => []);

vi.mock("@l3tools/client-runtime/rpc", async (importOriginal) => {
  const { void: done } = await import("effect/Effect");
  return {
    ...(await importOriginal<typeof import("@l3tools/client-runtime/rpc")>()),
    request: (method: string, input: unknown) => {
      sent.push({ method, input });
      return done;
    },
  };
});

vi.mock("expo-secure-store", () => ({
  deleteItemAsync: vi.fn(),
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
}));

import * as MobileStorage from "../../persistence/mobile-storage";
import { layer } from "./pushRegistration";
import { forgetAgentAwarenessPushToken, readAgentAwarenessPushToken } from "./pushToken";

describe("readAgentAwarenessPushToken", () => {
  it.effect("asks Expo for a token issued to the build's EAS project", () =>
    Effect.gen(function* () {
      native.projectId = "eas-project";
      native.tokenRequests.length = 0;
      forgetAgentAwarenessPushToken();
      expect(yield* readAgentAwarenessPushToken()).toEqual({
        status: "available",
        pushToken: "ExponentPushToken[device]",
      });
      expect(native.tokenRequests).toEqual([{ projectId: "eas-project" }]);
    }),
  );

  it.effect("reports a build without an EAS project instead of failing", () =>
    Effect.gen(function* () {
      native.projectId = undefined;
      native.tokenRequests.length = 0;
      expect(yield* readAgentAwarenessPushToken()).toEqual({ status: "no-eas-project" });
      expect(native.tokenRequests).toEqual([]);
    }),
  );
});

const buildRegistration = Effect.fn("test.buildRegistration")(function* (
  environments: ReadonlyArray<readonly [EnvironmentId, { readonly enabled: boolean }]>,
  options: {
    readonly capable: (id: EnvironmentId) => boolean;
    readonly online: (id: EnvironmentId) => boolean;
  },
) {
  native.projectId = "eas-project";
  native.tokenRequests.length = 0;
  forgetAgentAwarenessPushToken();
  sent.length = 0;
  const entries = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, object>>(
    new Map(environments),
  );
  const supervisorFor = (environmentId: EnvironmentId) =>
    Effect.gen(function* () {
      const prepared = yield* SubscriptionRef.make(
        Option.some({
          descriptor: { capabilities: { mobilePush: options.capable(environmentId) } },
        }),
      );
      return { prepared } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"];
    });
  const registry = EnvironmentRegistry.EnvironmentRegistry.of({
    entries,
    state: (environmentId: EnvironmentId) =>
      Effect.succeed({ phase: options.online(environmentId) ? "connected" : "connecting" }),
    run: (environmentId: EnvironmentId, effect: Effect.Effect<void>) =>
      Effect.flatMap(supervisorFor(environmentId), (supervisor) =>
        Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      ),
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const storage = MobileStorage.MobileStorage.of({
    loadOrCreateAgentAwarenessDeviceId: Effect.succeed("phone"),
  } as unknown as MobileStorage.MobileStorage["Service"]);

  yield* Layer.build(
    layer.pipe(
      Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
      Layer.provide(Layer.succeed(MobileStorage.MobileStorage, storage)),
    ),
  );
  yield* TestClock.adjust("1 second");
  return entries;
});

const registered = {
  method: "mobilePush.register",
  input: { deviceId: "phone", pushToken: "ExponentPushToken[device]" },
};

describe("push registration", () => {
  it.effect("registers the token once with each connected environment that supports push", () =>
    Effect.gen(function* () {
      const capable = EnvironmentId.make("capable");
      const older = EnvironmentId.make("older");
      const offline = EnvironmentId.make("offline");
      const switchedOff = EnvironmentId.make("switched-off");
      yield* buildRegistration(
        [
          [capable, { enabled: true }],
          [older, { enabled: true }],
          [offline, { enabled: true }],
          [switchedOff, { enabled: false }],
        ],
        { capable: (id) => id !== older, online: (id) => id !== offline },
      );
      // A later periodic sync finds nothing new to tell.
      yield* TestClock.adjust("61 seconds");

      expect(sent).toEqual([registered]);
      expect(native.tokenRequests).toHaveLength(1);
    }),
  );

  it.effect("registers with a server that gains push support after an upgrade", () =>
    Effect.gen(function* () {
      const environment = EnvironmentId.make("upgraded");
      let capable = false;
      yield* buildRegistration([[environment, { enabled: true }]], {
        capable: () => capable,
        online: () => true,
      });
      expect(sent).toEqual([]);

      // The upgraded server reconnects and now advertises push; the token itself is unchanged.
      capable = true;
      yield* TestClock.adjust("61 seconds");
      expect(sent).toEqual([registered]);
      yield* TestClock.adjust("61 seconds");
      expect(sent).toEqual([registered]);
    }),
  );

  it.effect("asks Expo again on return to the app and tells environments only of a change", () =>
    Effect.gen(function* () {
      const environment = EnvironmentId.make("capable");
      const entries = yield* buildRegistration([[environment, { enabled: true }]], {
        capable: () => true,
        online: () => true,
      });
      expect(sent).toEqual([registered]);

      native.onAppState("active");
      yield* TestClock.adjust("1 second");
      expect(native.tokenRequests).toHaveLength(2);
      expect(sent).toEqual([registered]);

      // A new credential means a new session, which must learn the device.
      yield* SubscriptionRef.set(entries, new Map([[environment, { enabled: true }]]));
      yield* TestClock.adjust("1 second");
      expect(sent).toEqual([registered, registered]);
      expect(native.tokenRequests).toHaveLength(2);
    }),
  );
});
