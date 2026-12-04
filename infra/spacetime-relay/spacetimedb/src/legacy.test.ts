import * as NodeCrypto from "node:crypto";

import { describe, expect, it } from "vite-plus/test";

import { claimMessage, identityHexFromClaims, verifyClaim } from "./legacy.ts";

// A machine key as the old T3 server made and stored it: PEM, Ed25519.
const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ed25519", {
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});
const rawPublicKeyHex = Buffer.from(
  NodeCrypto.createPublicKey(publicKey).export({ format: "jwk" }).x!,
  "base64url",
).toString("hex");
const sign = (identityHex: string) =>
  NodeCrypto.sign(null, Buffer.from(claimMessage(identityHex)), privateKey).toString("hex");

const me = identityHexFromClaims("https://clerk.example.com", "user_1");
const other = identityHexFromClaims("https://clerk.example.com", "user_2");

describe("verifyClaim", () => {
  it("accepts the old key's signature for the caller's identity", () => {
    expect(verifyClaim(rawPublicKeyHex, sign(me), me)).toBe(true);
  });

  it("rejects a proof made for another identity", () => {
    expect(verifyClaim(rawPublicKeyHex, sign(other), me)).toBe(false);
  });

  it("rejects malformed input instead of throwing", () => {
    expect(verifyClaim("zz", sign(me), me)).toBe(false);
    expect(verifyClaim(rawPublicKeyHex, "00", me)).toBe(false);
  });
});

describe("identityHexFromClaims", () => {
  it("is a c200 identity that depends on both issuer and subject", () => {
    expect(me).toMatch(/^c200[0-9a-f]{60}$/);
    expect(me).not.toBe(other);
    expect(identityHexFromClaims("https://other.example.com", "user_1")).not.toBe(me);
  });
});
