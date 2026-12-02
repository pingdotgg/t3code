import type {
  OpenConnectAuthDiscovery,
  OpenConnectOAuthProvider,
  OpenConnectSessionTokenResponse,
  OpenConnectSignupMode,
  OpenConnectUserProfile,
} from "@t3tools/contracts/openconnect";
import { verifyDpopProofWebCrypto } from "@t3tools/shared/dpopWebCrypto";
import { isAllowedOrigin } from "@t3tools/shared/originValidation";
import * as Base64Url from "effect/encoding/Base64Url";

import {
  derEcdsaToP1363,
  exportEd25519Jwks,
  generateRecoveryCodes,
  randomBase64Url,
  randomUserCode,
  sha256Base64Url,
  sha256Hex,
  signEd25519Jwt,
  signEs256Jwt,
  timingSafeEqual,
  verifyEd25519Jwt,
  verifyJwksJwt,
  verifyPkceS256,
} from "../crypto.ts";
import {
  getUserVaultStub,
  indexDbPrimary,
  resolveDoLocationHint,
  type OpenConnectEnv,
} from "../types.ts";

export const SESSION_COOKIE_NAME = "__Host-oc-session";
export const OAUTH_STATE_COOKIE_NAME = "__Host-oc-oauth-state";
export const ACCESS_TOKEN_TYP = "t3-relay-dpop-access+jwt";
export const BEARER_TOKEN_TYP = "openconnect-access+jwt";
export const ACCESS_TOKEN_TTL_SECONDS = 30 * 60;
export const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
const CHALLENGE_TTL_SECONDS = 5 * 60;
const AUTH_CODE_TTL_SECONDS = 5 * 60;
const DEVICE_CODE_TTL_SECONDS = 10 * 60;
const DEVICE_POLL_INTERVAL_SECONDS = 5;
const CODE_CHALLENGE_REGEX = /^[A-Za-z0-9_-]{43,128}$/u;

const DESKTOP_REDIRECT_URIS = new Set([
  "t3code://auth/callback",
  "t3code-dev://auth/callback",
  "mncode://auth/callback",
  "mncode-dev://auth/callback",
]);
const MOBILE_REDIRECT_URIS = new Set([
  ...DESKTOP_REDIRECT_URIS,
  "t3code-preview://auth/callback",
  "mncode-preview://auth/callback",
]);
export const REGISTERED_PUBLIC_CLIENT_IDS = new Set([
  "t3-web",
  "t3-mobile",
  "t3code-desktop",
  "t3-cli",
  "mncode-web",
  "mncode-mobile",
  "mncode-desktop",
  "mncode-cli",
]);
export const MOBILE_CLIENT_IDS = new Set(["t3-mobile", "mncode-mobile", "t3code-mobile"]);

export function isRegisteredPublicClientId(clientId: unknown): clientId is string {
  return typeof clientId === "string" && REGISTERED_PUBLIC_CLIENT_IDS.has(clientId);
}
const SUPPORTED_OAUTH_SCOPES = new Set([
  "openid",
  "profile",
  "email",
  "offline_access",
  "environment:connect",
  "environment:status",
  "mobile:registration",
]);

function resolveDefaultSessionScopes(clientId: string): ReadonlyArray<string> {
  const base = ["openid", "profile", "email", "environment:connect", "environment:status"];
  return MOBILE_CLIENT_IDS.has(clientId) ? [...base, "mobile:registration"] : base;
}

function validateRequestedScopesForClient(
  clientId: string,
  rawScope: string,
): ReadonlyArray<string> | null {
  const scopes = [...new Set(rawScope.split(/\s+/u).filter(Boolean))];
  if (scopes.length === 0) return null;
  for (const scope of scopes) {
    if (!SUPPORTED_OAUTH_SCOPES.has(scope)) return null;
    if (scope === "mobile:registration" && !MOBILE_CLIENT_IDS.has(clientId)) {
      return null;
    }
  }
  return scopes;
}

export interface VerifiedWebAuthnRegistration {
  readonly credentialId: string;
  readonly publicKeyJson: string;
  readonly counter: number;
  readonly transports: ReadonlyArray<string>;
  readonly aaguid: string | null;
}

export interface VerifiedWebAuthnAssertion {
  readonly ok: boolean;
  readonly newCounter: number;
}

export interface WebAuthnVerifier {
  verifyRegistration(input: {
    readonly response: Record<string, unknown>;
    readonly expectedChallenge: string;
    readonly expectedOrigin: string;
    readonly expectedRpId: string;
    readonly requireUserVerification: boolean;
  }): Promise<VerifiedWebAuthnRegistration | null>;
  verifyAssertion(input: {
    readonly response: Record<string, unknown>;
    readonly expectedChallenge: string;
    readonly expectedOrigin: string;
    readonly expectedRpId: string;
    readonly storedPublicKeyJson: string;
    readonly storedCounter: number;
    readonly requireUserVerification: boolean;
  }): Promise<VerifiedWebAuthnAssertion>;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function readCborHeader(
  buf: Uint8Array,
  offset: number,
): { readonly major: number; readonly arg: number; readonly next: number } | null {
  if (offset >= buf.byteLength) return null;
  const initial = buf[offset]!;
  const major = initial >> 5;
  const add = initial & 0x1f;
  if (add < 24) return { major, arg: add, next: offset + 1 };
  if (add === 24 && offset + 2 <= buf.byteLength) {
    return { major, arg: buf[offset + 1]!, next: offset + 2 };
  }
  if (add === 25 && offset + 3 <= buf.byteLength) {
    return { major, arg: (buf[offset + 1]! << 8) | buf[offset + 2]!, next: offset + 3 };
  }
  if (add === 26 && offset + 5 <= buf.byteLength) {
    const val = new DataView(buf.buffer, buf.byteOffset + offset + 1, 4).getUint32(0, false);
    return { major, arg: val, next: offset + 5 };
  }
  return null;
}

function skipCborItem(buf: Uint8Array, offset: number): number | null {
  const hdr = readCborHeader(buf, offset);
  if (!hdr) return null;
  if (hdr.major === 0 || hdr.major === 1 || hdr.major === 7) return hdr.next;
  if (hdr.major === 2 || hdr.major === 3) {
    return hdr.next + hdr.arg <= buf.byteLength ? hdr.next + hdr.arg : null;
  }
  if (hdr.major === 4) {
    let pos = hdr.next;
    for (let i = 0; i < hdr.arg; i++) {
      const nextPos = skipCborItem(buf, pos);
      if (nextPos === null) return null;
      pos = nextPos;
    }
    return pos;
  }
  if (hdr.major === 5) {
    let pos = hdr.next;
    for (let i = 0; i < hdr.arg * 2; i++) {
      const nextPos = skipCborItem(buf, pos);
      if (nextPos === null) return null;
      pos = nextPos;
    }
    return pos;
  }
  if (hdr.major === 6) return skipCborItem(buf, hdr.next);
  return null;
}

function extractAuthDataFromAttestationObject(cbor: Uint8Array): Uint8Array | null {
  const hdr = readCborHeader(cbor, 0);
  if (!hdr || hdr.major !== 5) return null;
  let pos = hdr.next;
  const decoder = new TextDecoder();
  for (let i = 0; i < hdr.arg; i++) {
    const keyHdr = readCborHeader(cbor, pos);
    if (!keyHdr || keyHdr.major !== 3 || keyHdr.next + keyHdr.arg > cbor.byteLength) return null;
    const key = decoder.decode(cbor.subarray(keyHdr.next, keyHdr.next + keyHdr.arg));
    const valPos = keyHdr.next + keyHdr.arg;
    if (key === "authData") {
      const valHdr = readCborHeader(cbor, valPos);
      if (!valHdr || valHdr.major !== 2 || valHdr.next + valHdr.arg > cbor.byteLength) {
        return null;
      }
      return cbor.subarray(valHdr.next, valHdr.next + valHdr.arg);
    }
    const nextPos = skipCborItem(cbor, valPos);
    if (nextPos === null) return null;
    pos = nextPos;
  }
  return null;
}

async function verifyAuthenticatorData(input: {
  readonly authData: Uint8Array;
  readonly expectedRpId: string;
  readonly requireUserVerification: boolean;
}): Promise<{ readonly counter: number; readonly aaguid: string | null } | null> {
  if (input.authData.byteLength < 37) return null;
  const expectedRpHash = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input.expectedRpId)),
  );
  for (let i = 0; i < 32; i++) {
    if (input.authData[i] !== expectedRpHash[i]) return null;
  }
  const flags = input.authData[32]!;
  const userPresent = (flags & 0x01) !== 0;
  const userVerified = (flags & 0x04) !== 0;
  if (!userPresent || (input.requireUserVerification && !userVerified)) {
    return null;
  }
  const counter = new DataView(input.authData.buffer, input.authData.byteOffset + 33, 4).getUint32(
    0,
    false,
  );
  let aaguid: string | null = null;
  if ((flags & 0x40) !== 0 && input.authData.byteLength >= 53) {
    const hex = Array.from(input.authData.subarray(37, 53), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
    aaguid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  }
  return { counter, aaguid };
}

/**
 * Native WebCrypto WebAuthn/FIDO2 verifier (P-256 ES256) compatible with Cloudflare Workers Free
 * 10 ms CPU ceiling. Can be swapped for `@simplewebauthn/server` via `AuthCore` constructor option.
 */
export const defaultWebCryptoWebAuthnVerifier: WebAuthnVerifier = {
  async verifyRegistration(input) {
    try {
      const id = typeof input.response.id === "string" ? input.response.id : "";
      const resp = input.response.response as Record<string, unknown> | undefined;
      if (!id || !resp) return null;
      const clientDataB64 = typeof resp.clientDataJSON === "string" ? resp.clientDataJSON : "";
      const decodedClient = Base64Url.decodeString(clientDataB64);
      if (decodedClient._tag !== "Success") return null;
      const clientData = JSON.parse(decodedClient.success) as {
        readonly type?: string;
        readonly challenge?: string;
        readonly origin?: string;
      };
      if (
        clientData.type !== "webauthn.create" ||
        clientData.challenge !== input.expectedChallenge ||
        clientData.origin !== input.expectedOrigin
      ) {
        return null;
      }

      let authDataBytes: Uint8Array | null = null;
      const rawAuthDataB64 =
        typeof resp.authenticatorData === "string"
          ? resp.authenticatorData
          : typeof resp.authData === "string"
            ? resp.authData
            : "";
      if (rawAuthDataB64) {
        const decodedAuth = Base64Url.decode(rawAuthDataB64);
        if (decodedAuth._tag !== "Success") return null;
        authDataBytes = decodedAuth.success;
      } else if (typeof resp.attestationObject === "string") {
        const decodedAtt = Base64Url.decode(resp.attestationObject);
        if (decodedAtt._tag !== "Success") return null;
        authDataBytes = extractAuthDataFromAttestationObject(decodedAtt.success);
      }
      if (!authDataBytes) return null;
      const verifiedAuthData = await verifyAuthenticatorData({
        authData: authDataBytes,
        expectedRpId: input.expectedRpId,
        requireUserVerification: input.requireUserVerification,
      });
      if (!verifiedAuthData) return null;

      let validatedJwk: JsonWebKey | null = null;
      if (typeof resp.publicKey === "string") {
        if (resp.publicKeyAlgorithm !== undefined && resp.publicKeyAlgorithm !== -7) {
          return null;
        }
        const spki = Base64Url.decode(resp.publicKey);
        if (spki._tag !== "Success") return null;
        const imported = await crypto.subtle.importKey(
          "spki",
          toArrayBuffer(spki.success),
          { name: "ECDSA", namedCurve: "P-256" },
          true,
          ["verify"],
        );
        const exported = await crypto.subtle.exportKey("jwk", imported);
        if (!exported.x || !exported.y) return null;
        validatedJwk = { kty: "EC", crv: "P-256", x: exported.x, y: exported.y };
      } else {
        const publicKeyJwk = resp.publicKeyJwk as JsonWebKey | undefined;
        if (
          !publicKeyJwk ||
          publicKeyJwk.kty !== "EC" ||
          publicKeyJwk.crv !== "P-256" ||
          typeof publicKeyJwk.x !== "string" ||
          typeof publicKeyJwk.y !== "string"
        ) {
          return null;
        }
        const imported = await crypto.subtle.importKey(
          "jwk",
          { kty: "EC", crv: "P-256", x: publicKeyJwk.x, y: publicKeyJwk.y, ext: true },
          { name: "ECDSA", namedCurve: "P-256" },
          true,
          ["verify"],
        );
        const exported = await crypto.subtle.exportKey("jwk", imported);
        if (!exported.x || !exported.y) return null;
        validatedJwk = { kty: "EC", crv: "P-256", x: exported.x, y: exported.y };
      }

      const transports = Array.isArray(resp.transports)
        ? resp.transports.filter((t): t is string => typeof t === "string")
        : [];
      const aaguid = typeof resp.aaguid === "string" ? resp.aaguid : verifiedAuthData.aaguid;
      return {
        credentialId: id,
        publicKeyJson: JSON.stringify(validatedJwk),
        counter: verifiedAuthData.counter,
        transports,
        aaguid,
      };
    } catch {
      return null;
    }
  },
  async verifyAssertion(input) {
    try {
      const resp = input.response.response as Record<string, unknown> | undefined;
      if (!resp) return { ok: false, newCounter: input.storedCounter };
      const clientDataB64 = typeof resp.clientDataJSON === "string" ? resp.clientDataJSON : "";
      const authDataB64 = typeof resp.authenticatorData === "string" ? resp.authenticatorData : "";
      const sigB64 = typeof resp.signature === "string" ? resp.signature : "";
      const decodedClient = Base64Url.decodeString(clientDataB64);
      const clientDataBytes = Base64Url.decode(clientDataB64);
      const authDataBytes = Base64Url.decode(authDataB64);
      const sigBytes = Base64Url.decode(sigB64);
      if (
        decodedClient._tag !== "Success" ||
        clientDataBytes._tag !== "Success" ||
        authDataBytes._tag !== "Success" ||
        sigBytes._tag !== "Success"
      ) {
        return { ok: false, newCounter: input.storedCounter };
      }
      const clientData = JSON.parse(decodedClient.success) as {
        readonly type?: string;
        readonly challenge?: string;
        readonly origin?: string;
      };
      if (
        clientData.type !== "webauthn.get" ||
        clientData.challenge !== input.expectedChallenge ||
        clientData.origin !== input.expectedOrigin
      ) {
        return { ok: false, newCounter: input.storedCounter };
      }
      const verifiedAuthData = await verifyAuthenticatorData({
        authData: authDataBytes.success,
        expectedRpId: input.expectedRpId,
        requireUserVerification: input.requireUserVerification,
      });
      if (!verifiedAuthData) {
        return { ok: false, newCounter: input.storedCounter };
      }
      const counter = verifiedAuthData.counter;
      if ((counter > 0 || input.storedCounter > 0) && counter <= input.storedCounter) {
        return { ok: false, newCounter: input.storedCounter };
      }

      const p1363Sig = derEcdsaToP1363(sigBytes.success);
      if (!p1363Sig) {
        return { ok: false, newCounter: input.storedCounter };
      }

      const clientDataHash = new Uint8Array(
        await crypto.subtle.digest("SHA-256", toArrayBuffer(clientDataBytes.success)),
      );
      const signedData = new Uint8Array(
        authDataBytes.success.byteLength + clientDataHash.byteLength,
      );
      signedData.set(authDataBytes.success, 0);
      signedData.set(clientDataHash, authDataBytes.success.byteLength);

      const jwk = JSON.parse(input.storedPublicKeyJson) as JsonWebKey;
      const key = await crypto.subtle.importKey(
        "jwk",
        jwk,
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["verify"],
      );
      const ok = await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        key,
        toArrayBuffer(p1363Sig),
        signedData.buffer,
      );
      return { ok, newCounter: Math.max(counter, input.storedCounter) };
    } catch {
      return { ok: false, newCounter: input.storedCounter };
    }
  },
};

export interface VerifiedAccessPrincipal {
  readonly userId: string;
  readonly mode: "openconnect_bearer" | "openconnect_dpop";
  readonly token: string;
  readonly scope: ReadonlyArray<string>;
  readonly clientId?: string;
  readonly familyId?: string;
  readonly proofKeyThumbprint?: string;
}

export function parseAuthorizationHeader(
  request: Request,
): { readonly scheme: string; readonly token: string } | null {
  const value = request.headers.get("authorization") ?? "";
  const match = /^(Bearer|DPoP)\s+(.+)$/iu.exec(value);
  if (!match?.[1] || !match[2]) return null;
  return { scheme: match[1], token: match[2].trim() };
}

export type BoundRequestVerificationResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly status: 401 | 403;
      readonly code: string;
      readonly reason: string;
      readonly dpopFailureReason?: string;
    };

export async function checkAccessFamily(
  principal: VerifiedAccessPrincipal,
  vault: DurableObjectStub,
): Promise<BoundRequestVerificationResult> {
  if (!principal.familyId) return { ok: true };
  const check = await vault.fetch(
    `https://vault.internal/internal/refresh/check-family?familyId=${encodeURIComponent(principal.familyId)}`,
  );
  const { active, deleted } = (await check.json()) as {
    readonly active?: boolean;
    readonly deleted?: boolean;
  };
  if (deleted)
    return { ok: false, status: 403, code: "account_deleted", reason: "account_deleted" };
  if (check.ok && active) return { ok: true };
  return { ok: false, status: 401, code: "auth_invalid", reason: "invalid_bearer" };
}

/**
 * Authoritative request binding verifier shared across relay and identity endpoints.
 * Enforces DPoP scheme, proof signature, `ath`, thumbprint match, DO replay consumption, and tombstone state.
 */
export async function verifyBoundRequest(
  request: Request,
  principal: VerifiedAccessPrincipal,
  vault: DurableObjectStub,
): Promise<BoundRequestVerificationResult> {
  const parsed = parseAuthorizationHeader(request);
  if (!parsed) {
    return { ok: false, status: 401, code: "auth_invalid", reason: "invalid_bearer" };
  }
  if (principal.mode === "openconnect_dpop") {
    if (parsed.scheme.toLowerCase() !== "dpop" || !principal.proofKeyThumbprint) {
      return {
        ok: false,
        status: 401,
        code: "auth_invalid",
        reason: "invalid_dpop",
        dpopFailureReason: "missing_proof",
      };
    }
    const verified = await verifyDpopProofWebCrypto({
      proof: request.headers.get("dpop"),
      method: request.method,
      url: request.url,
      nowEpochSeconds: Math.floor(Date.now() / 1_000),
      expectedThumbprint: principal.proofKeyThumbprint,
      expectedAccessToken: principal.token,
    });
    if (!verified.ok) {
      return {
        ok: false,
        status: 401,
        code: "auth_invalid",
        reason: "invalid_dpop",
        dpopFailureReason: verified.code,
      };
    }
    if (verified.thumbprint !== principal.proofKeyThumbprint) {
      return {
        ok: false,
        status: 401,
        code: "auth_invalid",
        reason: "invalid_dpop",
        dpopFailureReason: "key_mismatch",
      };
    }
    const consumeRes = await vault.fetch("https://vault.internal/internal/dpop/consume", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        thumbprint: verified.thumbprint,
        jti: verified.jti,
        expiresAtSeconds: verified.iat + 301,
      }),
    });
    if (consumeRes.status === 403) {
      return {
        ok: false,
        status: 403,
        code: "account_deleted",
        reason: "account_deleted",
      };
    }
    const { consumed } = (await consumeRes.json()) as { readonly consumed: boolean };
    if (!consumeRes.ok || !consumed) {
      return {
        ok: false,
        status: 401,
        code: "auth_invalid",
        reason: "invalid_dpop",
        dpopFailureReason: "replay",
      };
    }
    return checkAccessFamily(principal, vault);
  }

  if (parsed.scheme.toLowerCase() !== "bearer") {
    return { ok: false, status: 401, code: "auth_invalid", reason: "invalid_bearer" };
  }
  if (principal.familyId) return checkAccessFamily(principal, vault);
  const profileRes = await vault.fetch(
    `https://vault.internal/internal/profile/get?userId=${encodeURIComponent(principal.userId)}`,
  );
  const profileData = (await profileRes.json()) as { readonly deleted?: boolean };
  if (profileData.deleted) {
    return { ok: false, status: 403, code: "account_deleted", reason: "account_deleted" };
  }
  return { ok: true };
}

export function parseRefreshTokenUserId(refreshToken: string): string {
  if (!refreshToken.startsWith("ocrt_")) return "";
  const dotIdx = refreshToken.indexOf(".", 5);
  return dotIdx > 5 ? refreshToken.slice(5, dotIdx) : "";
}

export class AuthCore {
  private readonly env: OpenConnectEnv;
  private readonly webAuthn: WebAuthnVerifier;
  private readonly fetchImpl: typeof fetch;

  constructor(
    env: OpenConnectEnv,
    options?: {
      readonly webAuthn?: WebAuthnVerifier;
      readonly fetchImpl?: typeof fetch;
    },
  ) {
    this.env = env;
    this.webAuthn = options?.webAuthn ?? defaultWebCryptoWebAuthnVerifier;
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  get issuer(): string {
    return this.env.OPENCONNECT_RELAY_ORIGIN.replace(/\/+$/u, "");
  }

  get signupMode(): OpenConnectSignupMode {
    return this.env.OPENCONNECT_SIGNUP_MODE ?? "owner_bootstrap_token";
  }

  get allowedAppOrigins(): ReadonlyArray<string> {
    const configured = (this.env.OPENCONNECT_APP_ORIGINS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return [this.issuer, ...configured];
  }

  enabledProviders(): ReadonlyArray<OpenConnectOAuthProvider> {
    const list: Array<OpenConnectOAuthProvider> = [];
    if (this.env.GITHUB_CLIENT_ID && this.env.GITHUB_CLIENT_SECRET) list.push("github");
    if (this.env.GOOGLE_CLIENT_ID && this.env.GOOGLE_CLIENT_SECRET) list.push("google");
    if (this.env.APPLE_CLIENT_ID && this.env.APPLE_PRIVATE_KEY_PEM) list.push("apple");
    // Omit generic "oidc" until configured with dedicated token+userinfo endpoints.
    return list;
  }

  discoveryDocument(): OpenConnectAuthDiscovery {
    return {
      issuer: this.issuer,
      authorization_endpoint: `${this.issuer}/oauth/authorize`,
      token_endpoint: `${this.issuer}/oauth/token`,
      device_authorization_endpoint: `${this.issuer}/oauth/device_authorization`,
      jwks_uri: `${this.issuer}/oauth/jwks.json`,
      userinfo_endpoint: `${this.issuer}/v1/auth/me`,
      grant_types_supported: [
        "authorization_code",
        "refresh_token",
        "urn:ietf:params:oauth:grant-type:device_code",
        "urn:ietf:params:oauth:grant-type:token-exchange",
      ],
      response_types_supported: ["code"],
      code_challenge_methods_supported: ["S256"],
      dpop_signing_alg_values_supported: ["ES256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [
        "openid",
        "profile",
        "email",
        "offline_access",
        "environment:connect",
        "environment:status",
        "mobile:registration",
      ],
      openconnect_version: "2",
      passkeys_enabled: true,
      signup_mode: this.signupMode,
      providers_enabled: [...this.enabledProviders()],
      rp_id: this.env.OPENCONNECT_RP_ID,
      env_domain: this.env.OPENCONNECT_ENV_DOMAIN,
    };
  }

  async jwksDocument() {
    return exportEd25519Jwks(
      this.env.OPENCONNECT_SIGNING_PUBLIC_KEY_PEM,
      this.env.OPENCONNECT_SIGNING_KID ?? "openconnect-1",
    );
  }

  async mintAccessToken(input: {
    readonly userId: string;
    readonly clientId: string;
    readonly scopes: ReadonlyArray<string>;
    readonly dpopThumbprint?: string;
    readonly familyId?: string;
    readonly nowSeconds?: number;
  }): Promise<{
    readonly token: string;
    readonly tokenType: "Bearer" | "DPoP";
    readonly expiresIn: number;
  }> {
    const now = input.nowSeconds ?? Math.floor(Date.now() / 1_000);
    const exp = now + ACCESS_TOKEN_TTL_SECONDS;
    const isDpop = Boolean(input.dpopThumbprint);
    const token = await signEd25519Jwt({
      privateKeyPem: this.env.OPENCONNECT_SIGNING_PRIVATE_KEY_PEM,
      typ: isDpop ? ACCESS_TOKEN_TYP : BEARER_TOKEN_TYP,
      kid: this.env.OPENCONNECT_SIGNING_KID ?? "openconnect-1",
      payload: {
        iss: this.issuer,
        aud: this.issuer,
        sub: input.userId,
        jti: randomBase64Url(16),
        iat: now,
        exp,
        client_id: input.clientId,
        ...(input.familyId ? { fam: input.familyId } : {}),
        scope: input.scopes.join(" "),
        ...(input.dpopThumbprint ? { cnf: { jkt: input.dpopThumbprint } } : {}),
      },
    });
    return {
      token,
      tokenType: isDpop ? "DPoP" : "Bearer",
      expiresIn: ACCESS_TOKEN_TTL_SECONDS,
    };
  }

  async verifyAccessToken(token: string): Promise<VerifiedAccessPrincipal | null> {
    // Try DPoP-bound access token first, then standard Bearer token
    const dpopClaims = await verifyEd25519Jwt<{
      readonly sub: string;
      readonly scope?: string;
      readonly client_id?: string;
      readonly fam?: string;
      readonly cnf?: { readonly jkt?: string };
    }>({
      publicKeyPem: this.env.OPENCONNECT_SIGNING_PUBLIC_KEY_PEM,
      token,
      expectedTyp: ACCESS_TOKEN_TYP,
      expectedIssuer: this.issuer,
      expectedAudience: this.issuer,
    });
    if (
      dpopClaims &&
      typeof dpopClaims.sub === "string" &&
      typeof dpopClaims.cnf?.jkt === "string"
    ) {
      return {
        userId: dpopClaims.sub,
        mode: "openconnect_dpop",
        token,
        scope: (dpopClaims.scope ?? "").split(/\s+/u).filter(Boolean),
        ...(typeof dpopClaims.fam === "string" ? { familyId: dpopClaims.fam } : {}),
        ...(typeof dpopClaims.client_id === "string" ? { clientId: dpopClaims.client_id } : {}),
        proofKeyThumbprint: dpopClaims.cnf.jkt,
      };
    }

    const bearerClaims = await verifyEd25519Jwt<{
      readonly sub: string;
      readonly scope?: string;
      readonly client_id?: string;
      readonly fam?: string;
    }>({
      publicKeyPem: this.env.OPENCONNECT_SIGNING_PUBLIC_KEY_PEM,
      token,
      expectedTyp: BEARER_TOKEN_TYP,
      expectedIssuer: this.issuer,
      expectedAudience: this.issuer,
    });
    if (bearerClaims && typeof bearerClaims.sub === "string") {
      return {
        userId: bearerClaims.sub,
        mode: "openconnect_bearer",
        token,
        scope: (bearerClaims.scope ?? "").split(/\s+/u).filter(Boolean),
        ...(typeof bearerClaims.fam === "string" ? { familyId: bearerClaims.fam } : {}),
        ...(typeof bearerClaims.client_id === "string" ? { clientId: bearerClaims.client_id } : {}),
      };
    }
    return null;
  }

  async issueSessionBundle(input: {
    readonly userId: string;
    readonly clientId: string;
    readonly scopes: ReadonlyArray<string>;
    readonly dpopThumbprint?: string;
    readonly includeProfile?: boolean;
    readonly recoveryCodes?: ReadonlyArray<string>;
    readonly locationHint?: ReturnType<typeof resolveDoLocationHint>;
  }): Promise<{ readonly body: OpenConnectSessionTokenResponse; readonly setCookie: string }> {
    const nowSeconds = Math.floor(Date.now() / 1_000);
    const familyId = `fam_${randomBase64Url(12)}`;
    const { token, tokenType, expiresIn } = await this.mintAccessToken({
      userId: input.userId,
      familyId,
      clientId: input.clientId,
      scopes: input.scopes,
      ...(input.dpopThumbprint ? { dpopThumbprint: input.dpopThumbprint } : {}),
      nowSeconds,
    });
    const refreshRaw = `ocrt_${input.userId}.${randomBase64Url(32)}`;
    const refreshHash = await sha256Hex(refreshRaw);

    const vault = getUserVaultStub(this.env, input.userId, input.locationHint);
    const createRes = await vault.fetch("https://vault.internal/internal/refresh/create", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tokenHash: refreshHash,
        familyId,
        clientId: input.clientId,
        dpopJkt: input.dpopThumbprint ?? null,
        scope: input.scopes.join(" "),
        expiresAtSeconds: nowSeconds + REFRESH_TOKEN_TTL_SECONDS,
      }),
    });
    if (!createRes.ok) {
      throw new Error(createRes.status === 403 ? "account_deleted" : "refresh_create_failed");
    }

    let profile: OpenConnectUserProfile | undefined;
    if (input.includeProfile) {
      const profileRes = await vault.fetch(
        `https://vault.internal/internal/profile/get?userId=${encodeURIComponent(input.userId)}`,
      );
      const data = (await profileRes.json()) as { readonly profile: OpenConnectUserProfile | null };
      if (data.profile) profile = data.profile;
    }

    const sessionCookieToken = await signEd25519Jwt({
      privateKeyPem: this.env.OPENCONNECT_SIGNING_PRIVATE_KEY_PEM,
      typ: "openconnect-cookie+jwt",
      payload: {
        iss: this.issuer,
        aud: this.issuer,
        sub: input.userId,
        fam: familyId,
        iat: nowSeconds,
        exp: nowSeconds + REFRESH_TOKEN_TTL_SECONDS,
      },
    });
    // Host-only hardened cookie on relay.<domain> (never sets Domain attribute).
    const setCookie = `${SESSION_COOKIE_NAME}=${sessionCookieToken}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${REFRESH_TOKEN_TTL_SECONDS}`;

    return {
      body: {
        access_token: token,
        token_type: tokenType,
        expires_in: expiresIn,
        refresh_token: refreshRaw,
        scope: input.scopes.join(" "),
        ...(profile ? { user: profile } : {}),
        ...(input.recoveryCodes ? { recovery_codes: [...input.recoveryCodes] } : {}),
      },
      setCookie,
    };
  }

  private readCookieValue(request: Request, name: string): string | null {
    const cookieHeader = request.headers.get("cookie") ?? "";
    const pair = cookieHeader
      .split(";")
      .map((c) => c.trim())
      .find((c) => c.startsWith(`${name}=`));
    if (!pair) return null;
    return pair.slice(name.length + 1);
  }

  private async readSessionCookieUser(
    request: Request,
    hint: ReturnType<typeof resolveDoLocationHint>,
  ): Promise<{
    readonly userId: string;
    readonly familyId: string;
    readonly deleted?: boolean;
  } | null> {
    const raw = this.readCookieValue(request, SESSION_COOKIE_NAME);
    if (!raw) return null;
    const claims = await verifyEd25519Jwt<{ readonly sub: string; readonly fam: string }>({
      publicKeyPem: this.env.OPENCONNECT_SIGNING_PUBLIC_KEY_PEM,
      token: raw,
      expectedTyp: "openconnect-cookie+jwt",
      expectedIssuer: this.issuer,
      expectedAudience: this.issuer,
    });
    if (
      !claims ||
      typeof claims.sub !== "string" ||
      typeof claims.fam !== "string" ||
      !claims.fam
    ) {
      return null;
    }
    const vault = getUserVaultStub(this.env, claims.sub, hint);
    const checkRes = await vault.fetch(
      `https://vault.internal/internal/refresh/check-family?familyId=${encodeURIComponent(claims.fam)}`,
    );
    const check = (await checkRes.json()) as {
      readonly active: boolean;
      readonly deleted?: boolean;
    };
    if (check.deleted) {
      return { userId: claims.sub, familyId: claims.fam, deleted: true };
    }
    if (!check.active) return null;
    return { userId: claims.sub, familyId: claims.fam };
  }

  private allowedWebRedirectUris(): Set<string> {
    const allowed = new Set<string>();
    const configuredRaw = (this.env.OPENCONNECT_WEB_REDIRECT_URIS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const candidates =
      configuredRaw.length > 0
        ? configuredRaw
        : this.allowedAppOrigins
            .filter((origin) => {
              try {
                const parsedOrigin = new URL(origin);
                return (
                  parsedOrigin.origin !== "null" &&
                  parsedOrigin.origin !== this.issuer &&
                  (parsedOrigin.protocol === "https:" || parsedOrigin.protocol === "http:")
                );
              } catch {
                return false;
              }
            })
            .map((origin) => `${new URL(origin).origin}/auth/callback`);

    for (const candidate of candidates) {
      if (candidate.includes("?") || candidate.includes("#")) continue;
      try {
        const parsed = new URL(candidate);
        if (
          parsed.origin !== "null" &&
          parsed.origin !== this.issuer &&
          (parsed.protocol === "https:" || parsed.protocol === "http:") &&
          !parsed.pathname.startsWith("/v1/hooks/") &&
          parsed.username === "" &&
          parsed.password === "" &&
          parsed.search === "" &&
          parsed.hash === ""
        ) {
          allowed.add(parsed.toString());
        }
      } catch {
        continue;
      }
    }
    return allowed;
  }

  private validateClientRedirectUri(clientId: string, redirectUri: string): boolean {
    if (redirectUri.includes("?") || redirectUri.includes("#")) {
      return false;
    }
    let parsed: URL;
    try {
      parsed = new URL(redirectUri);
    } catch {
      return false;
    }
    if (
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.search !== "" ||
      parsed.hash !== ""
    ) {
      return false;
    }
    if (clientId === "t3-cli" || clientId === "mncode-cli") {
      if (
        parsed.protocol !== "http:" ||
        (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "[::1]") ||
        !/^\d{1,5}$/u.test(parsed.port) ||
        parsed.pathname !== "/callback"
      ) {
        return false;
      }
      const port = Number(parsed.port);
      return port >= 1 && port <= 65_535;
    }
    if (clientId === "t3code-desktop" || clientId === "mncode-desktop") {
      return DESKTOP_REDIRECT_URIS.has(redirectUri);
    }
    if (clientId === "t3code-mobile" || clientId === "t3-mobile" || clientId === "mncode-mobile") {
      return MOBILE_REDIRECT_URIS.has(redirectUri);
    }
    if (clientId === "t3-web" || clientId === "mncode-web") {
      if (
        parsed.origin === "null" ||
        parsed.origin === this.issuer ||
        (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
        parsed.pathname.startsWith("/v1/hooks/")
      ) {
        return false;
      }
      const allowed = this.allowedWebRedirectUris();
      return allowed.has(redirectUri) && allowed.has(parsed.toString());
    }
    return false;
  }

  private validateReturnToUrl(rawReturnTo: string | null): string | null {
    if (!rawReturnTo) return "/";
    if (rawReturnTo.startsWith("/") && !rawReturnTo.startsWith("//")) {
      try {
        const parsed = new URL(rawReturnTo, this.issuer);
        if (
          parsed.origin === this.issuer &&
          (parsed.pathname === "/oauth/authorize" || parsed.pathname === "/connect/device")
        ) {
          return `${parsed.pathname}${parsed.search}`;
        }
      } catch {
        return null;
      }
      return null;
    }
    try {
      const parsed = new URL(rawReturnTo);
      if (
        parsed.origin === this.issuer &&
        (parsed.pathname === "/oauth/authorize" || parsed.pathname === "/connect/device")
      ) {
        return parsed.toString();
      }
    } catch {
      return null;
    }
    return null;
  }

  private async optionalDpopWithJti(
    request: Request,
  ): Promise<
    { readonly thumbprint: string; readonly jti: string; readonly iat: number } | undefined
  > {
    const proof = request.headers.get("dpop");
    if (!proof) return undefined;
    const verified = await verifyDpopProofWebCrypto({
      proof,
      method: request.method,
      url: request.url,
      nowEpochSeconds: Math.floor(Date.now() / 1_000),
    });
    if (!verified.ok) {
      throw new Error(`invalid_dpop:${verified.code}`);
    }
    return { thumbprint: verified.thumbprint, jti: verified.jti, iat: verified.iat };
  }

  private resolveExpectedWebAuthnOrigin(request: Request): string {
    const origin = request.headers.get("origin");
    if (origin && isAllowedOrigin(origin, this.allowedAppOrigins)) {
      return origin;
    }
    return this.issuer;
  }

  async handleRequest(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();
    const hint = resolveDoLocationHint(request.cf);

    if (method === "GET" && path === "/.well-known/oauth-authorization-server") {
      return Response.json(this.discoveryDocument(), {
        headers: { "cache-control": "public, max-age=300" },
      });
    }
    if (method === "GET" && path === "/oauth/jwks.json") {
      return Response.json(await this.jwksDocument(), {
        headers: { "cache-control": "public, max-age=3600" },
      });
    }

    // 1. Empty-DB Owner Bootstrap & Passkey Signup
    if (method === "POST" && path === "/v1/auth/passkey/signup/options") {
      const body = (await request.json().catch(() => ({}))) as {
        readonly email?: string;
        readonly displayName?: string;
        readonly bootstrapToken?: string;
        readonly inviteCode?: string;
      };
      const db = indexDbPrimary(this.env);
      if (this.signupMode === "owner_bootstrap_token") {
        const expected = this.env.OPENCONNECT_BOOTSTRAP_TOKEN ?? "";
        const supplied = body.bootstrapToken ?? "";
        if (!expected || !supplied || !timingSafeEqual(supplied, expected)) {
          return Response.json({ error: "bootstrap_token_invalid" }, { status: 403 });
        }
        const existingUsers = await db
          .prepare(`SELECT COUNT(*) AS cnt FROM passkeys_by_cred_id`)
          .first<{ cnt: number }>();
        if (Number(existingUsers?.cnt ?? 0) > 0) {
          return Response.json({ error: "owner_already_bootstrapped" }, { status: 409 });
        }
      } else if (this.signupMode === "invite_only") {
        if (!body.inviteCode) {
          return Response.json({ error: "invite_code_required" }, { status: 403 });
        }
        const tokenHash = await sha256Hex(body.inviteCode);
        const row = await db
          .prepare(
            `SELECT token_hash, used_at, expires_at FROM bootstrap_tokens WHERE token_hash = ?`,
          )
          .bind(tokenHash)
          .first<{ token_hash: string; used_at: string | null; expires_at: number | null }>();
        const nowSec = Math.floor(Date.now() / 1_000);
        if (!row || row.used_at !== null || (row.expires_at !== null && row.expires_at <= nowSec)) {
          return Response.json({ error: "invite_code_invalid" }, { status: 403 });
        }
      }

      const userId = `usr_${randomBase64Url(16)}`;
      const challenge = randomBase64Url(32);
      const nowSec = Math.floor(Date.now() / 1_000);
      const vault = getUserVaultStub(this.env, userId, hint);
      await vault.fetch("https://vault.internal/internal/challenge/save", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          challenge,
          kind: "signup",
          expectedUv: "preferred",
          expiresAtSeconds: nowSec + CHALLENGE_TTL_SECONDS,
        }),
      });
      const signupTicket = await signEd25519Jwt({
        privateKeyPem: this.env.OPENCONNECT_SIGNING_PRIVATE_KEY_PEM,
        typ: "openconnect-signup+jwt",
        payload: {
          iss: this.issuer,
          aud: this.issuer,
          sub: userId,
          challenge,
          email: body.email ?? null,
          displayName: body.displayName ?? null,
          inviteCodeHash: body.inviteCode ? await sha256Hex(body.inviteCode) : null,
          iat: nowSec,
          exp: nowSec + CHALLENGE_TTL_SECONDS,
        },
      });
      return Response.json(
        {
          signupTicket,
          publicKey: {
            challenge,
            rp: {
              id: this.env.OPENCONNECT_RP_ID,
              name: this.env.OPENCONNECT_RP_NAME ?? "mncode OpenConnect",
            },
            user: {
              id: Base64Url.encode(new TextEncoder().encode(userId)),
              name: body.email ?? body.displayName ?? userId,
              displayName: body.displayName ?? body.email ?? "Owner",
            },
            pubKeyCredParams: [{ type: "public-key", alg: -7 }],
            authenticatorSelection: {
              residentKey: "required",
              requireResidentKey: true,
              userVerification: "preferred",
            },
            timeout: 120_000,
          },
        },
        { headers: { "cache-control": "no-store" } },
      );
    }

    if (method === "POST" && path === "/v1/auth/passkey/signup/verify") {
      const body = (await request.json()) as {
        readonly signupTicket: string;
        readonly credential: Record<string, unknown>;
        readonly label?: string;
        readonly clientId?: string;
      };
      const clientId = body.clientId ?? "t3-web";
      if (!isRegisteredPublicClientId(clientId)) {
        return Response.json({ error: "invalid_client" }, { status: 400 });
      }
      const ticket = await verifyEd25519Jwt<{
        readonly sub: string;
        readonly challenge: string;
        readonly email: string | null;
        readonly displayName: string | null;
        readonly inviteCodeHash: string | null;
      }>({
        publicKeyPem: this.env.OPENCONNECT_SIGNING_PUBLIC_KEY_PEM,
        token: body.signupTicket,
        expectedTyp: "openconnect-signup+jwt",
        expectedIssuer: this.issuer,
        expectedAudience: this.issuer,
      });
      if (!ticket) return Response.json({ error: "invalid_signup_ticket" }, { status: 400 });

      let dpop:
        | { readonly thumbprint: string; readonly jti: string; readonly iat: number }
        | undefined;
      try {
        dpop = await this.optionalDpopWithJti(request);
      } catch {
        return Response.json({ error: "invalid_dpop" }, { status: 401 });
      }
      const vault = getUserVaultStub(this.env, ticket.sub, hint);
      const challengeRes = await vault.fetch("https://vault.internal/internal/challenge/consume", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ challenge: ticket.challenge, kind: "signup" }),
      });
      const { challenge: consumed } = (await challengeRes.json()) as {
        readonly challenge: { readonly expectedUv: "preferred" | "required" } | null;
      };
      if (!consumed) return Response.json({ error: "challenge_expired" }, { status: 400 });

      const verified = await this.webAuthn.verifyRegistration({
        response: body.credential,
        expectedChallenge: ticket.challenge,
        expectedOrigin: this.resolveExpectedWebAuthnOrigin(request),
        expectedRpId: this.env.OPENCONNECT_RP_ID,
        requireUserVerification: consumed.expectedUv === "required",
      });
      if (!verified)
        return Response.json({ error: "webauthn_verification_failed" }, { status: 400 });

      const nowIso = new Date().toISOString();
      const db = indexDbPrimary(this.env);
      if (this.signupMode === "owner_bootstrap_token") {
        const existingUsers = await db
          .prepare(`SELECT COUNT(*) AS cnt FROM passkeys_by_cred_id`)
          .first<{ cnt: number }>();
        if (Number(existingUsers?.cnt ?? 0) > 0) {
          return Response.json({ error: "owner_already_bootstrapped" }, { status: 409 });
        }
      }
      if (this.signupMode === "invite_only" && !ticket.inviteCodeHash) {
        return Response.json({ error: "invite_code_required" }, { status: 403 });
      }
      if (ticket.inviteCodeHash) {
        const inviteUpd = await db
          .prepare(
            `UPDATE bootstrap_tokens SET used_by_user_id = ?, used_at = ?
             WHERE token_hash = ? AND used_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`,
          )
          .bind(ticket.sub, nowIso, ticket.inviteCodeHash, Math.floor(Date.now() / 1_000))
          .run();
        if ((inviteUpd.meta?.changes ?? 0) !== 1) {
          return Response.json({ error: "invite_code_invalid" }, { status: 403 });
        }
      }

      const recoveryCodes = generateRecoveryCodes(8);
      const recoveryHashes = await Promise.all(recoveryCodes.map((c) => sha256Hex(c)));

      await vault.fetch("https://vault.internal/internal/profile/ensure", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          userId: ticket.sub,
          email: ticket.email,
          displayName: ticket.displayName,
          avatarUrl: null,
        }),
      });
      await vault.fetch("https://vault.internal/internal/passkeys/add", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          credentialId: verified.credentialId,
          publicKeyJson: verified.publicKeyJson,
          counter: verified.counter,
          transportsJson: JSON.stringify(verified.transports),
          aaguid: verified.aaguid,
          label: body.label ?? "Primary Passkey",
        }),
      });
      await vault.fetch("https://vault.internal/internal/recovery/store", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ hashes: recoveryHashes }),
      });

      const ownerBootstrap = this.signupMode === "owner_bootstrap_token";
      const batchStmts = [
        db
          .prepare(
            ownerBootstrap
              ? `INSERT INTO passkeys_by_cred_id (credential_id, user_id, created_at)
                 SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM passkeys_by_cred_id)`
              : `INSERT INTO passkeys_by_cred_id (credential_id, user_id, created_at) VALUES (?, ?, ?)`,
          )
          .bind(verified.credentialId, ticket.sub, nowIso),
      ];
      if (ticket.email) {
        const normalized = ticket.email.trim().toLowerCase();
        batchStmts.push(
          db
            .prepare(
              `INSERT OR IGNORE INTO users_by_email (email_hash, email, user_id, created_at)
               SELECT ?, ?, ?, ? WHERE EXISTS (
                 SELECT 1 FROM passkeys_by_cred_id WHERE credential_id = ? AND user_id = ?
               )`,
            )
            .bind(
              await sha256Hex(normalized),
              normalized,
              ticket.sub,
              nowIso,
              verified.credentialId,
              ticket.sub,
            ),
        );
      }
      const [registration] = await db.batch(batchStmts);
      if (ownerBootstrap && registration?.meta?.changes !== 1) {
        return Response.json({ error: "owner_already_bootstrapped" }, { status: 409 });
      }

      const session = await this.issueSessionBundle({
        userId: ticket.sub,
        clientId,
        scopes: resolveDefaultSessionScopes(clientId),
        ...(dpop ? { dpopThumbprint: dpop.thumbprint } : {}),
        includeProfile: true,
        recoveryCodes,
        locationHint: hint,
      });
      return Response.json(session.body, {
        status: 201,
        headers: {
          "set-cookie": session.setCookie,
          "cache-control": "no-store",
        },
      });
    }

    // 2. Discoverable Passkey Login (explicit HTTP 404 on unknown credential for WebAuthn Signal API)
    if (method === "POST" && path === "/v1/auth/passkey/login/options") {
      const challenge = randomBase64Url(32);
      const nowMs = Date.now();
      const nowSec = Math.floor(nowMs / 1_000);
      const db = indexDbPrimary(this.env);
      await db
        .prepare(
          `INSERT INTO webauthn_login_challenges (challenge_hash, expected_uv, expires_at, created_at)
           VALUES (?, ?, ?, ?)`,
        )
        .bind(
          await sha256Hex(challenge),
          "preferred",
          nowSec + CHALLENGE_TTL_SECONDS,
          new Date(nowMs).toISOString(),
        )
        .run();
      const loginTicket = await signEd25519Jwt({
        privateKeyPem: this.env.OPENCONNECT_SIGNING_PRIVATE_KEY_PEM,
        typ: "openconnect-login-challenge+jwt",
        payload: {
          iss: this.issuer,
          aud: this.issuer,
          challenge,
          expectedUv: "preferred",
          iat: nowSec,
          exp: nowSec + CHALLENGE_TTL_SECONDS,
        },
      });
      return Response.json(
        {
          loginTicket,
          publicKey: {
            challenge,
            rpId: this.env.OPENCONNECT_RP_ID,
            allowCredentials: [],
            userVerification: "preferred",
            timeout: 120_000,
          },
        },
        { headers: { "cache-control": "no-store" } },
      );
    }

    if (method === "POST" && path === "/v1/auth/passkey/login/verify") {
      const body = (await request.json()) as {
        readonly loginTicket: string;
        readonly credential: Record<string, unknown>;
        readonly clientId?: string;
      };
      const clientId = body.clientId ?? "t3-web";
      if (!isRegisteredPublicClientId(clientId)) {
        return Response.json({ error: "invalid_client" }, { status: 400 });
      }
      const ticket = await verifyEd25519Jwt<{
        readonly challenge: string;
        readonly expectedUv: "preferred" | "required";
      }>({
        publicKeyPem: this.env.OPENCONNECT_SIGNING_PUBLIC_KEY_PEM,
        token: body.loginTicket,
        expectedTyp: "openconnect-login-challenge+jwt",
        expectedIssuer: this.issuer,
        expectedAudience: this.issuer,
      });
      if (!ticket) return Response.json({ error: "invalid_login_ticket" }, { status: 400 });

      const credId = typeof body.credential?.id === "string" ? body.credential.id : "";
      if (!credId) return Response.json({ error: "credential_not_found" }, { status: 404 });

      const db = indexDbPrimary(this.env);
      const indexRow = await db
        .prepare(`SELECT user_id FROM passkeys_by_cred_id WHERE credential_id = ?`)
        .bind(credId)
        .first<{ user_id: string }>();
      // Explicit HTTP 404 triggers `PublicKeyCredential.signalUnknownCredential()` on the browser!
      if (!indexRow) {
        return Response.json({ error: "credential_not_found" }, { status: 404 });
      }

      const nowSec = Math.floor(Date.now() / 1_000);
      const challengeConsume = await db
        .prepare(
          `DELETE FROM webauthn_login_challenges WHERE challenge_hash = ? AND expires_at > ?`,
        )
        .bind(await sha256Hex(ticket.challenge), nowSec)
        .run();
      if ((challengeConsume.meta?.changes ?? 0) !== 1) {
        return Response.json({ error: "challenge_expired" }, { status: 400 });
      }

      const vault = getUserVaultStub(this.env, indexRow.user_id, hint);
      const passkeyRes = await vault.fetch(
        `https://vault.internal/internal/passkeys/get?credentialId=${encodeURIComponent(credId)}`,
      );
      const { passkey } = (await passkeyRes.json()) as {
        readonly passkey: { readonly publicKeyJson: string; readonly counter: number } | null;
      };
      if (!passkey) {
        return Response.json({ error: "credential_not_found" }, { status: 404 });
      }

      const assertion = await this.webAuthn.verifyAssertion({
        response: body.credential,
        expectedChallenge: ticket.challenge,
        expectedOrigin: this.resolveExpectedWebAuthnOrigin(request),
        expectedRpId: this.env.OPENCONNECT_RP_ID,
        storedPublicKeyJson: passkey.publicKeyJson,
        storedCounter: passkey.counter,
        requireUserVerification: ticket.expectedUv === "required",
      });
      if (!assertion.ok) {
        return Response.json({ error: "invalid_assertion" }, { status: 401 });
      }

      const counterRes = await vault.fetch("https://vault.internal/internal/passkeys/counter", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ credentialId: credId, counter: assertion.newCounter }),
      });
      if (counterRes.status === 403) {
        return Response.json({ error: "account_deleted" }, { status: 403 });
      }
      if (!counterRes.ok) {
        return Response.json({ error: "invalid_assertion" }, { status: 401 });
      }

      let dpop:
        | { readonly thumbprint: string; readonly jti: string; readonly iat: number }
        | undefined;
      try {
        dpop = await this.optionalDpopWithJti(request);
      } catch {
        return Response.json({ error: "invalid_dpop" }, { status: 401 });
      }
      const session = await this.issueSessionBundle({
        userId: indexRow.user_id,
        clientId,
        scopes: resolveDefaultSessionScopes(clientId),
        ...(dpop ? { dpopThumbprint: dpop.thumbprint } : {}),
        includeProfile: true,
        locationHint: hint,
      });
      return Response.json(session.body, {
        headers: {
          "set-cookie": session.setCookie,
          "cache-control": "no-store",
        },
      });
    }

    // 3. Recovery code login
    if (method === "POST" && path === "/v1/auth/recovery/verify") {
      const body = (await request.json()) as {
        readonly email: string;
        readonly recoveryCode: string;
        readonly clientId?: string;
      };
      const clientId = body.clientId ?? "t3-web";
      if (!isRegisteredPublicClientId(clientId)) {
        return Response.json({ error: "invalid_client" }, { status: 400 });
      }
      const db = indexDbPrimary(this.env);
      const emailRow = await db
        .prepare(`SELECT user_id FROM users_by_email WHERE email_hash = ?`)
        .bind(await sha256Hex(body.email.trim().toLowerCase()))
        .first<{ user_id: string }>();
      if (!emailRow) return Response.json({ error: "invalid_recovery_code" }, { status: 401 });
      const vault = getUserVaultStub(this.env, emailRow.user_id, hint);
      const consumeRes = await vault.fetch("https://vault.internal/internal/recovery/consume", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ codeHash: await sha256Hex(body.recoveryCode.trim().toUpperCase()) }),
      });
      if (consumeRes.status === 403) {
        return Response.json({ error: "account_deleted" }, { status: 403 });
      }
      const { ok } = (await consumeRes.json()) as { readonly ok: boolean };
      if (!ok) return Response.json({ error: "invalid_recovery_code" }, { status: 401 });
      const session = await this.issueSessionBundle({
        userId: emailRow.user_id,
        clientId,
        scopes: resolveDefaultSessionScopes(clientId),
        includeProfile: true,
        locationHint: hint,
      });
      return Response.json(session.body, {
        headers: { "set-cookie": session.setCookie, "cache-control": "no-store" },
      });
    }

    if (method === "GET" && path === "/auth/login") {
      const returnTo = this.validateReturnToUrl(url.searchParams.get("return_to"));
      if (!returnTo) {
        return Response.json({ error: "invalid_return_to" }, { status: 400 });
      }
      const nonce = randomBase64Url(16);
      return this.renderLoginHtmlResponse(returnTo, nonce);
    }

    if (method === "GET" && path === "/connect/device") {
      const userCode = (url.searchParams.get("user_code") ?? "").trim().toUpperCase().slice(0, 16);
      const nonce = randomBase64Url(16);
      return this.renderDeviceHtmlResponse(userCode, nonce);
    }

    // 4. OAuth 2.1 Authorization Code + PKCE (`GET /oauth/authorize`)
    if (method === "GET" && path === "/oauth/authorize") {
      const responseType = url.searchParams.get("response_type") ?? "";
      const clientId = url.searchParams.get("client_id") ?? "";
      const redirectUri = url.searchParams.get("redirect_uri") ?? "";
      const codeChallenge = url.searchParams.get("code_challenge") ?? "";
      const codeChallengeMethod = url.searchParams.get("code_challenge_method") ?? "";
      const state = url.searchParams.get("state") ?? "";
      const rawScope = url.searchParams.get("scope") ?? "openid profile email offline_access";
      if (
        responseType !== "code" ||
        !clientId ||
        !redirectUri ||
        codeChallengeMethod !== "S256" ||
        !CODE_CHALLENGE_REGEX.test(codeChallenge) ||
        !this.validateClientRedirectUri(clientId, redirectUri)
      ) {
        return Response.json({ error: "invalid_request" }, { status: 400 });
      }
      const boundedScopes = validateRequestedScopesForClient(clientId, rawScope);
      if (!boundedScopes) {
        return Response.json({ error: "invalid_scope" }, { status: 400 });
      }
      const scope = boundedScopes.join(" ");
      const cookieUser = await this.readSessionCookieUser(request, hint);
      if (cookieUser?.deleted) {
        return Response.json({ error: "account_deleted" }, { status: 403 });
      }
      if (!cookieUser) {
        const provider = url.searchParams.get("provider");
        if (provider && this.enabledProviders().includes(provider as OpenConnectOAuthProvider)) {
          const authorizeWithoutProvider = new URL(url.toString());
          authorizeWithoutProvider.searchParams.delete("provider");
          const startUrl = new URL(
            `/v1/auth/oidc/${encodeURIComponent(provider)}/start`,
            this.issuer,
          );
          startUrl.searchParams.set("redirect_uri", authorizeWithoutProvider.toString());
          return Response.redirect(startUrl.toString(), 302);
        }
        const loginUrl = new URL("/auth/login", this.issuer);
        loginUrl.searchParams.set("return_to", `${url.pathname}${url.search}`);
        return Response.redirect(loginUrl.toString(), 302);
      }
      const code = `oc_code_${randomBase64Url(32)}`;
      const nowSec = Math.floor(Date.now() / 1_000);
      const db = indexDbPrimary(this.env);
      await db
        .prepare(
          `INSERT INTO oauth_auth_codes
           (code_hash, user_id, client_id, code_challenge, redirect_uri, scope, expires_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          await sha256Hex(code),
          cookieUser.userId,
          clientId,
          codeChallenge,
          redirectUri,
          scope,
          nowSec + AUTH_CODE_TTL_SECONDS,
          new Date().toISOString(),
        )
        .run();
      const target = new URL(redirectUri);
      target.searchParams.set("code", code);
      if (state) target.searchParams.set("state", state);
      return Response.redirect(target.toString(), 302);
    }

    // 5. RFC 8628 Device Authorization Grant (`POST /oauth/device_authorization`)
    if (method === "POST" && path === "/oauth/device_authorization") {
      const form = await this.readFormOrJson(request);
      const clientId = typeof form.client_id === "string" ? form.client_id : "t3-cli";
      if (!REGISTERED_PUBLIC_CLIENT_IDS.has(clientId)) {
        return Response.json({ error: "invalid_client" }, { status: 400 });
      }
      const rawScope =
        typeof form.scope === "string" ? form.scope : "openid profile email offline_access";
      const boundedScopes = validateRequestedScopesForClient(clientId, rawScope);
      if (!boundedScopes) {
        return Response.json({ error: "invalid_scope" }, { status: 400 });
      }
      const scope = boundedScopes.join(" ");
      const deviceCode = `oc_dev_${randomBase64Url(32)}`;
      const userCode = randomUserCode();
      const nowSec = Math.floor(Date.now() / 1_000);
      const db = indexDbPrimary(this.env);
      await db
        .prepare(
          `INSERT INTO oauth_device_codes
           (device_code_hash, user_code, client_id, scope, status, last_poll_ms, expires_at, created_at)
           VALUES (?, ?, ?, ?, 'pending', 0, ?, ?)`,
        )
        .bind(
          await sha256Hex(deviceCode),
          userCode,
          clientId,
          scope,
          nowSec + DEVICE_CODE_TTL_SECONDS,
          new Date().toISOString(),
        )
        .run();
      const verificationUri = `${this.issuer}/connect/device`;
      return Response.json(
        {
          device_code: deviceCode,
          user_code: userCode,
          verification_uri: verificationUri,
          verification_uri_complete: `${verificationUri}?user_code=${encodeURIComponent(userCode)}`,
          expires_in: DEVICE_CODE_TTL_SECONDS,
          interval: DEVICE_POLL_INTERVAL_SECONDS,
        },
        { headers: { "cache-control": "no-store" } },
      );
    }

    if (method === "POST" && path === "/v1/auth/device/approve") {
      const authResult = await this.authenticateFromHeaderOrCookie(request, hint);
      if (authResult.status === "deleted") {
        return Response.json({ error: "account_deleted" }, { status: 403 });
      }
      if (authResult.status !== "ok") {
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }
      if (!this.isAccountManagementAuthorized(authResult)) {
        return Response.json({ error: "invalid_scope" }, { status: 403 });
      }
      const body = (await request.json()) as {
        readonly userCode: string;
        readonly approve?: boolean;
      };
      const normalized = body.userCode.trim().toUpperCase();
      const db = indexDbPrimary(this.env);
      const nowSec = Math.floor(Date.now() / 1_000);
      const nextStatus = body.approve === false ? "denied" : "approved";
      const upd = await db
        .prepare(
          `UPDATE oauth_device_codes SET status = ?, user_id = ?
           WHERE user_code = ? AND status = 'pending' AND expires_at > ?`,
        )
        .bind(nextStatus, authResult.userId, normalized, nowSec)
        .run();
      if ((upd.meta?.changes ?? 0) !== 1) {
        return Response.json({ error: "device_code_invalid" }, { status: 404 });
      }
      return Response.json({ ok: true, status: nextStatus });
    }

    // 6. Unified OAuth 2.1 Token Endpoint (`POST /oauth/token`)
    if (method === "POST" && path === "/oauth/token") {
      return this.handleOAuthToken(request, hint);
    }

    // 7. Social / OIDC Federation: Apple (`POST form_post`), GitHub (OAuth 2.0), Google / Generic OIDC
    if (method === "GET" && path.startsWith("/v1/auth/oidc/") && path.endsWith("/start")) {
      const provider = path.split("/")[4] as OpenConnectOAuthProvider;
      return this.handleProviderStart(request, provider);
    }
    if (
      (method === "GET" || method === "POST") &&
      path.startsWith("/v1/auth/oidc/") &&
      path.endsWith("/callback")
    ) {
      const provider = path.split("/")[4] as OpenConnectOAuthProvider;
      return this.handleProviderCallback(request, provider, hint);
    }

    // 8. Authenticated Account Endpoints (`/v1/auth/session`, `/v1/auth/me`, `/v1/auth/passkeys`, `/v1/auth/logout`, `DELETE /v1/auth/account`)
    if (method === "GET" && path === "/v1/auth/session") {
      // Session refresh requires an active host-only session cookie, never a Bearer token alone.
      const cookieUser = await this.readSessionCookieUser(request, hint);
      if (cookieUser?.deleted) {
        return Response.json({ error: "account_deleted" }, { status: 403 });
      }
      if (!cookieUser) {
        return Response.json(
          { signedIn: false, user: null },
          { headers: { "cache-control": "no-store" } },
        );
      }
      const vault = getUserVaultStub(this.env, cookieUser.userId, hint);
      const res = await vault.fetch(
        `https://vault.internal/internal/profile/get?userId=${encodeURIComponent(cookieUser.userId)}`,
      );
      const data = (await res.json()) as {
        readonly profile: OpenConnectUserProfile | null;
        readonly deleted?: boolean;
      };
      if (data.deleted) {
        return Response.json({ error: "account_deleted" }, { status: 403 });
      }
      if (!data.profile) {
        return Response.json(
          { signedIn: false, user: null },
          { headers: { "cache-control": "no-store" } },
        );
      }
      let dpop:
        | { readonly thumbprint: string; readonly jti: string; readonly iat: number }
        | undefined;
      try {
        dpop = await this.optionalDpopWithJti(request);
      } catch (err) {
        return Response.json(
          { error: err instanceof Error ? err.message : "invalid_dpop" },
          { status: 400 },
        );
      }
      if (dpop) {
        const consumeRes = await vault.fetch("https://vault.internal/internal/dpop/consume", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            thumbprint: dpop.thumbprint,
            jti: dpop.jti,
            expiresAtSeconds: dpop.iat + 301,
          }),
        });
        if (consumeRes.status === 403) {
          return Response.json({ error: "account_deleted" }, { status: 403 });
        }
        const { consumed } = (await consumeRes.json()) as { readonly consumed: boolean };
        if (!consumed) {
          return Response.json({ error: "invalid_dpop:replay" }, { status: 401 });
        }
      }
      const minted = await this.mintAccessToken({
        userId: cookieUser.userId,
        familyId: cookieUser.familyId,
        clientId: "t3-web",
        scopes: ["openid", "profile", "email", "environment:connect", "environment:status"],
        ...(dpop ? { dpopThumbprint: dpop.thumbprint } : {}),
      });
      return Response.json(
        {
          signedIn: true,
          user: data.profile,
          access_token: minted.token,
          token_type: minted.tokenType,
          expires_in: minted.expiresIn,
        },
        { headers: { "cache-control": "no-store" } },
      );
    }

    if (method === "GET" && path === "/v1/auth/me") {
      const authResult = await this.authenticateFromHeaderOrCookie(request, hint);
      if (authResult.status === "deleted") {
        return Response.json({ error: "account_deleted" }, { status: 403 });
      }
      if (authResult.status !== "ok") {
        return Response.json(
          { error: "unauthorized" },
          {
            status: 401,
            ...(authResult.wwwAuthenticate
              ? { headers: { "www-authenticate": authResult.wwwAuthenticate } }
              : {}),
          },
        );
      }
      if (!this.isAccountManagementAuthorized(authResult)) {
        return Response.json({ error: "invalid_scope" }, { status: 403 });
      }
      const vault = getUserVaultStub(this.env, authResult.userId, hint);
      const res = await vault.fetch(
        `https://vault.internal/internal/profile/get?userId=${encodeURIComponent(authResult.userId)}`,
      );
      const data = (await res.json()) as {
        readonly profile: OpenConnectUserProfile | null;
        readonly deleted?: boolean;
      };
      if (data.deleted) return Response.json({ error: "account_deleted" }, { status: 403 });
      if (!data.profile) return Response.json({ error: "unauthorized" }, { status: 401 });
      const canReadProfile = authResult.mode === "cookie" || authResult.scope?.includes("profile");
      const canReadEmail = authResult.mode === "cookie" || authResult.scope?.includes("email");
      return Response.json(
        {
          user: {
            ...data.profile,
            email: canReadEmail ? data.profile.email : null,
            displayName: canReadProfile ? data.profile.displayName : null,
            avatarUrl: canReadProfile ? data.profile.avatarUrl : null,
          },
        },
        { headers: { "cache-control": "no-store" } },
      );
    }

    if (method === "GET" && path === "/v1/auth/passkeys") {
      const authResult = await this.authenticateFromHeaderOrCookie(request, hint);
      if (authResult.status === "deleted") {
        return Response.json({ error: "account_deleted" }, { status: 403 });
      }
      if (authResult.status !== "ok") {
        return Response.json(
          { error: "unauthorized" },
          {
            status: 401,
            ...(authResult.wwwAuthenticate
              ? { headers: { "www-authenticate": authResult.wwwAuthenticate } }
              : {}),
          },
        );
      }
      if (!this.isAccountManagementAuthorized(authResult)) {
        return Response.json({ error: "invalid_scope" }, { status: 403 });
      }
      const vault = getUserVaultStub(this.env, authResult.userId, hint);
      return vault.fetch("https://vault.internal/internal/passkeys/list");
    }

    if (method === "DELETE" && path.startsWith("/v1/auth/passkeys/")) {
      const authResult = await this.authenticateFromHeaderOrCookie(request, hint);
      if (authResult.status === "deleted") {
        return Response.json({ error: "account_deleted" }, { status: 403 });
      }
      if (authResult.status !== "ok") {
        return Response.json(
          { error: "unauthorized" },
          {
            status: 401,
            ...(authResult.wwwAuthenticate
              ? { headers: { "www-authenticate": authResult.wwwAuthenticate } }
              : {}),
          },
        );
      }
      if (!this.isAccountManagementAuthorized(authResult)) {
        return Response.json({ error: "invalid_scope" }, { status: 403 });
      }
      const credId = decodeURIComponent(path.slice("/v1/auth/passkeys/".length));
      const vault = getUserVaultStub(this.env, authResult.userId, hint);
      const res = await vault.fetch("https://vault.internal/internal/passkeys/delete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ credentialId: credId }),
      });
      const { deleted } = (await res.json()) as { readonly deleted: boolean };
      if (deleted) {
        const db = indexDbPrimary(this.env);
        await db
          .prepare(`DELETE FROM passkeys_by_cred_id WHERE credential_id = ? AND user_id = ?`)
          .bind(credId, authResult.userId)
          .run();
      }
      return Response.json({ ok: deleted });
    }

    if (method === "POST" && path === "/v1/auth/logout") {
      // Targeted host-only cookie expiry — NEVER `Clear-Site-Data: "cookies"`, which wipes sibling guest cookies!
      const body = (await request.json().catch(() => null)) as {
        readonly refresh_token?: string;
      } | null;
      const cookieUser = await this.readSessionCookieUser(request, hint);
      if (cookieUser && cookieUser.familyId) {
        const vault = getUserVaultStub(this.env, cookieUser.userId, hint);
        await vault.fetch("https://vault.internal/internal/refresh/revoke-family", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ familyId: cookieUser.familyId }),
        });
      }
      const rawRefresh = typeof body?.refresh_token === "string" ? body.refresh_token.trim() : "";
      if (rawRefresh) {
        const tokenUserId = parseRefreshTokenUserId(rawRefresh) || cookieUser?.userId || "";
        if (tokenUserId) {
          const vault = getUserVaultStub(this.env, tokenUserId, hint);
          await vault.fetch("https://vault.internal/internal/refresh/revoke-by-token", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ tokenHash: await sha256Hex(rawRefresh) }),
          });
        }
      } else if (!cookieUser) {
        const authResult = await this.authenticateFromHeaderOrCookie(request, hint);
        if (
          authResult.status === "ok" &&
          authResult.familyId &&
          this.isAccountManagementAuthorized(authResult)
        ) {
          const vault = getUserVaultStub(this.env, authResult.userId, hint);
          await vault.fetch("https://vault.internal/internal/refresh/revoke-family", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ familyId: authResult.familyId }),
          });
        }
      }
      return Response.json(
        { ok: true },
        {
          headers: {
            "set-cookie": `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`,
            "cache-control": "no-store",
          },
        },
      );
    }

    if (method === "DELETE" && path === "/v1/auth/account") {
      const authResult = await this.authenticateFromHeaderOrCookie(request, hint);
      if (authResult.status === "deleted") {
        return Response.json({ error: "account_deleted" }, { status: 403 });
      }
      if (authResult.status !== "ok") {
        return Response.json(
          { error: "unauthorized" },
          {
            status: 401,
            ...(authResult.wwwAuthenticate
              ? { headers: { "www-authenticate": authResult.wwwAuthenticate } }
              : {}),
          },
        );
      }
      if (!this.isAccountManagementAuthorized(authResult)) {
        return Response.json({ error: "invalid_scope" }, { status: 403 });
      }
      const vault = getUserVaultStub(this.env, authResult.userId, hint);
      const delRes = await vault.fetch("https://vault.internal/internal/account/delete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ userId: authResult.userId }),
      });
      // Older Workers treat any successful vault status as complete.
      const cleanupPending =
        delRes.status === 503 &&
        ((await delRes.json().catch(() => null)) as { readonly cleanupPending?: unknown } | null)
          ?.cleanupPending === true;
      if (!delRes.ok && !cleanupPending) {
        return Response.json(
          { error: "account_deletion_failed" },
          { status: delRes.status >= 400 ? delRes.status : 500 },
        );
      }
      return Response.json(cleanupPending ? { cleanupPending: true } : { ok: true }, {
        status: cleanupPending ? 202 : 200,
        headers: {
          "set-cookie": `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`,
          "cache-control": "no-store",
        },
      });
    }

    return null;
  }

  private isAccountManagementAuthorized(authResult: {
    readonly mode: "cookie" | "openconnect_bearer" | "openconnect_dpop";
    readonly scope?: ReadonlyArray<string>;
  }): boolean {
    return authResult.mode === "cookie" || Boolean(authResult.scope?.includes("openid"));
  }

  private async authenticateFromHeaderOrCookie(
    request: Request,
    hint: ReturnType<typeof resolveDoLocationHint>,
  ): Promise<
    | {
        readonly status: "ok";
        readonly userId: string;
        readonly mode: "cookie" | "openconnect_bearer" | "openconnect_dpop";
        readonly scope?: ReadonlyArray<string>;
        readonly familyId?: string;
      }
    | { readonly status: "deleted" }
    | { readonly status: "unauthorized"; readonly wwwAuthenticate?: string }
  > {
    const authHeader = parseAuthorizationHeader(request);
    if (authHeader) {
      const verified = await this.verifyAccessToken(authHeader.token);
      if (!verified) return { status: "unauthorized" };
      const vault = getUserVaultStub(this.env, verified.userId, hint);
      const bound = await verifyBoundRequest(request, verified, vault);
      if (!bound.ok) {
        if (bound.status === 403) return { status: "deleted" };
        return {
          status: "unauthorized",
          ...(bound.reason === "invalid_dpop" ? { wwwAuthenticate: "DPoP" } : {}),
        };
      }
      return {
        status: "ok",
        userId: verified.userId,
        mode: verified.mode,
        scope: verified.scope,
        ...(verified.familyId ? { familyId: verified.familyId } : {}),
      };
    }
    const cookie = await this.readSessionCookieUser(request, hint);
    if (cookie?.deleted) return { status: "deleted" };
    return cookie
      ? { status: "ok", userId: cookie.userId, mode: "cookie" }
      : { status: "unauthorized" };
  }

  private async readFormOrJson(request: Request): Promise<Record<string, unknown>> {
    const ct = request.headers.get("content-type") ?? "";
    if (ct.includes("application/x-www-form-urlencoded")) {
      const text = await request.text();
      return Object.fromEntries(new URLSearchParams(text).entries());
    }
    return (await request.json().catch(() => ({}))) as Record<string, unknown>;
  }

  private async handleOAuthToken(
    request: Request,
    hint: ReturnType<typeof resolveDoLocationHint>,
  ): Promise<Response> {
    const form = await this.readFormOrJson(request);
    const grantType = String(form.grant_type ?? "");
    const nowSec = Math.floor(Date.now() / 1_000);
    const db = indexDbPrimary(this.env);

    let dpop:
      | { readonly thumbprint: string; readonly jti: string; readonly iat: number }
      | undefined;
    try {
      dpop = await this.optionalDpopWithJti(request);
    } catch {
      return Response.json({ error: "invalid_dpop_proof" }, { status: 400 });
    }
    const dpopJkt = dpop?.thumbprint;

    if (grantType === "authorization_code") {
      const code = String(form.code ?? "");
      const codeVerifier = String(form.code_verifier ?? "");
      const redirectUri = String(form.redirect_uri ?? "");
      const clientId = String(form.client_id ?? "");
      if (!code || !codeVerifier || !redirectUri || !clientId) {
        return Response.json({ error: "invalid_request" }, { status: 400 });
      }
      const codeHash = await sha256Hex(code);
      const row = await db
        .prepare(`SELECT * FROM oauth_auth_codes WHERE code_hash = ?`)
        .bind(codeHash)
        .first<{
          user_id: string;
          client_id: string;
          code_challenge: string;
          redirect_uri: string;
          scope: string;
          expires_at: number;
        }>();
      if (!row) return Response.json({ error: "invalid_grant" }, { status: 400 });
      if (
        row.expires_at <= nowSec ||
        row.redirect_uri !== redirectUri ||
        row.client_id !== clientId ||
        !(await verifyPkceS256(codeVerifier, row.code_challenge))
      ) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      const delCode = await db
        .prepare(`DELETE FROM oauth_auth_codes WHERE code_hash = ?`)
        .bind(codeHash)
        .run();
      if ((delCode.meta?.changes ?? 0) !== 1) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      const vault = getUserVaultStub(this.env, row.user_id, hint);
      if (dpop) {
        const dpopRes = await vault.fetch("https://vault.internal/internal/dpop/consume", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            thumbprint: dpop.thumbprint,
            jti: dpop.jti,
            expiresAtSeconds: dpop.iat + 301,
          }),
        });
        if (dpopRes.status === 403) {
          return Response.json({ error: "account_deleted" }, { status: 403 });
        }
        const { consumed } = (await dpopRes.json()) as { readonly consumed: boolean };
        if (!consumed) return Response.json({ error: "invalid_dpop_proof" }, { status: 401 });
      }
      try {
        const session = await this.issueSessionBundle({
          userId: row.user_id,
          clientId: row.client_id,
          scopes: row.scope.split(/\s+/u).filter(Boolean),
          ...(dpopJkt ? { dpopThumbprint: dpopJkt } : {}),
          locationHint: hint,
        });
        return Response.json(session.body, { headers: { "cache-control": "no-store" } });
      } catch (err) {
        if (err instanceof Error && err.message === "account_deleted") {
          return Response.json({ error: "account_deleted" }, { status: 403 });
        }
        throw err;
      }
    }

    if (grantType === "urn:ietf:params:oauth:grant-type:device_code") {
      const deviceCode = String(form.device_code ?? "");
      if (!deviceCode) return Response.json({ error: "invalid_request" }, { status: 400 });
      const hash = await sha256Hex(deviceCode);
      const row = await db
        .prepare(`SELECT * FROM oauth_device_codes WHERE device_code_hash = ?`)
        .bind(hash)
        .first<{
          status: string;
          user_id: string | null;
          client_id: string;
          scope: string;
          last_poll_ms: number;
          expires_at: number;
        }>();
      if (!row) return Response.json({ error: "invalid_grant" }, { status: 400 });
      if (row.expires_at <= nowSec) {
        await db
          .prepare(`DELETE FROM oauth_device_codes WHERE device_code_hash = ?`)
          .bind(hash)
          .run();
        return Response.json({ error: "expired_token" }, { status: 400 });
      }
      if (row.status === "denied") {
        return Response.json({ error: "access_denied" }, { status: 400 });
      }
      if (row.status === "pending") {
        const nowMs = Date.now();
        if (
          row.last_poll_ms > 0 &&
          nowMs - row.last_poll_ms < (DEVICE_POLL_INTERVAL_SECONDS - 1) * 1_000
        ) {
          return Response.json({ error: "slow_down" }, { status: 400 });
        }
        await db
          .prepare(`UPDATE oauth_device_codes SET last_poll_ms = ? WHERE device_code_hash = ?`)
          .bind(nowMs, hash)
          .run();
        return Response.json({ error: "authorization_pending" }, { status: 400 });
      }
      if (row.status !== "approved" || !row.user_id) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      const consumeDev = await db
        .prepare(
          `UPDATE oauth_device_codes SET status = 'consumed'
           WHERE device_code_hash = ? AND status = 'approved' AND expires_at > ?`,
        )
        .bind(hash, nowSec)
        .run();
      if ((consumeDev.meta?.changes ?? 0) !== 1) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      try {
        const session = await this.issueSessionBundle({
          userId: row.user_id,
          clientId: row.client_id,
          scopes: row.scope.split(/\s+/u).filter(Boolean),
          ...(dpopJkt ? { dpopThumbprint: dpopJkt } : {}),
          locationHint: hint,
        });
        return Response.json(session.body, { headers: { "cache-control": "no-store" } });
      } catch (err) {
        if (err instanceof Error && err.message === "account_deleted") {
          return Response.json({ error: "account_deleted" }, { status: 403 });
        }
        throw err;
      }
    }

    if (grantType === "refresh_token") {
      const refreshToken = String(form.refresh_token ?? "");
      const explicitUserId = String(form.user_id ?? "");
      const parsedUserId = parseRefreshTokenUserId(refreshToken);
      if (explicitUserId && parsedUserId && explicitUserId !== parsedUserId) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      const userId = explicitUserId || parsedUserId;
      const clientId = typeof form.client_id === "string" ? form.client_id : "";
      if (!refreshToken || !userId) {
        return Response.json({ error: "invalid_request" }, { status: 400 });
      }
      const vault = getUserVaultStub(this.env, userId, hint);
      if (dpop) {
        const dpopRes = await vault.fetch("https://vault.internal/internal/dpop/consume", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            thumbprint: dpop.thumbprint,
            jti: dpop.jti,
            expiresAtSeconds: dpop.iat + 301,
          }),
        });
        if (dpopRes.status === 403) {
          return Response.json({ error: "account_deleted" }, { status: 403 });
        }
        const { consumed } = (await dpopRes.json()) as { readonly consumed: boolean };
        if (!consumed) return Response.json({ error: "invalid_dpop_proof" }, { status: 401 });
      }
      const newRefreshRaw = `ocrt_${userId}.${randomBase64Url(32)}`;
      const rotRes = await vault.fetch("https://vault.internal/internal/refresh/rotate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          oldTokenHash: await sha256Hex(refreshToken),
          newTokenHash: await sha256Hex(newRefreshRaw),
          ...(clientId ? { clientId } : {}),
          dpopJkt: dpopJkt ?? null,
          newExpiresAtSeconds: nowSec + REFRESH_TOKEN_TTL_SECONDS,
        }),
      });
      if (rotRes.status === 403) {
        return Response.json({ error: "account_deleted" }, { status: 403 });
      }
      const rot = (await rotRes.json()) as
        | {
            readonly ok: true;
            readonly clientId: string;
            readonly familyId: string;
            readonly dpopJkt: string | null;
            readonly scope: string;
          }
        | { readonly ok: false; readonly reason: string };
      if (!rot.ok) {
        if (rot.reason === "dpop_mismatch") {
          return Response.json({ error: "invalid_dpop_proof" }, { status: 401 });
        }
        return Response.json({ error: "invalid_grant", reason: rot.reason }, { status: 400 });
      }
      const { token, tokenType, expiresIn } = await this.mintAccessToken({
        userId,
        clientId: rot.clientId,
        familyId: rot.familyId,
        scopes: rot.scope.split(/\s+/u).filter(Boolean),
        ...((rot.dpopJkt ?? dpopJkt) ? { dpopThumbprint: (rot.dpopJkt ?? dpopJkt)! } : {}),
        nowSeconds: nowSec,
      });
      return Response.json(
        {
          access_token: token,
          token_type: tokenType,
          expires_in: expiresIn,
          refresh_token: newRefreshRaw,
          scope: rot.scope,
        },
        { headers: { "cache-control": "no-store" } },
      );
    }

    return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
  }

  private async handleProviderStart(
    request: Request,
    provider: OpenConnectOAuthProvider,
  ): Promise<Response> {
    if (!this.enabledProviders().includes(provider)) {
      return Response.json({ error: "provider_not_configured" }, { status: 404 });
    }
    const url = new URL(request.url);
    const requestedReturn =
      url.searchParams.get("redirect_uri") ?? url.searchParams.get("return_to");
    const defaultReturn = this.allowedAppOrigins[1] ?? this.issuer;
    let returnTo = defaultReturn;
    if (requestedReturn) {
      try {
        const parsed = new URL(requestedReturn);
        if (isAllowedOrigin(parsed.origin, this.allowedAppOrigins)) {
          returnTo = parsed.toString();
        } else {
          return Response.json({ error: "invalid_redirect_uri" }, { status: 400 });
        }
      } catch {
        return Response.json({ error: "invalid_redirect_uri" }, { status: 400 });
      }
    }
    const state = randomBase64Url(24);
    const stateHash = await sha256Hex(state);
    const codeVerifier = randomBase64Url(48);
    const nonce = randomBase64Url(24);
    const nowSec = Math.floor(Date.now() / 1_000);
    const db = indexDbPrimary(this.env);
    await db
      .prepare(
        `INSERT INTO oauth_provider_states
         (state_hash, provider, code_verifier, nonce, return_to, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        stateHash,
        provider,
        codeVerifier,
        nonce,
        returnTo,
        nowSec + AUTH_CODE_TTL_SECONDS,
        new Date().toISOString(),
      )
      .run();

    const callbackUrl = `${this.issuer}/v1/auth/oidc/${provider}/callback`;
    const sameSite = provider === "apple" ? "None" : "Lax";
    const stateCookie = `${OAUTH_STATE_COOKIE_NAME}=${stateHash}; Path=/; HttpOnly; Secure; SameSite=${sameSite}; Max-Age=${AUTH_CODE_TTL_SECONDS}`;

    let location: string | null = null;
    if (provider === "github" && this.env.GITHUB_CLIENT_ID) {
      const gh = new URL("https://github.com/login/oauth/authorize");
      gh.searchParams.set("client_id", this.env.GITHUB_CLIENT_ID);
      gh.searchParams.set("redirect_uri", callbackUrl);
      gh.searchParams.set("scope", "read:user user:email");
      gh.searchParams.set("state", state);
      location = gh.toString();
    } else if (provider === "apple" && this.env.APPLE_CLIENT_ID) {
      // Apple requires `response_mode=form_post` whenever `name` or `email` scope is requested.
      const apple = new URL("https://appleid.apple.com/auth/authorize");
      apple.searchParams.set("client_id", this.env.APPLE_CLIENT_ID);
      apple.searchParams.set("redirect_uri", callbackUrl);
      apple.searchParams.set("response_type", "code");
      apple.searchParams.set("response_mode", "form_post");
      apple.searchParams.set("scope", "name email");
      apple.searchParams.set("state", state);
      apple.searchParams.set("nonce", nonce);
      location = apple.toString();
    } else if (provider === "google" && this.env.GOOGLE_CLIENT_ID) {
      const google = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      google.searchParams.set("client_id", this.env.GOOGLE_CLIENT_ID);
      google.searchParams.set("redirect_uri", callbackUrl);
      google.searchParams.set("response_type", "code");
      google.searchParams.set("scope", "openid email profile");
      google.searchParams.set("state", state);
      google.searchParams.set("nonce", nonce);
      google.searchParams.set("code_challenge", await sha256Base64Url(codeVerifier));
      google.searchParams.set("code_challenge_method", "S256");
      location = google.toString();
    }
    if (!location) {
      return Response.json({ error: "provider_not_configured" }, { status: 404 });
    }
    return new Response(null, {
      status: 302,
      headers: {
        location,
        "set-cookie": stateCookie,
        "cache-control": "no-store",
      },
    });
  }

  private async handleProviderCallback(
    request: Request,
    provider: OpenConnectOAuthProvider,
    hint: ReturnType<typeof resolveDoLocationHint>,
  ): Promise<Response> {
    // Support BOTH `GET` (GitHub/Google) and `POST` (`application/x-www-form-urlencoded` Apple `form_post`).
    let code = "";
    let state = "";
    if (request.method.toUpperCase() === "POST") {
      const form = await this.readFormOrJson(request);
      code = String(form.code ?? "");
      state = String(form.state ?? "");
    } else {
      const url = new URL(request.url);
      code = url.searchParams.get("code") ?? "";
      state = url.searchParams.get("state") ?? "";
    }
    if (!code || !state) {
      return Response.json({ error: "missing_code_or_state" }, { status: 400 });
    }
    const stateHash = await sha256Hex(state);
    const cookieStateHash = this.readCookieValue(request, OAUTH_STATE_COOKIE_NAME);
    if (!cookieStateHash || !timingSafeEqual(cookieStateHash, stateHash)) {
      return Response.json({ error: "invalid_state" }, { status: 400 });
    }

    const db = indexDbPrimary(this.env);
    const stateRow = await db
      .prepare(`SELECT * FROM oauth_provider_states WHERE state_hash = ?`)
      .bind(stateHash)
      .first<{
        provider: string;
        code_verifier: string;
        nonce: string;
        return_to: string;
        expires_at: number;
      }>();
    if (!stateRow || stateRow.provider !== provider) {
      return Response.json({ error: "invalid_state" }, { status: 400 });
    }
    const delState = await db
      .prepare(`DELETE FROM oauth_provider_states WHERE state_hash = ?`)
      .bind(stateHash)
      .run();
    if ((delState.meta?.changes ?? 0) !== 1) {
      return Response.json({ error: "invalid_state" }, { status: 400 });
    }
    if (stateRow.expires_at <= Math.floor(Date.now() / 1_000)) {
      return Response.json({ error: "state_expired" }, { status: 400 });
    }

    let externalSub = "";
    let email: string | null = null;
    let displayName: string | null = null;
    let avatarUrl: string | null = null;

    if (provider === "github") {
      // Dedicated GitHub OAuth 2.0 adapter (GitHub does NOT issue OIDC ID tokens).
      const tokenRes = await this.fetchImpl("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({
          client_id: this.env.GITHUB_CLIENT_ID,
          client_secret: this.env.GITHUB_CLIENT_SECRET,
          code,
        }),
      });
      const tokenData = (await tokenRes.json()) as { readonly access_token?: string };
      if (!tokenData.access_token) {
        return Response.json({ error: "github_token_exchange_failed" }, { status: 502 });
      }
      const [userRes, emailsRes] = await Promise.all([
        this.fetchImpl("https://api.github.com/user", {
          headers: {
            authorization: `Bearer ${tokenData.access_token}`,
            "user-agent": "OpenConnect-Relay",
          },
        }),
        this.fetchImpl("https://api.github.com/user/emails", {
          headers: {
            authorization: `Bearer ${tokenData.access_token}`,
            "user-agent": "OpenConnect-Relay",
          },
        }),
      ]);
      const ghUser = (await userRes.json()) as {
        readonly id?: number;
        readonly name?: string;
        readonly login?: string;
        readonly avatar_url?: string;
      };
      const ghEmails = (await emailsRes.json().catch(() => [])) as ReadonlyArray<{
        readonly email: string;
        readonly primary: boolean;
        readonly verified: boolean;
      }>;
      if (!ghUser.id) return Response.json({ error: "github_user_failed" }, { status: 502 });
      externalSub = String(ghUser.id);
      displayName = ghUser.name ?? ghUser.login ?? null;
      avatarUrl = ghUser.avatar_url ?? null;
      const primaryVerified =
        ghEmails.find((e) => e.primary && e.verified) ?? ghEmails.find((e) => e.verified);
      email = primaryVerified?.email ?? null;
    } else if (provider === "google") {
      const tokenRes = await this.fetchImpl("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: this.env.GOOGLE_CLIENT_ID ?? "",
          client_secret: this.env.GOOGLE_CLIENT_SECRET ?? "",
          code,
          code_verifier: stateRow.code_verifier,
          grant_type: "authorization_code",
          redirect_uri: `${this.issuer}/v1/auth/oidc/google/callback`,
        }).toString(),
      });
      const tokenData = (await tokenRes.json().catch(() => ({}))) as {
        readonly access_token?: string;
      };
      if (!tokenRes.ok || !tokenData.access_token) {
        return Response.json({ error: "google_token_exchange_failed" }, { status: 502 });
      }
      const userInfoRes = await this.fetchImpl("https://openidconnect.googleapis.com/v1/userinfo", {
        headers: { authorization: `Bearer ${tokenData.access_token}` },
      });
      const userInfo = (await userInfoRes.json().catch(() => ({}))) as {
        readonly sub?: string;
        readonly email?: string;
        readonly email_verified?: boolean;
        readonly name?: string;
        readonly picture?: string;
      };
      if (!userInfoRes.ok || !userInfo.sub) {
        return Response.json({ error: "google_userinfo_failed" }, { status: 502 });
      }
      externalSub = userInfo.sub;
      email = userInfo.email_verified === true ? (userInfo.email ?? null) : null;
      displayName = userInfo.name ?? null;
      avatarUrl = userInfo.picture ?? null;
    } else if (provider === "apple") {
      const nowSec = Math.floor(Date.now() / 1_000);
      const clientSecret =
        this.env.APPLE_TEAM_ID &&
        this.env.APPLE_KEY_ID &&
        this.env.APPLE_PRIVATE_KEY_PEM?.includes("BEGIN")
          ? await signEs256Jwt({
              privateKeyPem: this.env.APPLE_PRIVATE_KEY_PEM,
              kid: this.env.APPLE_KEY_ID,
              payload: {
                iss: this.env.APPLE_TEAM_ID,
                iat: nowSec,
                exp: nowSec + 300,
                aud: "https://appleid.apple.com",
                sub: this.env.APPLE_CLIENT_ID ?? "",
              },
            })
          : (this.env.APPLE_PRIVATE_KEY_PEM ?? "");

      const tokenRes = await this.fetchImpl("https://appleid.apple.com/auth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: this.env.APPLE_CLIENT_ID ?? "",
          client_secret: clientSecret,
          code,
          grant_type: "authorization_code",
          redirect_uri: `${this.issuer}/v1/auth/oidc/apple/callback`,
        }).toString(),
      });
      const tokenData = (await tokenRes.json().catch(() => ({}))) as {
        readonly id_token?: string;
      };
      if (!tokenRes.ok || !tokenData.id_token) {
        return Response.json({ error: "apple_token_exchange_failed" }, { status: 502 });
      }
      const jwksRes = await this.fetchImpl("https://appleid.apple.com/auth/keys");
      if (!jwksRes.ok) {
        return Response.json({ error: "apple_jwks_failed" }, { status: 502 });
      }
      const jwks = (await jwksRes.json()) as {
        readonly keys: ReadonlyArray<JsonWebKey & { readonly kid?: string; readonly alg?: string }>;
      };
      const claims = await verifyJwksJwt<{
        readonly sub?: string;
        readonly email?: string;
        readonly nonce?: string;
      }>({
        token: tokenData.id_token,
        jwks,
        expectedIssuer: "https://appleid.apple.com",
        expectedAudience: this.env.APPLE_CLIENT_ID ?? "",
        nowEpochSeconds: nowSec,
      });
      if (!claims?.sub || claims.nonce !== stateRow.nonce) {
        return Response.json({ error: "apple_id_token_invalid" }, { status: 502 });
      }
      externalSub = claims.sub;
      email = claims.email ?? null;
    } else {
      return Response.json({ error: "provider_callback_unsupported" }, { status: 400 });
    }

    const existing = await db
      .prepare(`SELECT user_id FROM users_by_oidc WHERE provider = ? AND subject = ?`)
      .bind(provider, externalSub)
      .first<{ user_id: string }>();
    const userId = existing?.user_id ?? `usr_${randomBase64Url(16)}`;
    const nowIso = new Date().toISOString();

    if (!existing) {
      if (this.signupMode !== "open") {
        const rejectHeaders = new Headers({ "cache-control": "no-store" });
        rejectHeaders.append(
          "set-cookie",
          `${OAUTH_STATE_COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=${provider === "apple" ? "None" : "Lax"}; Max-Age=0`,
        );
        return Response.json(
          { error: "signup_restricted", signupMode: this.signupMode },
          { status: 403, headers: rejectHeaders },
        );
      }
      await db
        .prepare(
          `INSERT INTO users_by_oidc (provider, subject, user_id, email, created_at) VALUES (?, ?, ?, ?, ?)`,
        )
        .bind(provider, externalSub, userId, email, nowIso)
        .run();
    }

    const vault = getUserVaultStub(this.env, userId, hint);
    const ensureRes = await vault.fetch("https://vault.internal/internal/profile/ensure", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId, email, displayName, avatarUrl }),
    });
    if (ensureRes.status === 403) {
      return Response.json({ error: "account_deleted" }, { status: 403 });
    }
    await vault.fetch("https://vault.internal/internal/oauth/link", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider, subject: externalSub, email }),
    });

    const session = await this.issueSessionBundle({
      userId,
      clientId: "t3-web",
      scopes: ["openid", "profile", "email", "environment:connect", "environment:status"],
      locationHint: hint,
    });
    const headers = new Headers({
      location: stateRow.return_to,
      "cache-control": "no-store",
    });
    headers.append("set-cookie", session.setCookie);
    headers.append(
      "set-cookie",
      `${OAUTH_STATE_COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=${provider === "apple" ? "None" : "Lax"}; Max-Age=0`,
    );
    return new Response(null, { status: 302, headers });
  }

  private escapeHtml(value: string): string {
    return value
      .replace(/&/gu, "&amp;")
      .replace(/</gu, "&lt;")
      .replace(/>/gu, "&gt;")
      .replace(/"/gu, "&quot;")
      .replace(/'/gu, "&#39;");
  }

  private renderLoginHtmlResponse(returnTo: string, nonce: string): Response {
    const providers = this.enabledProviders();
    const providerLinks = providers
      .map((p) => {
        const href = `/v1/auth/oidc/${encodeURIComponent(p)}/start?redirect_uri=${encodeURIComponent(
          new URL(returnTo, this.issuer).toString(),
        )}`;
        return `<a class="btn" href="${this.escapeHtml(href)}">Continue with ${this.escapeHtml(p)}</a>`;
      })
      .join("");
    const safeReturnJson = JSON.stringify(returnTo).replace(/</gu, "\\u003c");
    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in — OpenConnect</title>
<style nonce="${nonce}">
body{font-family:system-ui,-apple-system,sans-serif;background:#0b0d12;color:#f3f4f6;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
main{width:100%;max-width:380px;padding:24px;border:1px solid #232734;border-radius:12px;background:#121620}
h1{font-size:18px;margin:0 0 16px}
.btn{display:block;width:100%;box-sizing:border-box;padding:10px 14px;margin:8px 0;border-radius:8px;border:1px solid #2e3446;background:#1b2130;color:#f3f4f6;text-align:center;text-decoration:none;font-size:14px;cursor:pointer}
.err{color:#fca5a5;font-size:13px;margin-top:10px}
</style>
</head>
<body>
<main>
<h1>Sign in to OpenConnect</h1>
<button id="passkey-btn" class="btn" type="button">Sign in with Passkey</button>
${providerLinks}
<div id="status" class="err" role="status"></div>
</main>
<script nonce="${nonce}">
(function(){
  const returnTo = ${safeReturnJson};
  const btn = document.getElementById("passkey-btn");
  const statusEl = document.getElementById("status");
  const b64uToBuf = (v) => {
    const pad = v.replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(pad + "=".repeat((4 - (pad.length % 4)) % 4));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  };
  const bufToB64u = (buf) => {
    const bytes = new Uint8Array(buf);
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/g, "");
  };
  btn.addEventListener("click", async () => {
    statusEl.textContent = "";
    try {
      const optRes = await fetch("/v1/auth/passkey/login/options", { method: "POST" });
      if (!optRes.ok) throw new Error("Failed to start passkey login");
      const { loginTicket, publicKey } = await optRes.json();
      publicKey.challenge = b64uToBuf(publicKey.challenge);
      const cred = await navigator.credentials.get({ publicKey });
      if (!cred) throw new Error("Cancelled");
      const resp = cred.response;
      const payload = {
        id: cred.id,
        response: {
          clientDataJSON: bufToB64u(resp.clientDataJSON),
          authenticatorData: bufToB64u(resp.authenticatorData),
          signature: bufToB64u(resp.signature),
        },
      };
      const verRes = await fetch("/v1/auth/passkey/login/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ loginTicket, credential: payload }),
      });
      if (!verRes.ok) throw new Error("Passkey verification failed");
      window.location.assign(returnTo);
    } catch (err) {
      statusEl.textContent = err instanceof Error ? err.message : "Sign-in failed";
    }
  });
})();
</script>
</body>
</html>`;
    return new Response(html, {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
        "referrer-policy": "no-referrer",
        "cache-control": "no-store",
      },
    });
  }

  private renderDeviceHtmlResponse(userCode: string, nonce: string): Response {
    const escapedCode = this.escapeHtml(userCode);
    const loginHref = this.escapeHtml(
      `/auth/login?return_to=${encodeURIComponent(
        userCode ? `/connect/device?user_code=${encodeURIComponent(userCode)}` : "/connect/device",
      )}`,
    );
    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize Device — OpenConnect</title>
<style nonce="${nonce}">
body{font-family:system-ui,-apple-system,sans-serif;background:#0b0d12;color:#f3f4f6;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
main{width:100%;max-width:380px;padding:24px;border:1px solid #232734;border-radius:12px;background:#121620}
h1{font-size:18px;margin:0 0 12px}
input{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:8px;border:1px solid #2e3446;background:#0b0d12;color:#f3f4f6;font-size:16px;letter-spacing:.08em;text-transform:uppercase;margin-bottom:12px}
.row{display:flex;gap:8px}
button{flex:1;padding:10px 14px;border-radius:8px;border:1px solid #2e3446;background:#1b2130;color:#f3f4f6;font-size:14px;cursor:pointer}
.msg{font-size:13px;margin-top:12px}
a{color:#93c5fd}
</style>
</head>
<body>
<main>
<h1>Authorize CLI Device</h1>
<input id="code-input" type="text" value="${escapedCode}" placeholder="ABCD-EFGH" autocomplete="off">
<div class="row">
<button id="approve-btn" type="button">Approve</button>
<button id="deny-btn" type="button">Deny</button>
</div>
<div id="status" class="msg" role="status"></div>
</main>
<script nonce="${nonce}">
(function(){
  const input = document.getElementById("code-input");
  const statusEl = document.getElementById("status");
  const loginHref = ${JSON.stringify(loginHref).replace(/</gu, "\\u003c")};
  async function submit(approve) {
    statusEl.textContent = "";
    const res = await fetch("/v1/auth/device/approve", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userCode: input.value, approve }),
    });
    if (res.status === 401) {
      window.location.assign(loginHref);
      return;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      statusEl.textContent = data.error || "Device authorization failed";
      return;
    }
    statusEl.textContent = approve ? "Device approved. You may close this window." : "Device denied.";
  }
  document.getElementById("approve-btn").addEventListener("click", () => submit(true));
  document.getElementById("deny-btn").addEventListener("click", () => submit(false));
})();
</script>
</body>
</html>`;
    return new Response(html, {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
        "referrer-policy": "no-referrer",
        "cache-control": "no-store",
      },
    });
  }
}
