import { describe, expect, it } from "@effect/vitest";
import { verifyApprovalProof, type ApprovalProofRequest } from "@t3tools/shared/approvalProof";
import { DpopPublicJwk, verifyDpopProof } from "@t3tools/shared/dpop";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { createApprovalProof } from "./approvalProof.ts";
import * as DpopProof from "./dpopProof.ts";

const NOW = 1_700_000_000;
const layer = Layer.mergeAll(Digest.layerWebCrypto, Signature.layerWebCrypto).pipe(
  Layer.provideMerge(SecureRandom.layerWebCrypto),
);

const request: ApprovalProofRequest = {
  approvalId: "approval-1",
  service: "github",
  zone: "engineering",
  verb: "POST",
  host: "api.github.com",
  path: "/repos/t3/t3code/merges",
  bodySha256: "47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU",
  expiresAt: NOW + 60,
};

// A non-extractable WebCrypto P-256 key, as the web client's relay key is.
const deviceKey = Effect.gen(function* () {
  const signature = yield* Signature.Signature;
  const pair = yield* Effect.promise(
    () =>
      crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
        "sign",
        "verify",
      ]) as Promise<CryptoKeyPair>,
  );
  const publicJwk = yield* Effect.promise(() =>
    crypto.subtle.exportKey("jwk", pair.publicKey),
  ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(DpopPublicJwk)), Effect.orDie);
  const privateKey = yield* Signature.privateKeyFromCryptoKey(
    Signature.ecdsaP256,
    pair.privateKey,
  ).pipe(Effect.orDie);
  const key = {
    publicJwk,
    sign: (data) => signature.sign(privateKey, data).pipe(Effect.orDie),
  } satisfies DpopProof.DpopProofKey;
  return { key, thumbprint: yield* DpopProof.thumbprint(publicJwk) };
});

const verify = (
  proof: string,
  options: {
    readonly expected?: ApprovalProofRequest;
    readonly trusted: string;
    readonly now?: number;
    readonly seen?: Set<string>;
  },
) => {
  const seen = options.seen ?? new Set<string>();
  return verifyApprovalProof({
    proof,
    expected: options.expected ?? request,
    trustedThumbprints: new Set([options.trusted]),
    nowEpochSeconds: options.now ?? NOW,
    consumeJti: (jti) => !seen.has(jti) && seen.add(jti).has(jti),
  });
};

const segment = (value: unknown) =>
  Base64Url.encode(new TextEncoder().encode(JSON.stringify(value)));
const json = (part: string) => JSON.parse(Result.getOrThrow(Base64Url.decodeString(part)));

describe("ApprovalProof", () => {
  it.effect("verifies an honest proof once, then refuses it as replayed", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW * 1_000);
      const { key, thumbprint } = yield* deviceKey;
      const proof = yield* createApprovalProof({ request, key });
      const seen = new Set<string>();

      expect(verify(proof, { trusted: thumbprint, seen })).toMatchObject({
        ok: true,
        thumbprint,
        iat: NOW,
      });
      expect(verify(proof, { trusted: thumbprint, seen })).toMatchObject({ code: "replayed" });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps DPoP and approval proofs from the same key apart", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW * 1_000);
      const { key, thumbprint } = yield* deviceKey;
      const url = "https://relay.example.test/v1/approvals";

      const dpop = yield* DpopProof.createProof({ method: "POST", url, key });
      expect(verify(dpop, { trusted: thumbprint })).toMatchObject({
        ok: false,
        code: "wrong_type",
      });

      // Approval claims under a `dpop+jwt` header, signed by the same key.
      const approval = yield* createApprovalProof({ request, key });
      const [header, payload] = approval.split(".");
      const relabeled = `${segment({ ...json(header!), typ: "dpop+jwt" })}.${payload}`;
      const signature = yield* key.sign(new TextEncoder().encode(relabeled));
      expect(
        verify(`${relabeled}.${Base64Url.encode(signature)}`, { trusted: thumbprint }),
      ).toMatchObject({ ok: false, code: "wrong_type" });

      expect(
        verifyDpopProof({ proof: approval, method: "POST", url, nowEpochSeconds: NOW }),
      ).toMatchObject({ ok: false });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("fails closed for another request, a changed payload, expiry, or an unknown key", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW * 1_000);
      const { key, thumbprint } = yield* deviceKey;
      const other = yield* deviceKey;
      const proof = yield* createApprovalProof({ request, key });
      const [header, payload, signature] = proof.split(".");
      const tampered = `${header}.${segment({ ...json(payload!), host: "evil.example" })}.${signature}`;

      for (const [expected, code] of [
        [{ ...request, host: "uploads.github.com" }, "request_mismatch"],
        [{ ...request, verb: "DELETE" }, "request_mismatch"],
        [{ ...request, bodySha256: "x".repeat(43) }, "request_mismatch"],
      ] as const) {
        expect(verify(proof, { expected, trusted: thumbprint })).toMatchObject({ ok: false, code });
      }
      expect(
        verify(tampered, { expected: { ...request, host: "evil.example" }, trusted: thumbprint }),
      ).toMatchObject({ ok: false, code: "invalid_signature" });
      expect(verify(proof, { trusted: thumbprint, now: request.expiresAt })).toMatchObject({
        ok: false,
        code: "expired",
      });
      expect(verify(proof, { trusted: other.thumbprint })).toMatchObject({
        ok: false,
        code: "untrusted_key",
      });
    }).pipe(Effect.provide(layer)),
  );
});
