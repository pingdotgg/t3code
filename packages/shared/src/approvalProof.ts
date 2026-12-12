/**
 * Device-signed approval proofs: a compact ES256 JWS that binds one approval to the exact request it
 * lets through, signed with the device's relay DPoP key. Its own `typ` keeps the two apart: a
 * `dpop+jwt` from the same key never verifies here, and an approval proof never passes as DPoP.
 *
 * @module approvalProof
 */
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  computeDpopJwkThumbprint,
  DPOP_MAX_CLOCK_SKEW_SECONDS,
  verifyEs256Signature,
} from "./dpop.ts";
import { DpopPublicJwk } from "./dpopCommon.ts";

const APPROVAL_PROOF_TYP = "t3-approval+jwt";

/** What the approver let through. A proof verifies only against this exact request. */
export const ApprovalProofRequest = Schema.Struct({
  approvalId: Schema.String,
  service: Schema.String,
  zone: Schema.String,
  verb: Schema.String,
  host: Schema.String,
  path: Schema.String,
  bodySha256: Schema.String,
  /** Epoch seconds, on the verifier's clock: the proof is refused from this second on. */
  expiresAt: Schema.Int,
});
export type ApprovalProofRequest = typeof ApprovalProofRequest.Type;

const ApprovalProofClaims = Schema.Struct({
  ...ApprovalProofRequest.fields,
  jti: Schema.String.check(Schema.isNonEmpty()),
  iat: Schema.Int,
});
export type ApprovalProofClaims = typeof ApprovalProofClaims.Type;

export interface ApprovalProofHeader {
  readonly typ: typeof APPROVAL_PROOF_TYP;
  readonly alg: "ES256";
  readonly jwk: DpopPublicJwk;
}

// Exactly these members: a private `d`, an extra header parameter or an unsigned-for claim fails.
const strict = { onExcessProperty: "error" } as const;
const decodeHeader = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ typ: Schema.String, alg: Schema.Literal("ES256"), jwk: DpopPublicJwk }),
  ),
  strict,
);
const decodeClaims = Schema.decodeUnknownOption(Schema.fromJsonString(ApprovalProofClaims), strict);

const decodeSegment = <A>(segment: string, decode: (json: string) => Option.Option<A>) => {
  const json = Base64Url.decodeString(segment);
  return Result.isSuccess(json) ? decode(json.success) : Option.none<A>();
};

const REQUEST_FIELDS = Object.keys(ApprovalProofRequest.fields) as ReadonlyArray<
  keyof ApprovalProofRequest
>;

export type ApprovalProofFailureCode =
  | "missing_proof"
  | "malformed_proof"
  | "wrong_type"
  | "untrusted_key"
  | "invalid_signature"
  | "request_mismatch"
  | "expired"
  | "time_window"
  | "replayed";

export type ApprovalProofVerificationResult =
  | { readonly ok: true; readonly thumbprint: string; readonly jti: string; readonly iat: number }
  | { readonly ok: false; readonly code: ApprovalProofFailureCode; readonly reason: string };

const fail = (code: ApprovalProofFailureCode, reason: string) =>
  ({ ok: false, code, reason }) as const;

function signatureVerifies(jwk: DpopPublicJwk, signingInput: string, signature: string) {
  try {
    return verifyEs256Signature(jwk, signingInput, signature);
  } catch {
    return false;
  }
}

export function verifyApprovalProof(input: {
  readonly proof: string | null | undefined;
  readonly expected: ApprovalProofRequest;
  /** RFC 7638 thumbprints of the device keys allowed to approve. */
  readonly trustedThumbprints: ReadonlySet<string>;
  readonly nowEpochSeconds: number;
  /**
   * Records `jti` until `expiresAt` and returns whether this is its first use. Called last, only
   * for a proof that passed every other check, so a forged proof cannot spend a real one's `jti`.
   */
  readonly consumeJti: (jti: string, expiresAt: number) => boolean;
}): ApprovalProofVerificationResult {
  if (!input.proof) return fail("missing_proof", "Missing approval proof.");
  const parts = input.proof.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    return fail("malformed_proof", "Invalid approval proof compact JWT.");
  }

  const header = decodeSegment(parts[0], decodeHeader);
  if (Option.isNone(header)) return fail("malformed_proof", "Invalid approval proof header.");
  if (header.value.typ !== APPROVAL_PROOF_TYP) {
    return fail("wrong_type", `Expected a ${APPROVAL_PROOF_TYP} proof.`);
  }
  const claims = decodeSegment(parts[1], decodeClaims);
  if (Option.isNone(claims)) return fail("malformed_proof", "Invalid approval proof payload.");

  const thumbprint = computeDpopJwkThumbprint(header.value.jwk);
  if (!input.trustedThumbprints.has(thumbprint)) {
    return fail("untrusted_key", "Approval proof is not signed by a trusted approver.");
  }
  if (!signatureVerifies(header.value.jwk, `${parts[0]}.${parts[1]}`, parts[2])) {
    return fail("invalid_signature", "Invalid approval proof signature.");
  }

  const mismatch = REQUEST_FIELDS.find((field) => claims.value[field] !== input.expected[field]);
  if (mismatch !== undefined) {
    return fail("request_mismatch", `Approval proof ${mismatch} does not match the request.`);
  }
  if (input.nowEpochSeconds >= claims.value.expiresAt) {
    return fail("expired", "Approval proof has expired.");
  }
  if (claims.value.iat > input.nowEpochSeconds + DPOP_MAX_CLOCK_SKEW_SECONDS) {
    return fail("time_window", "Approval proof was issued in the future.");
  }
  if (!input.consumeJti(claims.value.jti, claims.value.expiresAt)) {
    return fail("replayed", "Approval proof was already used.");
  }
  return { ok: true, thumbprint, jti: claims.value.jti, iat: claims.value.iat };
}
