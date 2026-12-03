/// <reference types="node" />

import * as NodeCrypto from "node:crypto";

import { vi } from "vite-plus/test";
import { describe, expect, it } from "@effect/vitest";
import { DpopProof } from "@t3tools/client-runtime/relay";
import { verifyDpopProof } from "@t3tools/shared/dpop";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";

import {
  loadOrCreateDpopProofKeyPair,
  loadOrCreateProofKey,
  loadOrCreateProofKeyWithMetadata,
} from "./dpop";
import * as Dpop from "./dpop";

const expoCryptoDigestSpy = vi.hoisted(() =>
  vi.fn((algorithm: string, data: unknown) => {
    if (!(data instanceof Uint8Array)) {
      return Promise.reject(new TypeError("expo-crypto digest data must be a typed array."));
    }
    return Promise.resolve(
      new Uint8Array(NodeCrypto.createHash(algorithm).update(data).digest()).buffer,
    );
  }),
);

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
  digest: expoCryptoDigestSpy,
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
const nativeBuild = vi.hoisted(() => ({
  sync: true,
  keyMatchesCalls: 0,
  signSyncCalls: 0,
  signAsyncCalls: 0,
}));
vi.mock("expo", async () => {
  const { createNodeDpopKeysModule } = await import("./dpop.testing");
  const { dpopKeyMatchesSync, signDpopSync, dpopKeyMatches, signDpop, ...rest } =
    createNodeDpopKeysModule();
  const dpopKeys = {
    ...rest,
    dpopKeyMatches: (privateKey: Uint8Array, publicKey: Uint8Array) => {
      nativeBuild.keyMatchesCalls += 1;
      return dpopKeyMatches(privateKey, publicKey);
    },
    signDpop: (privateKey: Uint8Array, signingInput: Uint8Array) => {
      nativeBuild.signAsyncCalls += 1;
      return signDpop(privateKey, signingInput);
    },
    get dpopKeyMatchesSync() {
      return nativeBuild.sync
        ? (privateKey: Uint8Array, publicKey: Uint8Array) => {
            nativeBuild.keyMatchesCalls += 1;
            return dpopKeyMatchesSync(privateKey, publicKey);
          }
        : undefined;
    },
    get signDpopSync() {
      return nativeBuild.sync
        ? (privateKey: Uint8Array, signingInput: Uint8Array) => {
            nativeBuild.signSyncCalls += 1;
            return signDpopSync(privateKey, signingInput);
          }
        : undefined;
    },
  };
  return { requireNativeModule: () => dpopKeys };
});

const nativeBuilds = [
  { build: "sync", sync: true },
  { build: "async-only", sync: false },
];

describe("mobile DPoP", () => {
  it.effect(
    "hashes SHA-256 synchronously in JS matching Node crypto across block boundaries and subarrays",
    () =>
      Effect.gen(function* () {
        expoCryptoDigestSpy.mockClear();
        const encoder = new TextEncoder();
        const cases = [
          new Uint8Array(0),
          encoder.encode("a"),
          encoder.encode("typed-array"),
          encoder.encode("x".repeat(55)),
          encoder.encode("x".repeat(56)),
          encoder.encode("x".repeat(57)),
          encoder.encode("x".repeat(63)),
          encoder.encode("x".repeat(64)),
          encoder.encode("x".repeat(65)),
          encoder.encode("x".repeat(119)),
          encoder.encode("x".repeat(120)),
          encoder.encode("x".repeat(128)),
          encoder.encode("eyJhbGciOiJFUzI1NiJ9.payload-with-unicode-🚀.signature".repeat(8)),
          new Uint8Array([99, 98, ...encoder.encode("subarray-offset-test"), 97]).subarray(2, 22),
        ];

        const digest = yield* Digest.Digest;
        for (const input of cases) {
          const hex = yield* digest.digestHex(Digest.sha256, input);
          expect(hex).toBe(NodeCrypto.createHash("sha256").update(input).digest("hex"));
        }
        expect(expoCryptoDigestSpy).not.toHaveBeenCalled();
      }).pipe(Effect.provide(Dpop.layer)),
  );

  it.effect("passes non-SHA-256 digest input through the Expo Crypto adapter", () =>
    Effect.gen(function* () {
      expoCryptoDigestSpy.mockClear();
      const digest = yield* Digest.Digest;
      const hex = yield* digest.digestHex(Digest.sha512, new TextEncoder().encode("typed-array"));

      expect(hex).toBe(NodeCrypto.createHash("sha512").update("typed-array").digest("hex"));
      expect(expoCryptoDigestSpy).toHaveBeenCalledTimes(1);
    }).pipe(Effect.provide(Dpop.layer)),
  );

  it.effect(
    "persists and reuses the installation proof key without redundant native key checks",
    () =>
      Effect.gen(function* () {
        nativeBuild.sync = true;
        nativeBuild.keyMatchesCalls = 0;
        secureStore.clear();
        const first = yield* loadOrCreateDpopProofKeyPair();
        const second = yield* loadOrCreateDpopProofKeyPair();

        expect(second.privateJwk).toEqual(first.privateJwk);
        // Freshly generated keys persist verified: true, so cold reload skips dpopKeyMatchesSync.
        expect(nativeBuild.keyMatchesCalls).toBe(0);
      }).pipe(Effect.provide(Dpop.layer)),
  );

  it.effect("caches verified status and thumbprint alongside the stored key", () =>
    Effect.gen(function* () {
      nativeBuild.sync = true;
      nativeBuild.keyMatchesCalls = 0;
      secureStore.clear();

      const loaded = yield* loadOrCreateProofKeyWithMetadata();
      expect(loaded.cachedThumbprint).toBeUndefined();
      const thumbprint = yield* DpopProof.thumbprint(loaded.key.publicJwk);
      loaded.persistMetadata(thumbprint);

      // Next cold load gets the cached thumbprint synchronously and skips key matching.
      const reloaded = yield* loadOrCreateProofKeyWithMetadata();
      expect(reloaded.cachedThumbprint).toBe(thumbprint);
      expect(nativeBuild.keyMatchesCalls).toBe(0);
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

      const error = yield* loadOrCreateDpopProofKeyPair().pipe(Effect.flip);

      expect(error.message).toBe("Stored DPoP proof key is invalid.");
    }),
  );

  it.effect.each(nativeBuilds)(
    "fails the first signature, not the load, when an unverified persisted key does not match ($build)",
    ({ sync }) =>
      Effect.gen(function* () {
        nativeBuild.sync = sync;
        secureStore.clear();
        const { privateJwk } = yield* loadOrCreateDpopProofKeyPair();
        secureStore.clear();
        const other = yield* loadOrCreateDpopProofKeyPair();
        secureStore.set(
          "t3code.cloud.dpop-proof-key",
          JSON.stringify({ ...privateJwk, x: other.publicJwk.x, y: other.publicJwk.y }),
        );

        const key = yield* loadOrCreateProofKey();
        const error = yield* key.sign(new Uint8Array([1])).pipe(Effect.flip);

        expect(error.message).toBe("Stored DPoP proof key is invalid.");
      }),
  );

  // X ends in 0x00, so a zero-filled 31-byte X, or a 33-byte X whose extra byte Y overwrites,
  // still names the same point.
  const privateJwkWithZeroEndedX = {
    kty: "EC",
    crv: "P-256",
    x: "TCE1CTXQ3-B54Fwv9yDlkE3rgcWsJsuGIv2Q9QHcZAA",
    y: "zL4Eewo43mYmVjtqh597_dGnKa7lkxxB5XaQk32V9UM",
    d: "mzWsJz_1-NerI3_NPtF_hcQhQrXnEITcNEmu5BzaDK4",
  };
  const xBytes = Buffer.from(privateJwkWithZeroEndedX.x, "base64url");
  it.effect.each([
    { length: "short", x: xBytes.subarray(0, 31) },
    { length: "long", x: Buffer.concat([xBytes, Buffer.of(7)]) },
  ])("rejects a persisted key with a $length coordinate", ({ x }) =>
    Effect.gen(function* () {
      secureStore.set(
        "t3code.cloud.dpop-proof-key",
        JSON.stringify({ ...privateJwkWithZeroEndedX, x: x.toString("base64url") }),
      );

      const error = yield* loadOrCreateDpopProofKeyPair().pipe(Effect.flip);

      expect(error.message).toBe("Stored DPoP proof key is invalid.");
    }),
  );

  it.effect.each(nativeBuilds)(
    "signs proofs that the relay's verifier accepts ($build)",
    ({ sync }) =>
      Effect.gen(function* () {
        nativeBuild.sync = sync;
        nativeBuild.signSyncCalls = 0;
        nativeBuild.signAsyncCalls = 0;
        secureStore.clear();
        const key = yield* loadOrCreateProofKey();
        const url = "https://relay.t3.codes/v1/environments";
        const proof = yield* DpopProof.createProof({
          method: "GET",
          url,
          accessToken: "access-token",
          key,
        });

        expect(sync ? nativeBuild.signSyncCalls : nativeBuild.signAsyncCalls).toBe(1);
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
