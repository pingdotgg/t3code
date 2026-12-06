/// <reference types="node" />

import * as NodeCrypto from "node:crypto";

import { vi } from "vite-plus/test";
import { describe, expect, it } from "@effect/vitest";
import { DpopProof } from "@t3tools/client-runtime/relay";
import { verifyDpopProof } from "@t3tools/shared/dpop";
import * as Digest from "effect/crypto/Digest";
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
vi.mock("expo-secure-store", () => ({
  getItem: (key: string) => secureStore.get(key) ?? null,
  setItemAsync: (key: string, value: string) => {
    secureStore.set(key, value);
    return Promise.resolve();
  },
}));

// An older native build has only the async functions.
const nativeBuild = vi.hoisted(() => ({ sync: true }));
vi.mock("expo", async () => {
  const { createNodeDpopKeysModule } = await import("./dpop.testing");
  const { dpopKeyMatchesSync, signDpopSync, ...rest } = createNodeDpopKeysModule();
  const dpopKeys = {
    ...rest,
    get dpopKeyMatchesSync() {
      return nativeBuild.sync ? dpopKeyMatchesSync : undefined;
    },
    get signDpopSync() {
      return nativeBuild.sync ? signDpopSync : undefined;
    },
  };
  return { requireNativeModule: () => dpopKeys };
});

describe("mobile DPoP", () => {
  it.effect("hashes SHA-256 in JS the same as Node crypto, across block boundaries", () =>
    Effect.gen(function* () {
      const digest = yield* Digest.Digest;
      const offset = new Uint8Array([9, 9, ...new TextEncoder().encode("subarray")]).subarray(2);
      // 55, 56 and 64 bytes are where the padding gains a block.
      const inputs = [0, 1, 55, 56, 63, 64, 65, 119, 120].map((length) =>
        new Uint8Array(length).fill(120),
      );
      for (const input of [...inputs, offset]) {
        expect(yield* digest.digestHex(Digest.sha256, input)).toBe(
          NodeCrypto.createHash("sha256").update(input).digest("hex"),
        );
      }
    }).pipe(Effect.provide(Dpop.layer)),
  );

  it.effect("persists and reuses the installation proof key", () =>
    Effect.gen(function* () {
      secureStore.clear();
      const first = yield* loadOrCreateDpopProofKeyPair();
      const second = yield* loadOrCreateDpopProofKeyPair();

      expect(second.privateJwk).toEqual(first.privateJwk);
    }).pipe(Effect.provide(Dpop.layer)),
  );

  it.effect("rejects malformed persisted proof keys", () =>
    Effect.gen(function* () {
      secureStore.set("t3code.cloud.dpop-proof-key", `{"kty":"EC","crv":"P-256","d":42}`);

      const error = yield* loadOrCreateDpopProofKeyPair().pipe(Effect.flip);

      expect(error.message).toBe("Stored DPoP proof key is invalid.");
    }).pipe(Effect.provide(Dpop.layer)),
  );

  it.effect("rejects a persisted key whose public half belongs to another key", () =>
    Effect.gen(function* () {
      secureStore.clear();
      const { privateJwk } = yield* loadOrCreateDpopProofKeyPair();
      secureStore.clear();
      const other = yield* loadOrCreateDpopProofKeyPair();
      secureStore.set(
        "t3code.cloud.dpop-proof-key",
        JSON.stringify({ ...privateJwk, x: other.publicJwk.x, y: other.publicJwk.y }),
      );

      const loadError = yield* loadOrCreateDpopProofKeyPair().pipe(Effect.flip);
      expect(loadError.message).toBe("Stored DPoP proof key is invalid.");

      // A connect path signs without waiting for the check, so the first signature fails instead.
      const key = yield* loadOrCreateProofKey();
      const signError = yield* key.sign(new Uint8Array([1])).pipe(Effect.flip);
      expect(signError.message).toBe("Stored DPoP proof key is invalid.");
    }),
  );

  it.effect.each([
    { build: "sync", sync: true },
    { build: "async-only", sync: false },
  ])("signs proofs that the relay's verifier accepts ($build)", ({ sync }) =>
    Effect.gen(function* () {
      nativeBuild.sync = sync;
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
