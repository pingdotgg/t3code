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
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  AppState: { addEventListener: () => ({ remove: () => {} }) },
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
import { readAgentAwarenessPushToken } from "./pushToken";

describe("readAgentAwarenessPushToken", () => {
  it.effect("asks Expo for a token issued to the build's EAS project", () =>
    Effect.gen(function* () {
      native.projectId = "eas-project";
      native.tokenRequests.length = 0;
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

describe("push registration", () => {
  it.effect("registers the token once with each connected environment that supports push", () =>
    Effect.gen(function* () {
      native.projectId = "eas-project";
      sent.length = 0;
      const capable = EnvironmentId.make("capable");
      const older = EnvironmentId.make("older");
      const offline = EnvironmentId.make("offline");
      const entries = yield* SubscriptionRef.make(
        new Map([capable, older, offline].map((id) => [id, {}])),
      );
      const supervisorFor = (environmentId: EnvironmentId) =>
        Effect.gen(function* () {
          const prepared = yield* SubscriptionRef.make(
            Option.some({
              descriptor: { capabilities: { mobilePush: environmentId === capable } },
            }),
          );
          return { prepared } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"];
        });
      const registry = EnvironmentRegistry.EnvironmentRegistry.of({
        entries,
        state: (environmentId: EnvironmentId) =>
          Effect.succeed({ phase: environmentId === offline ? "connecting" : "connected" }),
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
      // A later periodic sync finds nothing new to tell.
      yield* TestClock.adjust("61 seconds");

      expect(sent).toEqual([
        {
          method: "mobilePush.register",
          input: { deviceId: "phone", pushToken: "ExponentPushToken[device]" },
        },
      ]);
    }),
  );
});
