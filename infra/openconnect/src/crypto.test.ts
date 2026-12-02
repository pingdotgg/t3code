import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "node:crypto";

import {
  sha256Base64Url,
  signEd25519Jwt,
  verifyEd25519Jwt,
  verifyJwksJwt,
  verifyPkceS256,
} from "./crypto.ts";

describe("OpenConnect crypto", () => {
  it("verifies fixed-width JOSE signatures beginning with a DER sequence marker", async () => {
    const payload = { iss: "issuer", aud: "client", exp: 200 };
    const header = Buffer.from(JSON.stringify({ alg: "ES256", kid: "test" })).toString("base64url");
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const signature =
      "MDFUux3PWhrj-nlOL83pgO7FL17-5bNzx8ueJcJnzmO_qVHF1SXs-p1rIkpeoxp-pUj90Wj1zAa_edM-rSsx0A";
    const jwk = {
      kty: "EC",
      crv: "P-256",
      x: "dI-IUYYEL_g8OURsM7xpmn_AEp-b3BJ68Ox8KutAE6M",
      y: "RGu1Mfm7noNB2MP-nTnGK0BGFAatyAvpWB1tSveMmLg",
      kid: "test",
      alg: "ES256",
      use: "sig",
    };
    const verification = {
      token: [header, body, signature].join("."),
      expectedIssuer: "issuer",
      expectedAudience: "client",
      nowEpochSeconds: 100,
    };

    expect(await verifyJwksJwt({ ...verification, jwks: { keys: [jwk] } })).toEqual(payload);
    expect(
      await verifyJwksJwt({ ...verification, jwks: { keys: [{ ...jwk, use: "enc" }] } }),
    ).toBeNull();
  });

  it("bounds PEM input while accepting the relay's normal Ed25519 key format", async () => {
    const key = NodeCrypto.generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const payload = { exp: 200 };
    const token = await signEd25519Jwt({
      privateKeyPem: key.privateKey,
      typ: "t3-env-link+jwt",
      payload,
    });
    const verify = { token, expectedTyp: "t3-env-link+jwt", nowEpochSeconds: 100 };

    expect(await verifyEd25519Jwt({ ...verify, publicKeyPem: key.publicKey })).toEqual(payload);
    expect(
      await verifyEd25519Jwt({ ...verify, publicKeyPem: key.publicKey.padEnd(257) }),
    ).toBeNull();
  });

  it("rejects an invalid not-before claim in a signed JWT", async () => {
    const key = NodeCrypto.generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const token = await signEd25519Jwt({
      privateKeyPem: key.privateKey,
      typ: "t3-env-link+jwt",
      payload: { exp: 200, nbf: "200" },
    });

    expect(
      await verifyEd25519Jwt({
        publicKeyPem: key.publicKey,
        token,
        expectedTyp: "t3-env-link+jwt",
        nowEpochSeconds: 100,
      }),
    ).toBeNull();
  });

  it("enforces the PKCE verifier alphabet", async () => {
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
    expect(await verifyPkceS256(verifier, challenge)).toBe(true);
    const invalid = verifier + "\n";
    expect(await verifyPkceS256(invalid, await sha256Base64Url(invalid))).toBe(false);
  });
});
