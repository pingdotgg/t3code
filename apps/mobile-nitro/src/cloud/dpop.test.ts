// oxlint-disable effecttsgo/node-builtin-import -- node:crypto stands in for CryptoKit.
/// <reference types="node" />

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Result from "effect/Result";
import * as NodeCrypto from "node:crypto";

import { DPOP_PROOF_KEY_STORAGE_KEY, makeLoadOrCreateProofKey, type DpopNative } from "./dpop.ts";

const encode = (buffer: ArrayBuffer | Uint8Array) =>
  Base64Url.encode(buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer));

/** CryptoKit's contract, played by node:crypto. Node imports a private JWK only with its point. */
class FakeNative implements DpopNative {
  readonly items = new Map<string, string>();
  readonly points = new Map<string, { x: string; y: string }>();
  generated = 0;

  getSecureItem(key: string) {
    return this.items.get(key);
  }
  setSecureItem(key: string, value: string) {
    this.items.set(key, value);
  }
  generateDpopKey() {
    this.generated += 1;
    const jwk = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({
      format: "jwk",
    });
    this.points.set(jwk.d!, { x: jwk.x!, y: jwk.y! });
    const output = new Uint8Array(97);
    output.set(Result.getOrThrow(Base64Url.decode(jwk.d!)), 0);
    output[32] = 0x04;
    output.set(Result.getOrThrow(Base64Url.decode(jwk.x!)), 33);
    output.set(Result.getOrThrow(Base64Url.decode(jwk.y!)), 65);
    return output.buffer;
  }
  dpopKeyMatches(privateKey: ArrayBuffer, publicKey: ArrayBuffer) {
    const point = this.points.get(encode(privateKey));
    const given = new Uint8Array(publicKey);
    return (
      point !== undefined &&
      point.x === encode(given.slice(1, 33)) &&
      point.y === encode(given.slice(33, 65))
    );
  }
  signDpop(privateKey: ArrayBuffer, signingInput: ArrayBuffer) {
    const d = encode(privateKey);
    const key = NodeCrypto.createPrivateKey({
      format: "jwk",
      key: { kty: "EC", crv: "P-256", d, ...this.points.get(d)! },
    });
    return new Uint8Array(
      NodeCrypto.sign("sha256", new Uint8Array(signingInput), { key, dsaEncoding: "ieee-p1363" }),
    ).buffer;
  }
}

it.effect("persists one key and signs raw r‖s that verifies against its public JWK", () =>
  Effect.gen(function* () {
    const native = new FakeNative();
    const first = yield* makeLoadOrCreateProofKey(native);
    const second = yield* makeLoadOrCreateProofKey(native);
    assert.strictEqual(native.generated, 1);
    assert.deepStrictEqual(second.publicJwk, first.publicJwk);

    const input = new TextEncoder().encode("header.payload");
    const signature = yield* second.sign(input);
    assert.strictEqual(signature.length, 64);
    const publicKey = NodeCrypto.createPublicKey({ format: "jwk", key: { ...first.publicJwk } });
    assert.isTrue(
      NodeCrypto.verify("sha256", input, { key: publicKey, dsaEncoding: "ieee-p1363" }, signature),
    );
  }),
);

it.effect("rejects a stored key whose public half belongs to another key", () =>
  Effect.gen(function* () {
    const native = new FakeNative();
    yield* makeLoadOrCreateProofKey(native);
    const other = yield* makeLoadOrCreateProofKey(new FakeNative());
    const stored = JSON.parse(native.getSecureItem(DPOP_PROOF_KEY_STORAGE_KEY)!);
    native.setSecureItem(
      DPOP_PROOF_KEY_STORAGE_KEY,
      JSON.stringify({ ...stored, x: other.publicJwk.x, y: other.publicJwk.y }),
    );
    const error = yield* Effect.flip(makeLoadOrCreateProofKey(native));
    assert.strictEqual(error._tag, "CloudDpopError");
  }),
);
