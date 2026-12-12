// Approval proofs: the device's relay DPoP key signs one approval, bound to the exact request it
// lets through. `@t3tools/shared/approvalProof` verifies them; only types come from it, so clients
// do not bundle the verifier's curve code.
import type {
  ApprovalProofClaims,
  ApprovalProofHeader,
  ApprovalProofRequest,
} from "@t3tools/shared/approvalProof";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";

import type { DpopProofKey } from "./dpopProof.ts";

const utf8 = (value: string) => new TextEncoder().encode(value);
const encodeSegment = (value: unknown) => Base64Url.encode(utf8(JSON.stringify(value)));

export const createApprovalProof = Effect.fn("ApprovalProof.createApprovalProof")(
  function* (input: { readonly request: ApprovalProofRequest; readonly key: DpopProofKey }) {
    // Rebuilt member by member: the verifier refuses any member it does not expect.
    const { kty, crv, x, y } = input.key.publicJwk;
    const header: ApprovalProofHeader = {
      typ: "t3-approval+jwt",
      alg: "ES256",
      jwk: { kty, crv, x, y },
    };
    const { approvalId, service, zone, verb, host, path, bodySha256, expiresAt } = input.request;
    const claims: ApprovalProofClaims = {
      approvalId,
      service,
      zone,
      verb,
      host,
      path,
      bodySha256,
      expiresAt,
      jti: yield* (yield* SecureRandom.SecureRandom).uuidV4(),
      iat: Math.floor((yield* Clock.currentTimeMillis) / 1_000),
    };
    const signingInput = `${encodeSegment(header)}.${encodeSegment(claims)}`;
    const signature = yield* input.key.sign(utf8(signingInput));
    return `${signingInput}.${Base64Url.encode(signature)}`;
  },
);
