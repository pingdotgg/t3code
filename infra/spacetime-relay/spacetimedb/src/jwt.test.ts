import * as NodeCrypto from "node:crypto";

import { describe, expect, it } from "vite-plus/test";

import { base64Decode, base64Url, ecPrivateKey, es256Jwt, rs256Jwt, rsaPrivateKey } from "./jwt.ts";
import { pem } from "./testKit.ts";

const bigint = (base64url: string | undefined) =>
  BigInt(`0x${Buffer.from(base64url!, "base64url").toString("hex")}`);

const verify = (jwt: string, key: NodeCrypto.KeyObject) => {
  const [header, claims, signature] = jwt.split(".");
  return NodeCrypto.verify(
    "sha256",
    Buffer.from(`${header}.${claims}`),
    { key, dsaEncoding: "ieee-p1363" },
    Buffer.from(signature!, "base64url"),
  );
};

const ec = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const rsa = NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const p384 = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-384" });

describe("base64", () => {
  it("matches Node for every tail length", () => {
    for (let length = 0; length < 40; length++) {
      const bytes = NodeCrypto.randomBytes(length);
      expect(base64Url(bytes)).toBe(bytes.toString("base64url"));
      expect(Buffer.from(base64Decode(bytes.toString("base64")))).toEqual(bytes);
    }
    expect(base64Url("héllo 🚀")).toBe(Buffer.from("héllo 🚀").toString("base64url"));
  });

  it("rejects characters outside the alphabet", () => {
    expect(() => base64Decode("ab$d")).toThrow();
  });
});

describe("ES256", () => {
  it("signs a JWT that Node verifies, the same way every time", () => {
    const jwt = es256Jwt({ alg: "ES256", kid: "KEY" }, { iss: "TEAM", iat: 1 }, pem(ec.privateKey));
    const [header, claims, signature] = jwt.split(".");
    expect(JSON.parse(Buffer.from(header!, "base64url").toString())).toEqual({
      alg: "ES256",
      kid: "KEY",
    });
    expect(JSON.parse(Buffer.from(claims!, "base64url").toString())).toEqual({
      iss: "TEAM",
      iat: 1,
    });
    expect(Buffer.from(signature!, "base64url")).toHaveLength(64);
    expect(verify(jwt, ec.publicKey)).toBe(true);
    expect(
      verify(jwt, NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey),
    ).toBe(false);
    expect(
      es256Jwt({ alg: "ES256", kid: "KEY" }, { iss: "TEAM", iat: 1 }, pem(ec.privateKey)),
    ).toBe(jwt);
  });

  it("reads the private scalar, including from a key with escaped newlines", () => {
    const d = Buffer.from(ec.privateKey.export({ format: "jwk" }).d!, "base64url");
    expect(Buffer.from(ecPrivateKey(pem(ec.privateKey)))).toEqual(d);
    expect(Buffer.from(ecPrivateKey(pem(ec.privateKey).replace(/\n/g, "\\n")))).toEqual(d);
  });

  it("rejects keys that are not P-256", () => {
    expect(() => ecPrivateKey(pem(p384.privateKey))).toThrow();
    expect(() => ecPrivateKey(pem(rsa.privateKey))).toThrow();
    expect(() => ecPrivateKey("not a key")).toThrow();
  });
});

describe("RS256", () => {
  it("signs the same bytes as Node, including signatures with a leading zero", () => {
    // PKCS#1 v1.5 is deterministic. Find claims whose signature starts with a
    // zero byte, which must still be padded to the modulus length.
    let iat = 0;
    const input = (claims: object) =>
      `${base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64Url(JSON.stringify(claims))}`;
    while (NodeCrypto.sign("sha256", Buffer.from(input({ iat })), rsa.privateKey)[0] !== 0) iat++;
    for (const claims of [{ iss: "svc@example.com", iat: 1 }, { iat }]) {
      const jwt = rs256Jwt({ alg: "RS256", typ: "JWT" }, claims, pem(rsa.privateKey));
      const expected = NodeCrypto.sign("sha256", Buffer.from(input(claims)), rsa.privateKey);
      expect(jwt).toBe(`${input(claims)}.${expected.toString("base64url")}`);
      expect(verify(jwt, rsa.publicKey)).toBe(true);
    }
  });

  it("reads the modulus and private exponent", () => {
    const jwk = rsa.privateKey.export({ format: "jwk" });
    expect(rsaPrivateKey(pem(rsa.privateKey))).toEqual({ n: bigint(jwk.n), d: bigint(jwk.d) });
  });

  it("rejects keys that are not RSA", () => {
    expect(() => rsaPrivateKey(pem(ec.privateKey))).toThrow();
    expect(() =>
      rsaPrivateKey("-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----"),
    ).toThrow();
  });
});
