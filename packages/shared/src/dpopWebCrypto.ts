import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  DPOP_MAX_CLOCK_SKEW_SECONDS,
  type DpopVerificationResult,
  normalizeDpopHtu,
} from "./dpop.ts";
import { DpopPublicJwk as DpopPublicJwkSchema, type DpopPublicJwk } from "./dpopCommon.ts";
import { stableStringify } from "./relaySigning.ts";

const DPOP_TYP = "dpop+jwt";
const DPOP_ALG = "ES256";
const MAX_CACHED_KEYS = 512;

const DpopJwtHeaderPublicJwk = Schema.Struct({
  ...DpopPublicJwkSchema.fields,
  d: Schema.optionalKey(Schema.Never),
});

const DpopJwtHeaderJson = Schema.fromJsonString(
  Schema.Struct({
    typ: Schema.Literal(DPOP_TYP),
    alg: Schema.Literal(DPOP_ALG),
    jwk: DpopJwtHeaderPublicJwk,
  }),
);
const decodeDpopJwtHeaderJson = Schema.decodeUnknownOption(DpopJwtHeaderJson);

const DpopJwtPayloadJson = Schema.fromJsonString(
  Schema.Struct({
    htm: Schema.String.check(Schema.isNonEmpty()),
    htu: Schema.String.check(Schema.isNonEmpty()),
    jti: Schema.String.check(Schema.isNonEmpty()),
    iat: Schema.Int,
    ath: Schema.optionalKey(Schema.String),
  }),
);
const decodeDpopJwtPayloadJson = Schema.decodeUnknownOption(DpopJwtPayloadJson);

const keyCache = new Map<string, CryptoKey>();
const textEncoder = new TextEncoder();

function base64UrlToBytes(value: string): Uint8Array {
  return Result.getOrThrow(Base64Url.decode(value));
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

async function sha256Base64Url(input: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    toArrayBuffer(textEncoder.encode(input)),
  );
  return Base64Url.encode(new Uint8Array(digest));
}

export async function computeDpopJwkThumbprintWebCrypto(jwk: DpopPublicJwk): Promise<string> {
  return sha256Base64Url(
    stableStringify({
      crv: jwk.crv,
      kty: jwk.kty,
      x: jwk.x,
      y: jwk.y,
    }),
  );
}

export async function computeDpopAccessTokenHashWebCrypto(accessToken: string): Promise<string> {
  return sha256Base64Url(accessToken);
}

async function importCachedP256Key(thumbprint: string, jwk: DpopPublicJwk): Promise<CryptoKey> {
  const existing = keyCache.get(thumbprint);
  if (existing !== undefined) {
    keyCache.delete(thumbprint);
    keyCache.set(thumbprint, existing);
    return existing;
  }
  const x = base64UrlToBytes(jwk.x);
  const y = base64UrlToBytes(jwk.y);
  if (x.length !== 32 || y.length !== 32) {
    throw new Error("Invalid P-256 public key coordinate length.");
  }
  const imported = await globalThis.crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, ext: true },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
  if (keyCache.size >= MAX_CACHED_KEYS) {
    const oldest = keyCache.keys().next().value;
    if (oldest !== undefined) keyCache.delete(oldest);
  }
  keyCache.set(thumbprint, imported);
  return imported;
}

export function clearDpopWebCryptoKeyCache(): void {
  keyCache.clear();
}

/**
 * Native WebCrypto P-256 DPoP verification for Cloudflare Workers / browsers.
 * Avoids pure-JS elliptic curve overhead on 10ms Free-tier CPU budgets.
 */
export async function verifyDpopProofWebCrypto(input: {
  readonly proof: string | null | undefined;
  readonly method: string;
  readonly url: string;
  readonly nowEpochSeconds: number;
  readonly expectedThumbprint?: string;
  readonly expectedAccessToken?: string;
  readonly maxAgeSeconds?: number;
}): Promise<DpopVerificationResult> {
  if (!input.proof?.trim()) {
    return { ok: false, code: "missing_proof", reason: "Missing DPoP proof." };
  }
  const parts = input.proof.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    return { ok: false, code: "malformed_proof", reason: "Invalid DPoP compact JWT." };
  }

  try {
    const header = decodeDpopJwtHeaderJson(Result.getOrThrow(Base64Url.decodeString(parts[0])));
    const payload = decodeDpopJwtPayloadJson(Result.getOrThrow(Base64Url.decodeString(parts[1])));
    if (Option.isNone(header)) {
      return { ok: false, code: "malformed_proof", reason: "Invalid DPoP JWT header." };
    }
    if (Option.isNone(payload)) {
      return { ok: false, code: "malformed_proof", reason: "Invalid DPoP JWT payload." };
    }

    const thumbprint = await computeDpopJwkThumbprintWebCrypto(header.value.jwk);
    if (input.expectedThumbprint && thumbprint !== input.expectedThumbprint) {
      return { ok: false, code: "key_mismatch", reason: "DPoP key thumbprint mismatch." };
    }
    if (payload.value.htm.toUpperCase() !== input.method.toUpperCase()) {
      return { ok: false, code: "method_mismatch", reason: "DPoP method mismatch." };
    }
    const normalizedHtu = normalizeDpopHtu(input.url);
    if (normalizedHtu === null || payload.value.htu !== normalizedHtu) {
      return { ok: false, code: "url_mismatch", reason: "DPoP URL mismatch." };
    }
    if (input.expectedAccessToken) {
      const expectedAth = await computeDpopAccessTokenHashWebCrypto(input.expectedAccessToken);
      if (payload.value.ath !== expectedAth) {
        return {
          ok: false,
          code: "access_token_hash_mismatch",
          reason: "DPoP access token hash mismatch.",
        };
      }
    }

    const signature = base64UrlToBytes(parts[2]);
    if (signature.length !== 64) {
      return { ok: false, code: "invalid_signature", reason: "Invalid DPoP signature." };
    }
    const verifyKey = await importCachedP256Key(thumbprint, header.value.jwk);
    const verified = await globalThis.crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      verifyKey,
      toArrayBuffer(signature),
      toArrayBuffer(textEncoder.encode(`${parts[0]}.${parts[1]}`)),
    );
    if (!verified) {
      return { ok: false, code: "invalid_signature", reason: "Invalid DPoP signature." };
    }

    const maxAgeSeconds = input.maxAgeSeconds ?? DPOP_MAX_CLOCK_SKEW_SECONDS;
    if (Math.abs(input.nowEpochSeconds - payload.value.iat) > maxAgeSeconds) {
      return {
        ok: false,
        code: "time_window",
        reason: "DPoP proof is outside the allowed time window.",
      };
    }

    return {
      ok: true,
      thumbprint,
      jti: payload.value.jti,
      iat: payload.value.iat,
    };
  } catch {
    return { ok: false, code: "invalid_proof", reason: "Invalid DPoP proof." };
  }
}
