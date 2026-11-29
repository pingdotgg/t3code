import { SignedExecutionEnvironmentDescriptor } from "@t3tools/contracts/openconnect";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import { stableStringify } from "@t3tools/shared/relaySigning";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export type LnaAddressSpace = "loopback" | "local";
export type GranularLnaPermissionName = "loopback-network" | "local-network";

export type LnaRequestInit = RequestInit & {
  readonly targetAddressSpace?: LnaAddressSpace;
};

export type LnaFetchFn = (input: string, init?: LnaRequestInit) => Promise<Response>;

export interface LnaPermissionsLike {
  query(descriptor: { readonly name: string }): Promise<{ readonly state: PermissionState }>;
}

export interface LnaDirectProbeInput {
  readonly origin: string;
  readonly expectedEnvironmentId: string;
  readonly pinnedEnvironmentPublicKey: string;
  readonly challenge?: string;
  readonly timeoutMs?: number;
  readonly maxClockSkewMs?: number;
  readonly nowMs?: number;
  readonly fetchFn?: LnaFetchFn;
  readonly permissions?: LnaPermissionsLike | null;
}

export type LnaDirectProbeResult =
  | {
      readonly ok: true;
      readonly origin: string;
      readonly addressSpace: LnaAddressSpace;
      readonly descriptor: SignedExecutionEnvironmentDescriptor;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "invalid_origin"
        | "permission_denied"
        | "network_error"
        | "http_error"
        | "invalid_descriptor"
        | "missing_identity_proof"
        | "challenge_mismatch"
        | "environment_mismatch"
        | "public_key_mismatch"
        | "expired_proof"
        | "invalid_signature";
      readonly permissionName?: GranularLnaPermissionName;
      readonly status?: number;
    };

const DEFAULT_LNA_PROBE_TIMEOUT_MS = 2_500;
const DEFAULT_MAX_CLOCK_SKEW_MS = 5 * 60_000;
const decodeSignedDescriptor = Schema.decodeUnknownOption(SignedExecutionEnvironmentDescriptor);
const textEncoder = new TextEncoder();

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function normalizePemToDer(pem: string): Uint8Array {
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

export function buildEnvironmentIdentityChallengeMessage(input: {
  readonly challenge: string;
  readonly environmentId: string;
  readonly environmentPublicKey: string;
  readonly issuedAt: string;
}): Uint8Array {
  return textEncoder.encode(
    `openconnect-env-identity-v1\n${stableStringify({
      challenge: input.challenge,
      environmentId: input.environmentId,
      environmentPublicKey: input.environmentPublicKey.trim(),
      issuedAt: input.issuedAt,
    })}`,
  );
}

function lnaTargetAddressSpace(hostname: string): LnaAddressSpace {
  return isLocalLoopbackHost(hostname) ? "loopback" : "local";
}

function granularLnaPermissionName(addressSpace: LnaAddressSpace): GranularLnaPermissionName {
  return addressSpace === "loopback" ? "loopback-network" : "local-network";
}

async function queryGranularLnaPermission(
  addressSpace: LnaAddressSpace,
  permissions: LnaPermissionsLike | null | undefined,
): Promise<PermissionState | "unsupported"> {
  const api =
    permissions === undefined
      ? (globalThis.navigator?.permissions as LnaPermissionsLike | undefined)
      : permissions;
  if (!api || typeof api.query !== "function") {
    return "unsupported";
  }
  // Query only the granular permission (`local-network` / `loopback-network`); never query `local-network-access`.
  const name = granularLnaPermissionName(addressSpace);
  try {
    const status = await api.query({ name });
    return status.state;
  } catch {
    return "unsupported";
  }
}

export async function probeLnaDirectEndpoint(
  input: LnaDirectProbeInput,
): Promise<LnaDirectProbeResult> {
  let targetUrl: URL;
  try {
    targetUrl = new URL(input.origin);
    if (targetUrl.protocol !== "http:" && targetUrl.protocol !== "https:") {
      return { ok: false, reason: "invalid_origin" };
    }
  } catch {
    return { ok: false, reason: "invalid_origin" };
  }

  const addressSpace = lnaTargetAddressSpace(targetUrl.hostname);
  const permissionName = granularLnaPermissionName(addressSpace);
  const permissionState = await queryGranularLnaPermission(addressSpace, input.permissions);
  if (permissionState === "denied") {
    return { ok: false, reason: "permission_denied", permissionName };
  }

  const challenge =
    input.challenge ?? Base64Url.encode(globalThis.crypto.getRandomValues(new Uint8Array(24)));
  const probeUrl = new URL("/.well-known/t3/environment", targetUrl.origin);
  probeUrl.searchParams.set("challenge", challenge);

  const fetchFn: LnaFetchFn =
    // @effect-diagnostics-next-line globalFetch:off - Browser LNA probe requires native fetch `targetAddressSpace` option.
    input.fetchFn ?? ((url, init) => globalThis.fetch(url, init as RequestInit));
  const controller = new AbortController();
  const timeoutMs = input.timeoutMs ?? DEFAULT_LNA_PROBE_TIMEOUT_MS;
  // @effect-diagnostics-next-line globalTimers:off - Bounded AbortController timeout for direct LAN probe.
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await fetchFn(probeUrl.toString(), {
      method: "GET",
      headers: { accept: "application/json" },
      signal: controller.signal,
      targetAddressSpace: addressSpace,
    });
  } catch {
    return { ok: false, reason: "network_error" };
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    return { ok: false, reason: "http_error", status: response.status };
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { ok: false, reason: "invalid_descriptor" };
  }

  const decoded = decodeSignedDescriptor(body);
  if (Option.isNone(decoded)) {
    return { ok: false, reason: "invalid_descriptor" };
  }

  const descriptor = decoded.value;
  if (descriptor.environmentId !== input.expectedEnvironmentId) {
    return { ok: false, reason: "environment_mismatch" };
  }
  if (!descriptor.identityProof) {
    return { ok: false, reason: "missing_identity_proof" };
  }

  const proof = descriptor.identityProof;
  if (proof.challenge !== challenge) {
    return { ok: false, reason: "challenge_mismatch" };
  }
  if (proof.environmentId !== input.expectedEnvironmentId) {
    return { ok: false, reason: "environment_mismatch" };
  }
  if (proof.environmentPublicKey.trim() !== input.pinnedEnvironmentPublicKey.trim()) {
    return { ok: false, reason: "public_key_mismatch" };
  }

  const issuedAtMs = Date.parse(proof.issuedAt);
  // @effect-diagnostics-next-line globalDate:off - Browser LNA probe runs outside Effect Clock context.
  const nowMs = input.nowMs ?? Date.now();
  const maxSkewMs = input.maxClockSkewMs ?? DEFAULT_MAX_CLOCK_SKEW_MS;
  if (!Number.isFinite(issuedAtMs) || Math.abs(nowMs - issuedAtMs) > maxSkewMs) {
    return { ok: false, reason: "expired_proof" };
  }

  const sigBytes = Base64Url.decode(proof.signature);
  if (sigBytes._tag !== "Success") {
    return { ok: false, reason: "invalid_signature" };
  }

  try {
    const verifyKey = await globalThis.crypto.subtle.importKey(
      "spki",
      toArrayBuffer(normalizePemToDer(input.pinnedEnvironmentPublicKey)),
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    const message = buildEnvironmentIdentityChallengeMessage({
      challenge: proof.challenge,
      environmentId: proof.environmentId,
      environmentPublicKey: proof.environmentPublicKey,
      issuedAt: proof.issuedAt,
    });
    const verified = await globalThis.crypto.subtle.verify(
      { name: "Ed25519" },
      verifyKey,
      toArrayBuffer(sigBytes.success),
      toArrayBuffer(message),
    );
    if (!verified) {
      return { ok: false, reason: "invalid_signature" };
    }
  } catch {
    return { ok: false, reason: "invalid_signature" };
  }

  return {
    ok: true,
    origin: targetUrl.origin,
    addressSpace,
    descriptor,
  };
}

export async function probeLnaDirectCandidates(input: {
  readonly candidates: ReadonlyArray<string>;
  readonly expectedEnvironmentId: string;
  readonly pinnedEnvironmentPublicKey: string;
  readonly allowInsecureHttp?: boolean;
  readonly timeoutMs?: number;
  readonly nowMs?: number;
  readonly fetchFn?: LnaFetchFn;
  readonly permissions?: LnaPermissionsLike | null;
}): Promise<Extract<LnaDirectProbeResult, { readonly ok: true }> | null> {
  const allowInsecure = input.allowInsecureHttp ?? true;
  const filtered = input.candidates.filter((candidate) => {
    try {
      const url = new URL(candidate);
      if (url.protocol === "https:") return true;
      if (url.protocol === "http:") {
        return allowInsecure || isLocalLoopbackHost(url.hostname);
      }
      return false;
    } catch {
      return false;
    }
  });
  for (const origin of filtered) {
    const result = await probeLnaDirectEndpoint({
      origin,
      expectedEnvironmentId: input.expectedEnvironmentId,
      pinnedEnvironmentPublicKey: input.pinnedEnvironmentPublicKey,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
      ...(input.fetchFn ? { fetchFn: input.fetchFn } : {}),
      ...(input.permissions !== undefined ? { permissions: input.permissions } : {}),
    });
    if (result.ok) {
      return result;
    }
  }
  return null;
}
