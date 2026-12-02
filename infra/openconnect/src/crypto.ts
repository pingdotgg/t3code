import * as Base64Url from "effect/encoding/Base64Url";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function pemToDer(pem: string): Uint8Array {
  const b64 = pem
    .replace(/\\n/g, "\n")
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");
  const bin = globalThis.atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function randomBase64Url(bytes = 32): string {
  return Base64Url.encode(globalThis.crypto.getRandomValues(new Uint8Array(bytes)));
}

export function randomHex(bytes = 16): string {
  const buf = globalThis.crypto.getRandomValues(new Uint8Array(bytes));
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function randomUserCode(): string {
  // RFC 8628 readable uppercase alphabet (omits ambiguous 0/O/1/I/L)
  const alphabet = "BCDFGHJKLMNPQRSTVWXZ23456789";
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(8));
  let raw = "";
  for (let i = 0; i < 8; i++) {
    raw += alphabet[bytes[i]! % alphabet.length];
  }
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

export function generateRecoveryCodes(count = 8): ReadonlyArray<string> {
  const codes: Array<string> = [];
  for (let i = 0; i < count; i++) {
    const hex = randomHex(5).toUpperCase();
    codes.push(`${hex.slice(0, 5)}-${hex.slice(5, 10)}`);
  }
  return codes;
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(
    await globalThis.crypto.subtle.digest("SHA-256", toArrayBuffer(textEncoder.encode(value))),
  );
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256Base64Url(value: string): Promise<string> {
  const digest = new Uint8Array(
    await globalThis.crypto.subtle.digest("SHA-256", toArrayBuffer(textEncoder.encode(value))),
  );
  return Base64Url.encode(digest);
}

export function timingSafeEqual(a: string, b: string): boolean {
  const ba = textEncoder.encode(a);
  const bb = textEncoder.encode(b);
  if (ba.byteLength !== bb.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < ba.byteLength; i++) {
    diff |= ba[i]! ^ bb[i]!;
  }
  return diff === 0;
}

export async function verifyPkceS256(
  verifier: string,
  expectedChallenge: string,
): Promise<boolean> {
  if (verifier.length < 43 || verifier.length > 128 || /[^A-Za-z0-9._~-]/.test(verifier)) {
    return false;
  }
  const computed = await sha256Base64Url(verifier);
  return timingSafeEqual(computed, expectedChallenge);
}

const importedPrivateKeyCache = new Map<string, CryptoKey>();
let lastImportedPublicKey: { readonly pem: string; readonly key: CryptoKey } | undefined;

async function importEd25519Private(pem: string): Promise<CryptoKey> {
  const cached = importedPrivateKeyCache.get(pem);
  if (cached) return cached;
  const key = await globalThis.crypto.subtle.importKey(
    "pkcs8",
    toArrayBuffer(pemToDer(pem)),
    { name: "Ed25519" },
    false,
    ["sign"],
  );
  importedPrivateKeyCache.set(pem, key);
  return key;
}

async function importEd25519Public(pem: string): Promise<CryptoKey> {
  // Environment link proofs can supply their own keys. Bound both import size and retention.
  if (typeof pem !== "string" || pem.length > 256) throw new Error("Invalid Ed25519 public key");
  if (lastImportedPublicKey?.pem === pem) return lastImportedPublicKey.key;
  const key = await globalThis.crypto.subtle.importKey(
    "spki",
    toArrayBuffer(pemToDer(pem)),
    { name: "Ed25519" },
    true,
    ["verify"],
  );
  lastImportedPublicKey = { pem, key };
  return key;
}

export async function signEd25519Jwt(input: {
  readonly privateKeyPem: string;
  readonly typ: string;
  readonly kid?: string;
  readonly payload: Readonly<Record<string, unknown>>;
}): Promise<string> {
  const header = Base64Url.encode(
    textEncoder.encode(
      JSON.stringify({
        alg: "EdDSA",
        typ: input.typ,
        ...(input.kid ? { kid: input.kid } : {}),
      }),
    ),
  );
  const body = Base64Url.encode(textEncoder.encode(JSON.stringify(input.payload)));
  const signingInput = `${header}.${body}`;
  const key = await importEd25519Private(input.privateKeyPem);
  const sig = new Uint8Array(
    await globalThis.crypto.subtle.sign(
      { name: "Ed25519" },
      key,
      toArrayBuffer(textEncoder.encode(signingInput)),
    ),
  );
  return `${signingInput}.${Base64Url.encode(sig)}`;
}

export async function verifyEd25519Jwt<T extends Record<string, unknown>>(input: {
  readonly publicKeyPem: string;
  readonly token: string;
  readonly expectedTyp?: string;
  readonly expectedIssuer?: string;
  readonly expectedAudience?: string;
  readonly nowEpochSeconds?: number;
  readonly clockToleranceSeconds?: number;
}): Promise<T | null> {
  if (typeof input.token !== "string") return null;
  const parts = input.token.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return null;
  try {
    const headerDecoded = Base64Url.decodeString(parts[0]);
    const payloadDecoded = Base64Url.decodeString(parts[1]);
    const sigDecoded = Base64Url.decode(parts[2]);
    if (
      headerDecoded._tag !== "Success" ||
      payloadDecoded._tag !== "Success" ||
      sigDecoded._tag !== "Success"
    ) {
      return null;
    }
    const header = JSON.parse(headerDecoded.success) as {
      readonly alg?: unknown;
      readonly typ?: unknown;
      readonly crit?: unknown;
      readonly b64?: unknown;
    };
    if (header.alg !== "EdDSA" || header.crit !== undefined || header.b64 !== undefined)
      return null;
    if (input.expectedTyp && header.typ !== input.expectedTyp) return null;

    const key = await importEd25519Public(input.publicKeyPem);
    const ok = await globalThis.crypto.subtle.verify(
      { name: "Ed25519" },
      key,
      toArrayBuffer(sigDecoded.success),
      toArrayBuffer(textEncoder.encode(`${parts[0]}.${parts[1]}`)),
    );
    if (!ok) return null;

    const payload = JSON.parse(payloadDecoded.success) as T & {
      readonly iss?: unknown;
      readonly aud?: unknown;
      readonly exp?: unknown;
      readonly nbf?: unknown;
    };
    const now = input.nowEpochSeconds ?? Math.floor(Date.now() / 1_000);
    const skew = input.clockToleranceSeconds ?? 60;
    if (
      typeof payload.exp !== "number" ||
      !Number.isFinite(payload.exp) ||
      payload.exp + skew <= now
    ) {
      return null;
    }
    if (
      payload.nbf !== undefined &&
      (typeof payload.nbf !== "number" || !Number.isFinite(payload.nbf) || payload.nbf - skew > now)
    ) {
      return null;
    }
    if (input.expectedIssuer && payload.iss !== input.expectedIssuer) return null;
    if (input.expectedAudience) {
      const aud = payload.aud;
      const matches =
        aud === input.expectedAudience ||
        (Array.isArray(aud) && aud.includes(input.expectedAudience));
      if (!matches) return null;
    }
    return payload;
  } catch {
    return null;
  }
}

export async function exportEd25519Jwks(publicKeyPem: string, kid = "openconnect-1") {
  const key = await importEd25519Public(publicKeyPem);
  const jwk = await globalThis.crypto.subtle.exportKey("jwk", key);
  return {
    keys: [
      {
        ...jwk,
        kid,
        alg: "EdDSA",
        use: "sig",
      },
    ],
  };
}

export async function verifyEd25519Signature(input: {
  readonly publicKeyPem: string;
  readonly message: string | Uint8Array;
  readonly signatureBase64Url: string;
}): Promise<boolean> {
  const sig = Base64Url.decode(input.signatureBase64Url);
  if (sig._tag !== "Success") return false;
  const key = await importEd25519Public(input.publicKeyPem);
  const bytes =
    typeof input.message === "string" ? textEncoder.encode(input.message) : input.message;
  return globalThis.crypto.subtle.verify(
    { name: "Ed25519" },
    key,
    toArrayBuffer(sig.success),
    toArrayBuffer(bytes),
  );
}

export function decodeJwtUnverifiedPayload<T>(token: unknown): T | null {
  if (typeof token !== "string") return null;
  const part = token.split(".")[1];
  if (!part) return null;
  const decoded = Base64Url.decodeString(part);
  if (decoded._tag !== "Success") return null;
  try {
    return JSON.parse(decoded.success) as T;
  } catch {
    return null;
  }
}

export function utf8Decode(bytes: Uint8Array): string {
  return textDecoder.decode(bytes);
}

function parseDerPositiveInt32(
  buf: Uint8Array,
  offset: number,
): { readonly bytes: Uint8Array; readonly nextOffset: number } | null {
  if (offset + 2 > buf.byteLength || buf[offset] !== 0x02) return null;
  const len = buf[offset + 1]!;
  if (len === 0 || len >= 0x80 || offset + 2 + len > buf.byteLength) return null;
  const raw = buf.subarray(offset + 2, offset + 2 + len);
  if ((raw[0]! & 0x80) !== 0) return null;
  if (len > 1 && raw[0] === 0x00 && (raw[1]! & 0x80) === 0) return null;
  const stripped = raw[0] === 0x00 ? raw.subarray(1) : raw;
  if (stripped.byteLength === 0 || stripped.byteLength > 32) return null;
  const padded = new Uint8Array(32);
  padded.set(stripped, 32 - stripped.byteLength);
  return { bytes: padded, nextOffset: offset + 2 + len };
}

/**
 * Converts a strict ASN.1 DER ECDSA P-256 signature (`SEQUENCE { r, s }`) into a 64-byte IEEE
 * P1363 `r || s` signature expected by WebCrypto `ECDSA P-256`, passing through raw 64-byte signatures.
 */
export function derEcdsaToP1363(signature: Uint8Array): Uint8Array | null {
  if (signature.byteLength === 64 && signature[0] !== 0x30) {
    return signature;
  }
  if (signature.byteLength < 8 || signature[0] !== 0x30) return null;
  const seqLen = signature[1]!;
  if (seqLen >= 0x80 || 2 + seqLen !== signature.byteLength) return null;
  const r = parseDerPositiveInt32(signature, 2);
  if (!r) return null;
  const s = parseDerPositiveInt32(signature, r.nextOffset);
  if (!s || s.nextOffset !== signature.byteLength) return null;
  const out = new Uint8Array(64);
  out.set(r.bytes, 0);
  out.set(s.bytes, 32);
  return out;
}

export async function signEs256Jwt(input: {
  readonly privateKeyPem: string;
  readonly kid: string;
  readonly payload: Readonly<Record<string, unknown>>;
}): Promise<string> {
  const header = Base64Url.encode(
    textEncoder.encode(JSON.stringify({ alg: "ES256", kid: input.kid })),
  );
  const body = Base64Url.encode(textEncoder.encode(JSON.stringify(input.payload)));
  const signingInput = `${header}.${body}`;
  const key = await globalThis.crypto.subtle.importKey(
    "pkcs8",
    toArrayBuffer(pemToDer(input.privateKeyPem)),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(
    await globalThis.crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      toArrayBuffer(textEncoder.encode(signingInput)),
    ),
  );
  return `${signingInput}.${Base64Url.encode(sig)}`;
}

export async function verifyJwksJwt<T extends Record<string, unknown>>(input: {
  readonly token: string;
  readonly jwks: {
    readonly keys: ReadonlyArray<JsonWebKey & { readonly kid?: string; readonly alg?: string }>;
  };
  readonly expectedIssuer: string;
  readonly expectedAudience: string;
  readonly nowEpochSeconds?: number;
  readonly clockToleranceSeconds?: number;
}): Promise<T | null> {
  if (typeof input.token !== "string") return null;
  const parts = input.token.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return null;
  try {
    const headerDecoded = Base64Url.decodeString(parts[0]);
    const payloadDecoded = Base64Url.decodeString(parts[1]);
    const sigDecoded = Base64Url.decode(parts[2]);
    if (
      headerDecoded._tag !== "Success" ||
      payloadDecoded._tag !== "Success" ||
      sigDecoded._tag !== "Success"
    ) {
      return null;
    }
    const header = JSON.parse(headerDecoded.success) as {
      readonly alg?: unknown;
      readonly kid?: unknown;
      readonly crit?: unknown;
      readonly b64?: unknown;
    };
    if (header.crit !== undefined || header.b64 !== undefined) return null;
    const alg = typeof header.alg === "string" ? header.alg : "";
    if (alg !== "RS256" && alg !== "ES256") return null;
    if (alg === "ES256" && sigDecoded.success.byteLength !== 64) return null;
    const candidates =
      typeof header.kid === "string"
        ? input.jwks.keys.filter((k) => k.kid === header.kid)
        : input.jwks.keys;
    const signingInput = toArrayBuffer(textEncoder.encode(`${parts[0]}.${parts[1]}`));
    let verified = false;
    for (const jwk of candidates) {
      if (
        (jwk.alg !== undefined && jwk.alg !== alg) ||
        (jwk.use !== undefined && jwk.use !== "sig")
      ) {
        continue;
      }
      if (alg === "RS256" && jwk.kty === "RSA") {
        const key = await globalThis.crypto.subtle.importKey(
          "jwk",
          jwk,
          { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
          false,
          ["verify"],
        );
        verified = await globalThis.crypto.subtle.verify(
          { name: "RSASSA-PKCS1-v1_5" },
          key,
          toArrayBuffer(sigDecoded.success),
          signingInput,
        );
      } else if (alg === "ES256" && jwk.kty === "EC" && jwk.crv === "P-256") {
        const key = await globalThis.crypto.subtle.importKey(
          "jwk",
          jwk,
          { name: "ECDSA", namedCurve: "P-256" },
          false,
          ["verify"],
        );
        verified = await globalThis.crypto.subtle.verify(
          { name: "ECDSA", hash: "SHA-256" },
          key,
          toArrayBuffer(sigDecoded.success),
          signingInput,
        );
      }
      if (verified) break;
    }
    if (!verified) return null;

    const payload = JSON.parse(payloadDecoded.success) as T & {
      readonly iss?: unknown;
      readonly aud?: unknown;
      readonly exp?: unknown;
      readonly nbf?: unknown;
    };
    const now = input.nowEpochSeconds ?? Math.floor(Date.now() / 1_000);
    const skew = input.clockToleranceSeconds ?? 60;
    if (
      typeof payload.exp !== "number" ||
      !Number.isFinite(payload.exp) ||
      payload.exp + skew <= now
    ) {
      return null;
    }
    if (
      payload.nbf !== undefined &&
      (typeof payload.nbf !== "number" || !Number.isFinite(payload.nbf) || payload.nbf - skew > now)
    ) {
      return null;
    }
    if (payload.iss !== input.expectedIssuer) return null;
    const aud = payload.aud;
    const audMatches =
      aud === input.expectedAudience ||
      (Array.isArray(aud) && aud.includes(input.expectedAudience));
    if (!audMatches) return null;
    return payload;
  } catch {
    return null;
  }
}
