/// <reference types="node" />

import * as NodeCrypto from "node:crypto";

import { vi } from "vite-plus/test";
import { describe, expect, it } from "@effect/vitest";
import { DpopProof } from "@t3tools/client-runtime/relay";
import { verifyDpopProof } from "@t3tools/shared/dpop";
import * as Effect from "effect/Effect";

import { loadOrCreateDpopProofKeyPair, loadOrCreateProofKey } from "./dpop";
import * as Dpop from "./dpop";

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

const secureStore = new Map<string, string>();
const secureStoreAccess = new Map<string, number | undefined>();
let onSecureStoreWrite = () => {};
vi.mock("expo-secure-store", () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 1,
  WHEN_PASSCODE_SET_THIS_DEVICE_ONLY: 3,
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
  getItemAsync: (key: string) => Promise.resolve(secureStore.get(key) ?? null),
  setItemAsync: (key: string, value: string, options?: { keychainAccessible?: number }) => {
    secureStore.set(key, value);
    secureStoreAccess.set(key, options?.keychainAccessible);
    onSecureStoreWrite();
    return Promise.resolve();
  },
}));

vi.mock("expo", async () => {
  const { createNodeDpopKeysModule } = await import("./dpop.testing");
  const dpopKeys = createNodeDpopKeysModule();
  return { requireNativeModule: () => dpopKeys };
});

describe("mobile DPoP", () => {
  it.effect("persists and reuses the installation proof key", () =>
    Effect.gen(function* () {
      secureStore.clear();
      const first = yield* loadOrCreateDpopProofKeyPair();
      const second = yield* loadOrCreateDpopProofKeyPair();

      expect(second.privateJwk).toEqual(first.privateJwk);
    }).pipe(Effect.provide(Dpop.layer)),
  );

  it.effect("keeps a new proof key on this device, so a phone transfer does not copy it", () =>
    Effect.gen(function* () {
      secureStore.clear();
      secureStoreAccess.clear();
      yield* loadOrCreateDpopProofKeyPair();

      expect([1, 3, 6]).toContain(secureStoreAccess.get("t3code.cloud.dpop-proof-key"));
    }).pipe(Effect.provide(Dpop.layer)),
  );

  it.effect("keeps a key saved by an earlier version and moves it to this-device-only", () =>
    Effect.gen(function* () {
      secureStore.clear();
      secureStoreAccess.clear();
      const created = yield* loadOrCreateDpopProofKeyPair();
      // As earlier versions wrote it: the bare key, with no keychain class.
      secureStore.set("t3code.cloud.dpop-proof-key", JSON.stringify(created.privateJwk));
      secureStoreAccess.clear();
      const resaved = new Promise<void>((resolve) => {
        onSecureStoreWrite = resolve;
      });

      const loaded = yield* loadOrCreateDpopProofKeyPair();
      yield* Effect.promise(() => resaved);
      expect(loaded.privateJwk).toEqual(created.privateJwk);
      expect(secureStoreAccess.get("t3code.cloud.dpop-proof-key")).toBe(6);

      // Once moved, later loads leave the stored key alone.
      secureStoreAccess.clear();
      const again = yield* loadOrCreateDpopProofKeyPair();
      yield* Effect.promise(() => Promise.resolve());
      expect(again.privateJwk).toEqual(created.privateJwk);
      expect(secureStoreAccess.has("t3code.cloud.dpop-proof-key")).toBe(false);
    }).pipe(Effect.provide(Dpop.layer)),
  );

  it.effect("uses the key read at launch, and creates one on first use when none was stored", () =>
    Effect.gen(function* () {
      secureStore.clear();
      Dpop.prewarmDpopProofKeyPair();
      const created = yield* loadOrCreateDpopProofKeyPair();
      expect(secureStore.has("t3code.cloud.dpop-proof-key")).toBe(true);

      Dpop.prewarmDpopProofKeyPair();
      yield* Effect.promise(() => Promise.resolve());
      // The launch read already holds the key, so the load does not read storage again.
      secureStore.clear();
      const reused = yield* loadOrCreateDpopProofKeyPair();
      expect(reused.privateJwk).toEqual(created.privateJwk);
    }).pipe(Effect.provide(Dpop.layer)),
  );

  it.effect("signs proofs that the relay's verifier accepts", () =>
    Effect.gen(function* () {
      secureStore.clear();
      const key = yield* loadOrCreateProofKey();
      const url = "https://relay.t3.codes/v1/environments";
      const proof = yield* DpopProof.createProof({
        method: "GET",
        url,
        accessToken: "access-token",
        key,
      });

      // The proof's `iat` comes from the TestClock, which starts at 0.
      expect(
        verifyDpopProof({
          proof,
          method: "GET",
          url,
          nowEpochSeconds: 0,
          expectedAccessToken: "access-token",
        }),
      ).toMatchObject({ ok: true });
    }).pipe(Effect.provide(Dpop.layer)),
  );
});
