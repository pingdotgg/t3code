// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Crypto has no KeyObject, generateKeyPairSync, or sign.
import * as NodeCrypto from "node:crypto";

import { assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import {
  computeDpopAccessTokenHash,
  computeDpopJwkThumbprint,
  normalizeDpopHtu,
  type DpopPublicJwk,
  verifyDpopProof,
} from "./dpop.ts";

function signDpopProof(input: {
  readonly method: string;
  readonly url: string;
  readonly iat: number;
  readonly privateKey: NodeCrypto.KeyObject;
  readonly publicJwk: DpopPublicJwk | (DpopPublicJwk & { readonly d: string });
  readonly accessToken?: string;
}) {
  const header = Buffer.from(
    JSON.stringify({
      typ: "dpop+jwt",
      alg: "ES256",
      jwk: input.publicJwk,
    }),
  ).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      htm: input.method,
      htu: input.url,
      jti: "proof-1",
      iat: input.iat,
      ...(input.accessToken ? { ath: computeDpopAccessTokenHash(input.accessToken) } : {}),
    }),
  ).toString("base64url");
  const signature = NodeCrypto.sign("sha256", Buffer.from(`${header}.${payload}`), {
    key: input.privateKey,
    dsaEncoding: "ieee-p1363",
  }).toString("base64url");
  return `${header}.${payload}.${signature}`;
}

describe("verifyDpopProof", () => {
  const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", {
    namedCurve: "P-256",
  });
  const publicJwk = publicKey.export({ format: "jwk" }) as DpopPublicJwk;
  const proof = signDpopProof({
    method: "POST",
    url: "https://example.com/oauth/token",
    iat: 100,
    privateKey,
    publicJwk,
  });

  it("computes the RFC 7638 thumbprint whatever the host locale", async () => {
    // Latvian collation sorts "y" before "kty", which broke every remote client.
    const latvian = new Intl.Collator("lv");
    const localeCompare = vi.spyOn(String.prototype, "localeCompare").mockImplementation(function (
      this: string,
      that: string,
    ) {
      return latvian.compare(this, that);
    });
    try {
      const rfc7638Input = JSON.stringify({
        crv: publicJwk.crv,
        kty: publicJwk.kty,
        x: publicJwk.x,
        y: publicJwk.y,
      });
      assert.equal(
        computeDpopJwkThumbprint(publicJwk),
        NodeCrypto.createHash("sha256").update(rfc7638Input).digest("base64url"),
      );
    } finally {
      localeCompare.mockRestore();
    }
  });

  it("verifies an ES256 DPoP proof and returns the RFC 7638 thumbprint", async () => {
    const thumbprint = computeDpopJwkThumbprint(publicJwk);
    const result = await verifyDpopProof({
      proof,
      method: "POST",
      url: "https://example.com/oauth/token",
      nowEpochSeconds: 101,
      expectedThumbprint: thumbprint,
    });

    if (!result.ok) {
      assert.fail(result.reason);
    }
    assert.equal(result.thumbprint, thumbprint);
    assert.equal(result.jti, "proof-1");
  });

  it("rejects method, URL, thumbprint, and time-window mismatches", async () => {
    const thumbprint = computeDpopJwkThumbprint(publicJwk);
    assert.equal(
      (
        await verifyDpopProof({
          proof,
          method: "GET",
          url: "https://example.com/oauth/token",
          nowEpochSeconds: 101,
          expectedThumbprint: thumbprint,
        })
      ).ok,
      false,
    );
    assert.equal(
      (
        await verifyDpopProof({
          proof,
          method: "POST",
          url: "https://example.com/other",
          nowEpochSeconds: 101,
          expectedThumbprint: thumbprint,
        })
      ).ok,
      false,
    );
    assert.equal(
      (
        await verifyDpopProof({
          proof,
          method: "POST",
          url: "https://example.com/oauth/token",
          nowEpochSeconds: 101,
          expectedThumbprint: "other-thumbprint",
        })
      ).ok,
      false,
    );
    assert.equal(
      (
        await verifyDpopProof({
          proof,
          method: "POST",
          url: "https://example.com/oauth/token",
          nowEpochSeconds: 1_000,
          expectedThumbprint: thumbprint,
        })
      ).ok,
      false,
    );
  });

  it("reports a time-window failure only after the proof signature is valid", async () => {
    const thumbprint = computeDpopJwkThumbprint(publicJwk);
    const outsideWindow = await verifyDpopProof({
      proof,
      method: "POST",
      url: "https://example.com/oauth/token",
      nowEpochSeconds: 1_000,
      expectedThumbprint: thumbprint,
    });
    if (outsideWindow.ok) {
      assert.fail("Expected an old DPoP proof to fail.");
    }
    assert.equal(outsideWindow.code, "time_window");

    const { privateKey: otherPrivateKey } = NodeCrypto.generateKeyPairSync("ec", {
      namedCurve: "P-256",
    });
    const invalidSignatureProof = signDpopProof({
      method: "POST",
      url: "https://example.com/oauth/token",
      iat: 100,
      privateKey: otherPrivateKey,
      publicJwk,
    });
    const invalidSignature = await verifyDpopProof({
      proof: invalidSignatureProof,
      method: "POST",
      url: "https://example.com/oauth/token",
      nowEpochSeconds: 1_000,
      expectedThumbprint: thumbprint,
    });
    if (invalidSignature.ok) {
      assert.fail("Expected a proof signed by a different key to fail.");
    }
    assert.equal(invalidSignature.code, "invalid_signature");
  });

  it("accepts clock offsets through 300 seconds in either direction", async () => {
    for (const { offset, accepted } of [
      { offset: -300, accepted: true },
      { offset: 300, accepted: true },
      { offset: -301, accepted: false },
      { offset: 301, accepted: false },
    ]) {
      const result = await verifyDpopProof({
        proof,
        method: "POST",
        url: "https://example.com/oauth/token",
        nowEpochSeconds: 100 + offset,
      });

      assert.equal(result.ok, accepted, `Clock offset: ${offset}s`);
      if (!result.ok) {
        assert.equal(result.code, "time_window");
      }
    }
  });

  it("requires the RFC 9449 access token hash when an access token is expected", async () => {
    const thumbprint = computeDpopJwkThumbprint(publicJwk);
    const accessTokenProof = signDpopProof({
      method: "POST",
      url: "https://example.com/v1/environments/env/connect",
      iat: 100,
      privateKey,
      publicJwk,
      accessToken: "clerk-access-token",
    });

    assert.equal(
      (
        await verifyDpopProof({
          proof: accessTokenProof,
          method: "POST",
          url: "https://example.com/v1/environments/env/connect",
          nowEpochSeconds: 101,
          expectedThumbprint: thumbprint,
          expectedAccessToken: "clerk-access-token",
        })
      ).ok,
      true,
    );

    const missingHash = await verifyDpopProof({
      proof,
      method: "POST",
      url: "https://example.com/oauth/token",
      nowEpochSeconds: 101,
      expectedThumbprint: thumbprint,
      expectedAccessToken: "clerk-access-token",
    });
    if (missingHash.ok) {
      assert.fail("Expected DPoP proof without an access token hash to fail.");
    }
    assert.equal(missingHash.reason, "DPoP access token hash mismatch.");

    const mismatchedHash = await verifyDpopProof({
      proof: accessTokenProof,
      method: "POST",
      url: "https://example.com/v1/environments/env/connect",
      nowEpochSeconds: 101,
      expectedThumbprint: thumbprint,
      expectedAccessToken: "other-access-token",
    });
    if (mismatchedHash.ok) {
      assert.fail("Expected DPoP proof with a mismatched access token hash to fail.");
    }
    assert.equal(mismatchedHash.reason, "DPoP access token hash mismatch.");
  });

  it("normalizes htu by excluding query and fragment components per RFC 9449", async () => {
    assert.equal(
      normalizeDpopHtu("https://example.com/v1/environments/env/connect?foo=bar#frag"),
      "https://example.com/v1/environments/env/connect",
    );

    const thumbprint = computeDpopJwkThumbprint(publicJwk);
    const queryProof = signDpopProof({
      method: "POST",
      url: "https://example.com/v1/environments/env/connect",
      iat: 100,
      privateKey,
      publicJwk,
    });

    assert.equal(
      (
        await verifyDpopProof({
          proof: queryProof,
          method: "POST",
          url: "https://example.com/v1/environments/env/connect?foo=bar#frag",
          nowEpochSeconds: 101,
          expectedThumbprint: thumbprint,
        })
      ).ok,
      true,
    );
  });
});
