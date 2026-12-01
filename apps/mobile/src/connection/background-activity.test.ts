import { EnvironmentRegistry, EnvironmentSupervisor } from "@t3tools/client-runtime/connection";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import { type ClientActivityReportInput, EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

const appState = vi.hoisted(() => ({
  current: "active",
  listeners: new Set<(state: string) => void>(),
  set(state: string) {
    this.current = state;
    for (const listener of this.listeners) listener(state);
  },
}));
vi.mock("react-native", () => ({
  AppState: {
    get currentState() {
      return appState.current;
    },
    addEventListener: (_event: string, listener: (state: string) => void) => {
      appState.listeners.add(listener);
      return { remove: () => appState.listeners.delete(listener) };
    },
  },
}));
vi.mock("expo-secure-store", () => ({}));

import * as MobileStorage from "../persistence/mobile-storage";
import { layerReporter } from "./background-activity";
import {
  onRetainedMobileBackgroundScopesChange,
  observeMobileBackgroundActivitySubscription,
  retainedMobileBackgroundScopes,
} from "./background-activity-scopes";

describe("mobile activity reporter", () => {
  // The test clock never advances on its own, like Android's JS timers in the background.
  it.effect("tells hosts about backgrounding without waiting on a timer", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("reporter-environment");
      const reports = yield* Queue.unbounded<ClientActivityReportInput>();
      const session = {
        client: {
          [WS_METHODS.serverReportClientActivity]: (input: ClientActivityReportInput) =>
            Queue.offer(reports, input),
        },
      } as unknown as RpcSession;
      const supervisor = {
        target: { environmentId, label: "Host" },
        session: yield* SubscriptionRef.make(Option.some(session)),
      } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"];
      const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
        _environmentId,
        effect,
      ) => Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
      const registry = EnvironmentRegistry.EnvironmentRegistry.of({
        entries: yield* SubscriptionRef.make(new Map([[environmentId, {}]])),
        run,
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      const storage = MobileStorage.MobileStorage.of({
        loadOrCreateAgentAwarenessDeviceId: Effect.succeed("device-1"),
      } as unknown as MobileStorage.MobileStorage["Service"]);

      yield* Effect.gen(function* () {
        appState.set("background");
        expect(yield* Queue.take(reports)).toMatchObject({
          clientId: "mobile-device-1",
          appState: "background",
          visible: false,
          focused: false,
        });

        appState.set("active");
        yield* TestClock.adjust("250 millis");
        expect(yield* Queue.take(reports)).toMatchObject({ appState: "active", visible: true });
      }).pipe(
        Effect.provide(
          layerReporter.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry),
                Layer.succeed(MobileStorage.MobileStorage, storage),
              ),
            ),
          ),
        ),
      );
    }),
  );
});

describe("mobile background activity", () => {
  it.effect("retains VCS demand only while the mobile subscription is active", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("mobile-environment");
      const releasePassive = yield* observeMobileBackgroundActivitySubscription({
        environmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: "/workspace", includeRemote: false },
      });
      expect(retainedMobileBackgroundScopes(environmentId)).toEqual([]);
      const release = yield* observeMobileBackgroundActivitySubscription({
        environmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: "/workspace" },
      });

      expect(retainedMobileBackgroundScopes(environmentId)).toEqual([
        { type: "vcs-status", cwd: "/workspace" },
      ]);

      yield* releasePassive;
      expect(retainedMobileBackgroundScopes(environmentId)).toEqual([
        { type: "vcs-status", cwd: "/workspace" },
      ]);

      yield* release;
      expect(retainedMobileBackgroundScopes(environmentId)).toEqual([]);
    }),
  );

  it.effect("keeps delimiter-containing environment and scope values distinct", () =>
    Effect.gen(function* () {
      const firstEnvironmentId = EnvironmentId.make("a");
      const secondEnvironmentId = EnvironmentId.make("a:vcs-status:b");
      const releaseFirst = yield* observeMobileBackgroundActivitySubscription({
        environmentId: firstEnvironmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: "b:vcs-status:c" },
      });
      const releaseSecond = yield* observeMobileBackgroundActivitySubscription({
        environmentId: secondEnvironmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: "c" },
      });

      expect(retainedMobileBackgroundScopes(firstEnvironmentId)).toEqual([
        { type: "vcs-status", cwd: "b:vcs-status:c" },
      ]);
      expect(retainedMobileBackgroundScopes(secondEnvironmentId)).toEqual([
        { type: "vcs-status", cwd: "c" },
      ]);

      yield* Effect.all([releaseFirst, releaseSecond]);
    }),
  );

  it.effect("returns a release handle when a retained-scope listener throws", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("throwing-listener-environment");
      const removeListener = onRetainedMobileBackgroundScopesChange(() => {
        throw new Error("listener failed");
      });

      const release = yield* observeMobileBackgroundActivitySubscription({
        environmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: "/workspace" },
      });
      expect(retainedMobileBackgroundScopes(environmentId)).toEqual([
        { type: "vcs-status", cwd: "/workspace" },
      ]);

      yield* release;
      expect(retainedMobileBackgroundScopes(environmentId)).toEqual([]);
      removeListener();
    }),
  );
});
