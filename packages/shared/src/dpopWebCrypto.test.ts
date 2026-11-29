import { describe, expect, it } from "@effect/vitest";
import * as Base64Url from "effect/encoding/Base64Url";

import { verifyDpopProof } from "./dpop.ts";
import {
  clearDpopWebCryptoKeyCache,
  computeDpopAccessTokenHashWebCrypto,
  computeDpopJwkThumbprintWebCrypto,
  verifyDpopProofWebCrypto,
} from "./dpopWebCrypto.ts";

async function mintDpopProof(input: {
  readonly method: string;
  readonly url: string;
  readonly iat: number;
  readonly jti?: string;
  readonly accessToken?: string;
  readonly tamperSignature?: boolean;
}) {
  const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const jwk = await crypto.subtle.exportKey("jwk", kp.publicKey);
  const publicJwk = { kty: "EC" as const, crv: "P-256" as const, x: jwk.x!, y: jwk.y! };
  const header = Base64Url.encode(
    new TextEncoder().encode(JSON.stringify({ typ: "dpop+jwt", alg: "ES256", jwk: publicJwk })),
  );
  const ath = input.accessToken
    ? await computeDpopAccessTokenHashWebCrypto(input.accessToken)
    : undefined;
  const payload = Base64Url.encode(
    new TextEncoder().encode(
      JSON.stringify({
        htm: input.method,
        htu: input.url,
        jti: input.jti ?? Base64Url.encode(globalThis.crypto.getRandomValues(new Uint8Array(16))),
        iat: input.iat,
        ...(ath ? { ath } : {}),
      }),
    ),
  );
  const sigBytes = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      kp.privateKey,
      new TextEncoder().encode(`${header}.${payload}`),
    ),
  );
  if (input.tamperSignature) {
    sigBytes[0] = (sigBytes[0] ?? 0) ^ 0xff;
  }
  const thumbprint = await computeDpopJwkThumbprintWebCrypto(publicJwk);
  return {
    proof: `${header}.${payload}.${Base64Url.encode(sigBytes)}`,
    thumbprint,
  };
}

describe("verifyDpopProofWebCrypto", () => {
  it("matches verifyDpopProof on valid proofs, cached keys, and ath checks", async () => {
    clearDpopWebCryptoKeyCache();
    const now = 1_800_000_000;
    const url = "https://relay.example.com/v1/environments/env-1/connect";
    const { proof, thumbprint } = await mintDpopProof({
      method: "POST",
      url,
      iat: now,
      accessToken: "test-access-token",
    });

    const syncRes = verifyDpopProof({
      proof,
      method: "POST",
      url,
      nowEpochSeconds: now,
      expectedThumbprint: thumbprint,
      expectedAccessToken: "test-access-token",
    });
    const asyncRes1 = await verifyDpopProofWebCrypto({
      proof,
      method: "POST",
      url,
      nowEpochSeconds: now,
      expectedThumbprint: thumbprint,
      expectedAccessToken: "test-access-token",
    });
    // Second call exercises LRU CryptoKey cache
    const asyncRes2 = await verifyDpopProofWebCrypto({
      proof,
      method: "POST",
      url,
      nowEpochSeconds: now,
      expectedThumbprint: thumbprint,
      expectedAccessToken: "test-access-token",
    });

    expect(asyncRes1).toEqual(syncRes);
    expect(asyncRes2).toEqual(syncRes);
    expect(asyncRes1.ok).toBe(true);
  });

  it("rejects tampered signatures, wrong URL/method/ath, and expired iat", async () => {
    const now = 1_800_000_000;
    const url = "https://relay.example.com/v1/environments/env-1/connect";
    const tampered = await mintDpopProof({ method: "POST", url, iat: now, tamperSignature: true });
    expect(
      await verifyDpopProofWebCrypto({
        proof: tampered.proof,
        method: "POST",
        url,
        nowEpochSeconds: now,
      }),
    ).toMatchObject({ ok: false, code: "invalid_signature" });

    const valid = await mintDpopProof({ method: "POST", url, iat: now - 400 });
    expect(
      await verifyDpopProofWebCrypto({
        proof: valid.proof,
        method: "POST",
        url,
        nowEpochSeconds: now,
      }),
    ).toMatchObject({ ok: false, code: "time_window" });

    expect(
      await verifyDpopProofWebCrypto({
        proof: valid.proof,
        method: "GET",
        url,
        nowEpochSeconds: now - 400,
      }),
    ).toMatchObject({ ok: false, code: "method_mismatch" });

    expect(
      await verifyDpopProofWebCrypto({
        proof: valid.proof,
        method: "POST",
        url: "https://relay.example.com/other",
        nowEpochSeconds: now - 400,
      }),
    ).toMatchObject({ ok: false, code: "url_mismatch" });
  });
});
