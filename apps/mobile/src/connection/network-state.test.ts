import { describe, expect, it } from "@effect/vitest";
import { Connectivity } from "@t3tools/client-runtime/connection";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type * as Network from "expo-network";
import type { AppStateStatus } from "react-native";

import { createMobileNetworkState, type MobileNetworkAdapter } from "./network-state";

// oxlint-disable-next-line typescript/no-unsafe-enum-assignment -- expo-network is a type-only import here so the test never loads the native module; the string is the enum member's runtime value
const WIFI = "WIFI" as Network.NetworkStateType;
// oxlint-disable-next-line typescript/no-unsafe-enum-assignment -- expo-network is a type-only import here so the test never loads the native module; the string is the enum member's runtime value
const CELLULAR = "CELLULAR" as Network.NetworkStateType;
// oxlint-disable-next-line typescript/no-unsafe-enum-assignment -- expo-network is a type-only import here so the test never loads the native module; the string is the enum member's runtime value
const NONE = "NONE" as Network.NetworkStateType;

interface DeferredRead {
  readonly promise: Promise<Network.NetworkState>;
  readonly resolve: (state: Network.NetworkState) => void;
  readonly reject: (error: unknown) => void;
}

function makeDeferredRead(): DeferredRead {
  let resolve!: (state: Network.NetworkState) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<Network.NetworkState>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFakeNetworkAdapter() {
  const reads: Array<DeferredRead> = [];
  let readCalls = 0;
  let nextSyncError: Error | null = null;

  const networkListeners = new Set<(state: Network.NetworkState) => void>();
  let networkSubscriptionsAdded = 0;
  let networkSubscriptionsRemoved = 0;

  const appStateListeners = new Set<(state: AppStateStatus) => void>();
  let appStateSubscriptionsAdded = 0;
  let appStateSubscriptionsRemoved = 0;

  const adapter: MobileNetworkAdapter = {
    getNetworkState: () => {
      readCalls += 1;
      if (nextSyncError !== null) {
        const error = nextSyncError;
        nextSyncError = null;
        throw error;
      }
      const deferred = makeDeferredRead();
      reads.push(deferred);
      return deferred.promise;
    },
    addNetworkStateListener: (listener) => {
      networkSubscriptionsAdded += 1;
      networkListeners.add(listener);
      let removed = false;
      return {
        remove: () => {
          if (removed) return;
          removed = true;
          networkSubscriptionsRemoved += 1;
          networkListeners.delete(listener);
        },
      };
    },
    addAppStateListener: (listener) => {
      appStateSubscriptionsAdded += 1;
      appStateListeners.add(listener);
      let removed = false;
      return {
        remove: () => {
          if (removed) return;
          removed = true;
          appStateSubscriptionsRemoved += 1;
          appStateListeners.delete(listener);
        },
      };
    },
  };

  return {
    adapter,
    reads,
    get readCalls() {
      return readCalls;
    },
    get activeNetworkListeners() {
      return networkListeners.size;
    },
    get networkSubscriptionsAdded() {
      return networkSubscriptionsAdded;
    },
    get networkSubscriptionsRemoved() {
      return networkSubscriptionsRemoved;
    },
    get activeAppStateListeners() {
      return appStateListeners.size;
    },
    get appStateSubscriptionsAdded() {
      return appStateSubscriptionsAdded;
    },
    get appStateSubscriptionsRemoved() {
      return appStateSubscriptionsRemoved;
    },
    throwSynchronouslyOnNextRead(error: Error) {
      nextSyncError = error;
    },
    emitNetworkState(state: Network.NetworkState) {
      for (const listener of Array.from(networkListeners)) {
        listener(state);
      }
    },
    emitAppState(state: AppStateStatus) {
      for (const listener of Array.from(appStateListeners)) {
        listener(state);
      }
    },
  };
}

function collectStream<A>(stream: Stream.Stream<A>) {
  return Effect.gen(function* () {
    const scope = yield* Scope.make();
    const queue = yield* Queue.unbounded<A>();
    yield* stream.pipe(
      Stream.runForEach((value) => Queue.offer(queue, value)),
      Effect.forkIn(scope, { startImmediately: true }),
    );
    return {
      queue,
      close: Scope.close(scope, Exit.void),
    };
  });
}

describe("createMobileNetworkState", () => {
  it.effect("coalesces simultaneous status reads and fetches fresh state after settle", () =>
    Effect.gen(function* () {
      const fake = makeFakeNetworkAdapter();
      const mobileNetwork = createMobileNetworkState(fake.adapter);

      const connectivity = yield* Connectivity.Connectivity.pipe(
        Effect.provide(mobileNetwork.layerConnectivity),
      );

      const singleFiber = yield* connectivity.status.pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      expect(fake.readCalls).toBe(1);
      fake.reads[0]!.resolve({ isConnected: true, type: WIFI });
      expect(yield* Fiber.join(singleFiber)).toBe("online");

      const batchFibers = yield* Effect.forEach(Array.from({ length: 12 }), () =>
        connectivity.status.pipe(Effect.forkChild({ startImmediately: true })),
      );
      expect(fake.readCalls).toBe(2);
      fake.reads[1]!.resolve({ isConnected: false, type: NONE });
      expect(yield* Effect.forEach(batchFibers, Fiber.join)).toEqual(
        Array.from({ length: 12 }, () => "offline" as const),
      );

      const afterSettleFiber = yield* connectivity.status.pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      expect(fake.readCalls).toBe(3);
      fake.reads[2]!.resolve({ isConnected: true, type: CELLULAR });
      expect(yield* Fiber.join(afterSettleFiber)).toBe("online");
      expect(fake.activeAppStateListeners).toBe(0);
    }),
  );

  it.effect("recovers cleanly after async rejection and synchronous throw", () =>
    Effect.gen(function* () {
      const fake = makeFakeNetworkAdapter();
      const mobileNetwork = createMobileNetworkState(fake.adapter);

      const connectivity = yield* Connectivity.Connectivity.pipe(
        Effect.provide(mobileNetwork.layerConnectivity),
      );

      const failedFibers = yield* Effect.forEach(Array.from({ length: 6 }), () =>
        connectivity.status.pipe(Effect.forkChild({ startImmediately: true })),
      );
      expect(fake.readCalls).toBe(1);
      fake.reads[0]!.reject(new Error("native path monitor timeout"));
      expect(yield* Effect.forEach(failedFibers, Fiber.join)).toEqual(
        Array.from({ length: 6 }, () => "unknown" as const),
      );

      const recoveredFiber = yield* connectivity.status.pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      expect(fake.readCalls).toBe(2);
      fake.reads[1]!.resolve({ isConnected: true, type: WIFI });
      expect(yield* Fiber.join(recoveredFiber)).toBe("online");

      fake.throwSynchronouslyOnNextRead(new Error("module unavailable"));
      expect(yield* connectivity.status).toBe("unknown");
      expect(fake.readCalls).toBe(3);

      const afterSyncThrowFiber = yield* connectivity.status.pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      expect(fake.readCalls).toBe(4);
      fake.reads[2]!.resolve({ isConnected: false, type: NONE });
      expect(yield* Fiber.join(afterSyncThrowFiber)).toBe("offline");
      expect(fake.activeAppStateListeners).toBe(0);
    }),
  );

  it.effect(
    "shares one native read across 14 foreground subscribers and 12 status reads on warm resume",
    () =>
      Effect.gen(function* () {
        const fake = makeFakeNetworkAdapter();
        const mobileNetwork = createMobileNetworkState(fake.adapter);

        const connectivity = yield* Connectivity.Connectivity.pipe(
          Effect.provide(mobileNetwork.layerConnectivity),
        );

        const subscribers = yield* Effect.forEach(Array.from({ length: 14 }), () =>
          collectStream(connectivity.changes),
        );

        expect(fake.networkSubscriptionsAdded).toBe(1);
        expect(fake.appStateSubscriptionsAdded).toBe(1);
        expect(fake.readCalls).toBe(0);

        fake.emitAppState("active");
        const statusFibers = yield* Effect.forEach(Array.from({ length: 12 }), () =>
          connectivity.status.pipe(Effect.forkChild({ startImmediately: true })),
        );

        expect(fake.readCalls).toBe(1);

        fake.reads[0]!.resolve({ isConnected: true, type: WIFI });
        expect(yield* Effect.forEach(statusFibers, Fiber.join)).toEqual(
          Array.from({ length: 12 }, () => "online" as const),
        );
        expect(
          yield* Effect.forEach(subscribers, (subscriber) => Queue.take(subscriber.queue)),
        ).toEqual(Array.from({ length: 14 }, () => "online" as const));

        // Also coalesce when status reads start before the foreground listener runs.
        fake.emitAppState("background");
        const reverseStatusFibers = yield* Effect.forEach(Array.from({ length: 12 }), () =>
          connectivity.status.pipe(Effect.forkChild({ startImmediately: true })),
        );
        fake.emitAppState("active");
        expect(fake.readCalls).toBe(2);

        fake.reads[1]!.resolve({ isConnected: false, type: NONE });
        expect(yield* Effect.forEach(reverseStatusFibers, Fiber.join)).toEqual(
          Array.from({ length: 12 }, () => "offline" as const),
        );
        expect(
          yield* Effect.forEach(subscribers, (subscriber) => Queue.take(subscriber.queue)),
        ).toEqual(Array.from({ length: 14 }, () => "offline" as const));

        yield* Effect.forEach(subscribers, (subscriber) => subscriber.close, { discard: true });
        expect(fake.activeNetworkListeners).toBe(0);
        expect(fake.activeAppStateListeners).toBe(0);
      }),
  );

  it.effect(
    "lets a newer live network event win over older pending foreground and status reads",
    () =>
      Effect.gen(function* () {
        const fake = makeFakeNetworkAdapter();
        const mobileNetwork = createMobileNetworkState(fake.adapter);

        const connectivity = yield* Connectivity.Connectivity.pipe(
          Effect.provide(mobileNetwork.layerConnectivity),
        );

        const subscriber = yield* collectStream(connectivity.changes);

        fake.emitAppState("active");
        const olderStatusFiber = yield* connectivity.status.pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        expect(fake.readCalls).toBe(1);

        fake.emitNetworkState({ isConnected: false, type: NONE });
        expect(yield* Queue.take(subscriber.queue)).toBe("offline");

        const freshStatusFiber = yield* connectivity.status.pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        expect(fake.readCalls).toBe(2);

        fake.reads[0]!.resolve({ isConnected: true, type: WIFI });
        expect(yield* Fiber.join(olderStatusFiber)).toBe("offline");

        fake.reads[1]!.resolve({ isConnected: false, type: NONE });
        expect(yield* Fiber.join(freshStatusFiber)).toBe("offline");

        fake.emitNetworkState({ isConnected: true, type: CELLULAR });
        expect(yield* Queue.take(subscriber.queue)).toBe("online");

        yield* subscriber.close;
      }),
  );

  it.effect("drops stale pre-background foreground reads when a newer foreground read runs", () =>
    Effect.gen(function* () {
      const fake = makeFakeNetworkAdapter();
      const mobileNetwork = createMobileNetworkState(fake.adapter);

      const connectivity = yield* Connectivity.Connectivity.pipe(
        Effect.provide(mobileNetwork.layerConnectivity),
      );

      const subscriber = yield* collectStream(connectivity.changes);
      const path = yield* collectStream(mobileNetwork.networkPathChanges);

      fake.emitAppState("active");
      expect(fake.readCalls).toBe(1);

      fake.emitAppState("background");
      fake.emitAppState("active");
      expect(fake.readCalls).toBe(2);

      fake.reads[1]!.resolve({ isConnected: false, type: NONE });
      expect(yield* Queue.take(subscriber.queue)).toBe("offline");

      fake.reads[0]!.resolve({ isConnected: true, type: WIFI });
      yield* Effect.promise(() => fake.reads[0]!.promise.then(() => undefined));

      fake.emitNetworkState({ isConnected: true, type: CELLULAR });
      expect(yield* Queue.take(subscriber.queue)).toBe("online");

      // A tunnel can switch while suspended without a corresponding native event.
      fake.emitAppState("background");
      fake.emitAppState("active");
      expect(fake.readCalls).toBe(3);
      const vpn = { isConnected: true, type: CELLULAR, pathId: "42" };
      fake.reads[2]!.resolve(vpn);
      expect(yield* Queue.take(subscriber.queue)).toBe("online");
      expect(yield* Queue.take(path.queue)).toBe("network-changed");
      fake.emitNetworkState(vpn);
      fake.emitNetworkState({ isConnected: true, type: CELLULAR });
      expect(yield* Queue.take(path.queue)).toBe("network-changed");
      expect(yield* Queue.size(path.queue)).toBe(0);

      yield* path.close;
      yield* subscriber.close;
    }),
  );

  it.effect("coalesces networkPathChanges seeding and preserves path change detection", () =>
    Effect.gen(function* () {
      const fake = makeFakeNetworkAdapter();
      const mobileNetwork = createMobileNetworkState(fake.adapter);

      const subscribers = yield* Effect.forEach(Array.from({ length: 13 }), () =>
        collectStream(mobileNetwork.networkPathChanges),
      );

      expect(fake.networkSubscriptionsAdded).toBe(1);
      expect(fake.appStateSubscriptionsAdded).toBe(1);
      expect(fake.activeAppStateListeners).toBe(1);
      expect(fake.readCalls).toBe(1);

      fake.emitAppState("active");
      expect(fake.readCalls).toBe(1);

      fake.reads[0]!.resolve({ isConnected: true, type: WIFI });
      yield* Effect.promise(() => fake.reads[0]!.promise.then(() => undefined));
      expect(fake.activeAppStateListeners).toBe(0);
      expect(fake.appStateSubscriptionsRemoved).toBe(1);

      fake.emitAppState("active");
      expect(fake.readCalls).toBe(1);

      // The same Wi-Fi can acquire a VPN, switch tunnels, and lose it without going offline.
      const vpn = { isConnected: true, type: WIFI, pathId: "43" };
      const otherVpn = { ...vpn, pathId: "44" };
      fake.emitNetworkState(vpn);
      fake.emitNetworkState(vpn);
      fake.emitNetworkState(otherVpn);
      fake.emitNetworkState({ isConnected: true, type: WIFI });
      fake.emitNetworkState({ isConnected: false, type: NONE });
      fake.emitNetworkState({ isConnected: true, type: CELLULAR });

      for (const subscriber of subscribers) {
        expect(yield* Queue.takeN(subscriber.queue, 4)).toEqual(
          Array.from({ length: 4 }, () => "network-changed"),
        );
        expect(yield* Queue.size(subscriber.queue)).toBe(0);
      }

      yield* Effect.forEach(subscribers, (subscriber) => subscriber.close, { discard: true });
      expect(fake.activeNetworkListeners).toBe(0);
      expect(fake.networkSubscriptionsRemoved).toBe(1);
    }),
  );

  it.effect(
    "invalidates pre-background reads for path-only and subscriberless callers without foreground reads",
    () =>
      Effect.gen(function* () {
        const fake = makeFakeNetworkAdapter();
        const mobileNetwork = createMobileNetworkState(fake.adapter);

        const connectivity = yield* Connectivity.Connectivity.pipe(
          Effect.provide(mobileNetwork.layerConnectivity),
        );

        const pathSub = yield* collectStream(mobileNetwork.networkPathChanges);
        expect(fake.readCalls).toBe(1);
        expect(fake.activeAppStateListeners).toBe(1);

        fake.emitAppState("background");
        expect(fake.activeAppStateListeners).toBe(0);

        fake.emitAppState("active");
        expect(fake.readCalls).toBe(1);

        const foregroundStatusFiber = yield* connectivity.status.pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        expect(fake.readCalls).toBe(2);
        expect(fake.activeAppStateListeners).toBe(1);

        fake.reads[1]!.resolve({ isConnected: false, type: NONE });
        expect(yield* Fiber.join(foregroundStatusFiber)).toBe("offline");
        expect(fake.activeAppStateListeners).toBe(0);

        fake.reads[0]!.resolve({ isConnected: true, type: WIFI });
        yield* Effect.promise(() => fake.reads[0]!.promise.then(() => undefined));

        fake.emitNetworkState({ isConnected: true, type: CELLULAR });
        expect(yield* Queue.size(pathSub.queue)).toBe(0);

        fake.emitNetworkState({ isConnected: true, type: WIFI });
        expect(yield* Queue.take(pathSub.queue)).toBe("network-changed");

        yield* pathSub.close;
        expect(fake.activeNetworkListeners).toBe(0);
        expect(fake.activeAppStateListeners).toBe(0);

        const preBackgroundFiber = yield* connectivity.status.pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        expect(fake.readCalls).toBe(3);
        expect(fake.activeAppStateListeners).toBe(1);

        fake.emitAppState("background");
        expect(fake.activeAppStateListeners).toBe(0);

        fake.emitAppState("active");
        expect(fake.readCalls).toBe(3);

        const postForegroundFiber = yield* connectivity.status.pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        expect(fake.readCalls).toBe(4);
        expect(fake.activeAppStateListeners).toBe(1);

        fake.reads[3]!.resolve({ isConnected: false, type: NONE });
        expect(yield* Fiber.join(postForegroundFiber)).toBe("offline");
        expect(fake.activeAppStateListeners).toBe(0);

        fake.reads[2]!.resolve({ isConnected: true, type: WIFI });
        expect(yield* Fiber.join(preBackgroundFiber)).toBe("offline");
        expect(fake.activeNetworkListeners).toBe(0);
        expect(fake.activeAppStateListeners).toBe(0);
      }),
  );

  it.effect("prevents a stale seed read from overwriting a newer live path event", () =>
    Effect.gen(function* () {
      const fake = makeFakeNetworkAdapter();
      const mobileNetwork = createMobileNetworkState(fake.adapter);

      const subscriber = yield* collectStream(mobileNetwork.networkPathChanges);
      expect(fake.readCalls).toBe(1);

      // Live offline arrives before the initial Wi-Fi seed resolves, so the stale seed must not set Wi-Fi.
      fake.emitNetworkState({ isConnected: false, type: NONE });
      fake.reads[0]!.resolve({ isConnected: true, type: WIFI });
      yield* Effect.promise(() => fake.reads[0]!.promise.then(() => undefined));

      // First connected path after offline establishes CELLULAR without a spurious change.
      fake.emitNetworkState({ isConnected: true, type: CELLULAR });
      expect(yield* Queue.size(subscriber.queue)).toBe(0);

      // Next real move CELLULAR -> WIFI emits once.
      fake.emitNetworkState({ isConnected: true, type: WIFI });
      expect(yield* Queue.take(subscriber.queue)).toBe("network-changed");

      yield* subscriber.close;
    }),
  );

  it.effect("tears down native listeners as subscribers close and re-attaches cleanly", () =>
    Effect.gen(function* () {
      const fake = makeFakeNetworkAdapter();
      const mobileNetwork = createMobileNetworkState(fake.adapter);

      const connectivity = yield* Connectivity.Connectivity.pipe(
        Effect.provide(mobileNetwork.layerConnectivity),
      );

      const firstStatus = yield* collectStream(connectivity.changes);
      const secondStatus = yield* collectStream(connectivity.changes);
      const pathSub = yield* collectStream(mobileNetwork.networkPathChanges);

      expect(fake.activeNetworkListeners).toBe(1);
      expect(fake.activeAppStateListeners).toBe(1);
      expect(fake.readCalls).toBe(1);
      fake.reads[0]!.resolve({ isConnected: true, type: WIFI });
      yield* Effect.promise(() => fake.reads[0]!.promise.then(() => undefined));

      yield* firstStatus.close;
      expect(fake.activeNetworkListeners).toBe(1);
      expect(fake.activeAppStateListeners).toBe(1);

      fake.emitNetworkState({ isConnected: false, type: NONE });
      expect(yield* Queue.take(secondStatus.queue)).toBe("offline");
      expect(yield* Queue.size(firstStatus.queue)).toBe(0);

      fake.emitAppState("active");
      expect(fake.readCalls).toBe(2);
      yield* secondStatus.close;

      // AppState stays attached until the in-flight read settles so backgrounding can invalidate it.
      expect(fake.activeAppStateListeners).toBe(1);
      expect(fake.activeNetworkListeners).toBe(1);

      fake.reads[1]!.resolve({ isConnected: true, type: WIFI });
      yield* Effect.promise(() => fake.reads[1]!.promise.then(() => undefined));

      expect(fake.activeAppStateListeners).toBe(0);
      expect(fake.appStateSubscriptionsRemoved).toBe(1);
      expect(fake.activeNetworkListeners).toBe(1);

      const reattachedStatus = yield* collectStream(connectivity.changes);
      expect(fake.activeAppStateListeners).toBe(1);
      expect(fake.appStateSubscriptionsAdded).toBe(2);

      fake.emitAppState("active");
      expect(fake.readCalls).toBe(3);
      yield* reattachedStatus.close;

      const finalStatus = yield* collectStream(connectivity.changes);
      expect(fake.activeAppStateListeners).toBe(1);

      fake.reads[2]!.resolve({ isConnected: true, type: WIFI });
      yield* Effect.promise(() => fake.reads[2]!.promise.then(() => undefined));

      fake.emitNetworkState({ isConnected: true, type: CELLULAR });
      expect(yield* Queue.take(finalStatus.queue)).toBe("online");
      expect(yield* Queue.take(pathSub.queue)).toBe("network-changed");

      yield* finalStatus.close;
      yield* pathSub.close;
      expect(fake.activeNetworkListeners).toBe(0);
      expect(fake.activeAppStateListeners).toBe(0);
      expect(fake.networkSubscriptionsRemoved).toBe(1);
      expect(fake.appStateSubscriptionsRemoved).toBe(2);
    }),
  );
});
