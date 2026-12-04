// Signs the JWTs push providers want: APNs provider tokens (ES256) and Google
// OAuth assertions (RS256). The module runtime has no WebCrypto, node:crypto,
// or atob/btoa, so keys are read from their PKCS#8 PEM here.
import { p256 } from "@noble/curves/nist";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils";

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64URL = BASE64.slice(0, 62) + "-_";
const encoder = new TextEncoder();

export function base64Url(input: Uint8Array | string) {
  const bytes = typeof input === "string" ? encoder.encode(input) : input;
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    const quad = [18, 12, 6, 0].map((shift) => BASE64URL[(n >> shift) & 63]).join("");
    out += quad.slice(0, Math.min(bytes.length - i, 3) + 1);
  }
  return out;
}

/** Standard, padded base64. */
export function base64(bytes: Uint8Array) {
  const text = base64Url(bytes).replace(/-/g, "+").replace(/_/g, "/");
  return text + "=".repeat((4 - (text.length % 4)) % 4);
}

export function base64Decode(text: string) {
  const clean = text.replace(/[\s=]/g, "");
  const out = new Uint8Array(Math.floor((clean.length * 6) / 8));
  let value = 0;
  let bits = 0;
  let length = 0;
  for (const char of clean) {
    const index = BASE64.indexOf(char);
    if (index < 0) throw new Error("invalid base64");
    value = ((value << 6) | index) & 0x3fff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[length++] = (value >> bits) & 0xff;
    }
  }
  return out;
}

type DerElement = { tag: number; start: number; end: number };

function derAt(bytes: Uint8Array, offset: number): DerElement {
  const tag = bytes[offset];
  let length = bytes[offset + 1];
  let start = offset + 2;
  if (length !== undefined && length & 0x80) {
    const count = length & 0x7f;
    length = 0;
    for (let i = 0; i < count; i++) length = length * 256 + (bytes[start++] ?? NaN);
  }
  if (tag === undefined || length === undefined || !(start + length <= bytes.length)) {
    throw new Error("invalid DER");
  }
  return { tag, start, end: start + length };
}

function derChildren(bytes: Uint8Array, parent: DerElement) {
  const children: DerElement[] = [];
  for (let offset = parent.start; offset < parent.end;) {
    const child = derAt(bytes, offset);
    children.push(child);
    offset = child.end;
  }
  return children;
}

const hexOf = (bytes: Uint8Array, element: DerElement | undefined) =>
  element ? bytesToHex(bytes.subarray(element.start, element.end)) : "";

// PKCS#8 PrivateKeyInfo: SEQUENCE { version, SEQUENCE { algorithm OID, params },
// OCTET STRING { algorithm-specific private key } }.
function pkcs8(pem: string, algorithmOid: string, paramsOid: string | null) {
  const bytes = base64Decode(pem.replace(/-----[^-]+-----|\\n/g, ""));
  const [, algorithm, key] = derChildren(bytes, derAt(bytes, 0));
  const [oid, params] = algorithm ? derChildren(bytes, algorithm) : [];
  if (
    hexOf(bytes, oid) !== algorithmOid ||
    (paramsOid !== null && hexOf(bytes, params) !== paramsOid) ||
    key?.tag !== 0x04
  ) {
    throw new Error("unexpected private key type");
  }
  const inner = bytes.subarray(key.start, key.end);
  return { bytes: inner, fields: derChildren(inner, derAt(inner, 0)) };
}

/** The P-256 scalar of an APNs .p8 key (id-ecPublicKey, prime256v1). */
export function ecPrivateKey(pem: string) {
  const { bytes, fields } = pkcs8(pem, "2a8648ce3d0201", "2a8648ce3d030107");
  // ECPrivateKey: SEQUENCE { version, OCTET STRING d, ... }
  const d = fields[1];
  if (d?.tag !== 0x04 || d.end - d.start !== 32) throw new Error("invalid P-256 key");
  return bytes.slice(d.start, d.end);
}

/** Modulus and private exponent of a PKCS#8 rsaEncryption key. */
export function rsaPrivateKey(pem: string) {
  const { bytes, fields } = pkcs8(pem, "2a864886f70d010101", null);
  // RSAPrivateKey: SEQUENCE { version, n, e, d, p, q, dp, dq, qinv }
  const [n, d] = [fields[1], fields[3]].map((field) => BigInt(`0x${hexOf(bytes, field) || "0"}`));
  if (!n || !d || fields.length < 9) throw new Error("invalid RSA key");
  return { n, d };
}

function modPow(base: bigint, exponent: bigint, modulus: bigint) {
  let result = 1n;
  for (base %= modulus; exponent > 0n; exponent >>= 1n) {
    if (exponent & 1n) result = (result * base) % modulus;
    base = (base * base) % modulus;
  }
  return result;
}

const signingInput = (header: object, claims: object) =>
  `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(claims))}`;

/**
 * ES256 with RFC 6979 nonces: the same key, header and claims always give the
 * same token, so every module instance presents APNs one provider token.
 */
export function es256Jwt(header: object, claims: object, pem: string) {
  const input = signingInput(header, claims);
  const signature = p256.sign(sha256(encoder.encode(input)), ecPrivateKey(pem), {
    prehash: false,
  });
  return `${input}.${base64Url(signature.toCompactRawBytes())}`;
}

const SHA256_DIGEST_INFO = "3031300d060960864801650304020105000420";

/**
 * RS256 (RSASSA-PKCS1-v1_5 with SHA-256). Not constant-time; it only runs when
 * the cached OAuth access token expires.
 */
export function rs256Jwt(header: object, claims: object, pem: string) {
  const input = signingInput(header, claims);
  const { n, d } = rsaPrivateKey(pem);
  const size = (n.toString(16).length + 1) >> 1;
  const digest = SHA256_DIGEST_INFO + bytesToHex(sha256(encoder.encode(input)));
  const padding = size - 3 - digest.length / 2;
  if (padding < 8) throw new Error("RSA key is too small");
  const encoded = BigInt(`0x0001${"ff".repeat(padding)}00${digest}`);
  const signature = modPow(encoded, d, n)
    .toString(16)
    .padStart(size * 2, "0");
  return `${input}.${base64Url(hexToBytes(signature))}`;
}
