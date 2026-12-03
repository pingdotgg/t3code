import { describe, expect, it } from "@effect/vitest";
import { Connectivity } from "@t3tools/client-runtime/connection";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";

const network = vi.hoisted(() => {
  const offline = { isConnected: false };
  let answerBootRead = () => {};
  const bootRead = new Promise<typeof offline>((resolve) => {
    answerBootRead = () => resolve(offline);
  });
  let reads = 0;
  return {
    bootRead,
    answerBootRead: () => answerBootRead(),
    getNetworkStateAsync: () => (reads++ === 0 ? bootRead : Promise.resolve(offline)),
  };
});

vi.mock("expo-network", () => ({
  getNetworkStateAsync: network.getNetworkStateAsync,
  addNetworkStateListener: () => ({ remove: () => {} }),
}));
vi.mock("react-native", () => ({
  AppState: { addEventListener: () => ({ remove: () => {} }) },
}));

import * as NetworkStatus from "./network-status";

describe("mobile network status", () => {
  it.effect("tells a late subscriber it is offline when the launch read answered first", () =>
    Effect.gen(function* () {
      const connectivity = yield* Connectivity.Connectivity;
      expect(yield* connectivity.status).toBe("unknown");

      network.answerBootRead();
      // The module keeps the answer two promise steps after the read settles.
      yield* Effect.promise(() => network.bootRead.then(() => {}).then(() => {}));
      expect(yield* connectivity.status).toBe("offline");

      const first = yield* connectivity.changes.pipe(Stream.take(1), Stream.runCollect);
      expect(first).toEqual(["offline"]);
    }).pipe(Effect.provide(NetworkStatus.layer)),
  );
});
