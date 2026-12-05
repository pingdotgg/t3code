/// <reference types="node" />

import * as NodeCrypto from "node:crypto";

import { vi } from "vite-plus/test";
import { assert, describe, it } from "@effect/vitest";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { FetchHttpClient } from "effect/http";

import * as Dpop from "./dpop";
import * as ManagedRelayLayer from "./managedRelayLayer";

const expoDigestSpy = vi.hoisted(() =>
  vi.fn((algorithm: string, data: Uint8Array) =>
    Promise.resolve(new Uint8Array(NodeCrypto.createHash(algorithm).update(data).digest()).buffer),
  ),
);

vi.mock("expo-crypto", () => ({
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  getRandomBytes: (byteCount: number) => new Uint8Array(NodeCrypto.randomBytes(byteCount)),
  getRandomBytesAsync: (byteCount: number) =>
    Promise.resolve(new Uint8Array(NodeCrypto.randomBytes(byteCount))),
  digest: expoDigestSpy,
}));

const digestCallCounter = { count: 0 };
const countingDpopLayer = Layer.merge(
  Dpop.layer,
  Layer.effect(
    Digest.Digest,
    Effect.gen(function* () {
      const inner = yield* Digest.Digest;
      return Digest.Digest.of({
        digest: (algorithm, data) => {
          digestCallCounter.count += 1;
          return inner.digest(algorithm, data);
        },
        digestHex: (algorithm, data) => {
          digestCallCounter.count += 1;
          return inner.digestHex(algorithm, data);
        },
      });
    }),
  ).pipe(Layer.provide(Dpop.layer)),
);

const secureStore = new Map<string, string>();
let failNextRead = false;
vi.mock("expo", async () => {
  const { createNodeDpopKeysModule } = await import("./dpop.testing");
  const dpopKeys = createNodeDpopKeysModule();
  return { requireNativeModule: () => dpopKeys };
});

vi.mock("expo-secure-store", () => ({
  getItem: (key: string) => {
    if (failNextRead) {
      failNextRead = false;
      throw new Error("keychain locked");
    }
    return secureStore.get(key) ?? null;
  },
  setItemAsync: (key: string, value: string) => {
    secureStore.set(key, value);
    return Promise.resolve();
  },
  deleteItemAsync: (key: string) => {
    secureStore.delete(key);
    return Promise.resolve();
  },
}));

describe("managed relay DPoP signer", () => {
  it.effect("loads the proof key again after a failed read", () =>
    Effect.gen(function* () {
      secureStore.clear();
      expoDigestSpy.mockClear();
      digestCallCounter.count = 0;
      const signer = yield* ManagedRelay.ManagedRelayDpopSigner;
      failNextRead = true;
      const failed = yield* Effect.flip(signer.thumbprint);
      assert.equal(failed._tag, "ManagedRelayDpopKeyLoadError");

      const thumbprint = yield* signer.thumbprint;
      assert.equal(yield* signer.thumbprint, thumbprint);
      assert.equal(digestCallCounter.count, 1);
      assert.equal(expoDigestSpy.mock.calls.length, 0);
    }).pipe(
      Effect.provide(
        ManagedRelayLayer.layer("https://relay.example.test").pipe(
          Layer.provide(Layer.mergeAll(FetchHttpClient.layer, countingDpopLayer)),
        ),
      ),
    ),
  );

  it.effect("skips digest computation on subsequent launches once the thumbprint is cached", () =>
    Effect.gen(function* () {
      secureStore.clear();
      expoDigestSpy.mockClear();
      digestCallCounter.count = 0;

      const firstLaunch = yield* ManagedRelay.ManagedRelayDpopSigner.pipe(
        Effect.flatMap((signer) => signer.thumbprint),
        Effect.provide(
          ManagedRelayLayer.layer("https://relay.example.test").pipe(
            Layer.provide(Layer.mergeAll(FetchHttpClient.layer, countingDpopLayer)),
          ),
        ),
      );
      assert.equal(digestCallCounter.count, 1);
      assert.equal(expoDigestSpy.mock.calls.length, 0);

      // Fresh layer instance (simulates a cold start) reuses cached thumbprint with zero digest calls.
      expoDigestSpy.mockClear();
      digestCallCounter.count = 0;
      const secondLaunch = yield* ManagedRelay.ManagedRelayDpopSigner.pipe(
        Effect.flatMap((signer) => signer.thumbprint),
        Effect.provide(
          ManagedRelayLayer.layer("https://relay.example.test").pipe(
            Layer.provide(Layer.mergeAll(FetchHttpClient.layer, countingDpopLayer)),
          ),
        ),
      );
      assert.equal(secondLaunch, firstLaunch);
      assert.equal(digestCallCounter.count, 0);
      assert.equal(expoDigestSpy.mock.calls.length, 0);
    }),
  );
});
