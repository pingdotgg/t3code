/// <reference types="node" />

import * as NodeCrypto from "node:crypto";

import { vi } from "vite-plus/test";
import { assert, describe, it } from "@effect/vitest";
import { DpopProof, ManagedRelay } from "@t3tools/client-runtime/relay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as Dpop from "./dpop";
import * as ManagedRelayLayer from "./managedRelayLayer";

vi.mock("expo-crypto", () => ({
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  getRandomBytes: (byteCount: number) => new Uint8Array(NodeCrypto.randomBytes(byteCount)),
  getRandomBytesAsync: (byteCount: number) =>
    Promise.resolve(new Uint8Array(NodeCrypto.randomBytes(byteCount))),
  digest: (algorithm: string, data: Uint8Array) =>
    Promise.resolve(new Uint8Array(NodeCrypto.createHash(algorithm).update(data).digest()).buffer),
}));

const secureStore = new Map<string, string>();
let failNextRead = false;
vi.mock("expo", async () => {
  const { createNodeDpopKeysModule } = await import("./dpop.testing");
  const dpopKeys = createNodeDpopKeysModule();
  return { requireNativeModule: () => dpopKeys };
});

vi.mock("expo-secure-store", () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
  getItemAsync: (key: string) => {
    if (failNextRead) {
      failNextRead = false;
      return Promise.reject(new Error("keychain locked"));
    }
    return Promise.resolve(secureStore.get(key) ?? null);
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

const jwkOf = (proof: string) =>
  JSON.parse(Buffer.from(proof.split(".")[0]!, "base64url").toString()).jwk;
const tokenFor = (thumbprint: string) =>
  `${Buffer.from(JSON.stringify({ jkt: thumbprint })).toString("base64url")}.signature`;
const url = "https://environment.example.test/oauth/token";

describe("managed relay DPoP signer", () => {
  it.effect("pairs with a new key when another phone may hold the saved one", () =>
    Effect.gen(function* () {
      secureStore.clear();
      const older = yield* Dpop.generateDpopProofKeyPair();
      // Saved by a version that let iOS copy the key to a new phone.
      secureStore.set("t3code.cloud.dpop-proof-key", JSON.stringify(older.privateJwk));
      const layer = () =>
        ManagedRelayLayer.layer("https://relay.example.test").pipe(
          Layer.provide(FetchHttpClient.layer),
        );
      const olderToken = tokenFor(yield* DpopProof.thumbprint(older.publicJwk));
      const signsOlderSessions = Effect.fnUntraced(function* () {
        const signer = yield* ManagedRelay.ManagedRelayDpopSigner;
        const request = yield* signer.createProof({ method: "GET", url, accessToken: olderToken });
        const renewal = yield* signer.createProof({ method: "POST", url, boundToken: olderToken });
        assert.deepEqual([jwkOf(request), jwkOf(renewal)], [older.publicJwk, older.publicJwk]);
      });

      const paired = yield* Effect.gen(function* () {
        const signer = yield* ManagedRelay.ManagedRelayDpopSigner;
        const first = jwkOf(yield* signer.createProof({ method: "POST", url, newPairing: true }));
        const second = jwkOf(yield* signer.createProof({ method: "POST", url, newPairing: true }));
        assert.notDeepEqual(first, older.publicJwk);
        assert.deepEqual(second, first);
        assert.equal(yield* signer.pairingThumbprint, yield* DpopProof.thumbprint(first));
        const accessToken = tokenFor(yield* DpopProof.thumbprint(first));
        assert.deepEqual(
          jwkOf(yield* signer.createProof({ method: "GET", url, accessToken })),
          first,
        );
        yield* signsOlderSessions();
        return first;
      }).pipe(Effect.provide(layer()));

      // The next launch signs both sessions, and pairs again with the same key.
      yield* Effect.gen(function* () {
        const signer = yield* ManagedRelay.ManagedRelayDpopSigner;
        assert.equal(yield* signer.thumbprint, yield* DpopProof.thumbprint(paired));
        yield* signsOlderSessions();
        assert.deepEqual(
          jwkOf(yield* signer.createProof({ method: "POST", url, newPairing: true })),
          paired,
        );
      }).pipe(Effect.provide(layer()));
    }).pipe(Effect.provide(Dpop.layer)),
  );

  it.effect("loads the proof key again after a failed read", () =>
    Effect.gen(function* () {
      const signer = yield* ManagedRelay.ManagedRelayDpopSigner;
      failNextRead = true;
      yield* Effect.flip(signer.thumbprint);

      const thumbprint = yield* signer.thumbprint;
      assert.equal(yield* signer.thumbprint, thumbprint);
    }).pipe(
      Effect.provide(
        ManagedRelayLayer.layer("https://relay.example.test").pipe(
          Layer.provide(Layer.mergeAll(FetchHttpClient.layer, Dpop.layer)),
        ),
      ),
    ),
  );
});
