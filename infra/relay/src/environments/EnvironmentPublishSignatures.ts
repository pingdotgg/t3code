import {
  RelayAgentActivityPublishProofPayload,
  RelayAgentActivityPublishProofInvalidReason,
  type RelayAgentActivityPublishRequest,
} from "@t3tools/contracts/relay";
import {
  decodeRelayJwt,
  normalizeRelayIssuer,
  RELAY_ACTIVITY_PUBLISH_TYP,
  verifyRelayJwt,
} from "@t3tools/shared/relayJwt";
import { stableStringify } from "@t3tools/shared/relaySigning";
import * as Context from "effect/Context";
import * as Signature from "effect/crypto/Signature";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as RelayConfiguration from "../Config.ts";

export class EnvironmentPublishSignatureExpired extends Schema.TaggedError<EnvironmentPublishSignatureExpired>()(
  "EnvironmentPublishSignatureExpired",
  {
    environmentId: Schema.String,
    threadId: Schema.String,
    expiresAt: Schema.String,
  },
) {
  override get message(): string {
    return `Environment '${this.environmentId}' publish signature for thread '${this.threadId}' expired at ${this.expiresAt}`;
  }
}

export class EnvironmentPublishSignatureInvalid extends Schema.TaggedError<EnvironmentPublishSignatureInvalid>()(
  "EnvironmentPublishSignatureInvalid",
  {
    environmentId: Schema.String,
    threadId: Schema.String,
    reason: RelayAgentActivityPublishProofInvalidReason,
    stage: Schema.Literals(["decode_token", "verify_proof", "validate_claims"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Environment '${this.environmentId}' publish signature for thread '${this.threadId}' is invalid during ${this.stage}: ${this.reason}`;
  }
}

export type EnvironmentPublishSignatureError =
  | EnvironmentPublishSignatureExpired
  | EnvironmentPublishSignatureInvalid;

export class EnvironmentPublishSignatures extends Context.Service<
  EnvironmentPublishSignatures,
  {
    /** Does not detect reuse: `AgentActivityRows.write` refuses a proof it already applied. */
    readonly verify: (input: {
      readonly environmentId: string;
      readonly environmentPublicKey: string;
      readonly threadId: string;
      readonly request: RelayAgentActivityPublishRequest;
    }) => Effect.Effect<
      { readonly jti: string; readonly issuedAtSeconds: number },
      EnvironmentPublishSignatureError
    >;
  }
>()("t3code-relay/environments/EnvironmentPublishSignatures") {}

// The activity row stores each recent `jti`; hosts send UUIDs.
const MAX_PROOF_JTI_LENGTH = 255;

/** The same check for a relay request and for an update that arrives over a host's socket. */
export const verifyPublish = Effect.fn("relay.environment_publish_signatures.verify")(
  function* (input: {
    readonly relayIssuer: string;
    readonly environmentId: string;
    readonly environmentPublicKey: string;
    readonly threadId: string;
    readonly request: RelayAgentActivityPublishRequest;
  }) {
    yield* Effect.annotateCurrentSpan({
      "relay.environment_id": input.environmentId,
      "relay.thread_id": input.threadId,
    });
    const now = yield* DateTime.now;
    const decoded = yield* decodeRelayJwt(input.request.proof).pipe(
      Effect.mapError(
        (cause) =>
          new EnvironmentPublishSignatureInvalid({
            environmentId: input.environmentId,
            threadId: input.threadId,
            reason: "invalid_signature_or_payload",
            stage: "decode_token",
            cause,
          }),
      ),
    );
    if (
      typeof decoded.exp === "number" &&
      decoded.exp <= Math.floor(now.epochMilliseconds / 1_000)
    ) {
      return yield* new EnvironmentPublishSignatureExpired({
        environmentId: input.environmentId,
        threadId: input.threadId,
        expiresAt: DateTime.formatIso(DateTime.makeUnsafe(decoded.exp * 1_000)),
      });
    }
    const proof = yield* verifyRelayJwt(RelayAgentActivityPublishProofPayload, {
      publicKey: input.environmentPublicKey,
      token: input.request.proof,
      typ: RELAY_ACTIVITY_PUBLISH_TYP,
      issuer: `t3-env:${input.environmentId}`,
      audience: normalizeRelayIssuer(input.relayIssuer),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new EnvironmentPublishSignatureInvalid({
            environmentId: input.environmentId,
            threadId: input.threadId,
            reason: "invalid_signature_or_payload",
            stage: "verify_proof",
            cause,
          }),
      ),
    );
    if (
      proof.environmentId !== input.environmentId ||
      proof.threadId !== input.threadId ||
      proof.sub !== input.environmentId ||
      proof.jti.length > MAX_PROOF_JTI_LENGTH ||
      stableStringify(proof.state) !== stableStringify(input.request.state) ||
      (input.request.state !== null &&
        (input.request.state.environmentId !== input.environmentId ||
          input.request.state.threadId !== input.threadId))
    ) {
      return yield* new EnvironmentPublishSignatureInvalid({
        environmentId: input.environmentId,
        threadId: input.threadId,
        reason: "invalid_signature_or_payload",
        stage: "validate_claims",
      });
    }
    return { jti: proof.jti, issuedAtSeconds: proof.iat };
  },
);

const make = Effect.gen(function* () {
  const { relayIssuer } = yield* RelayConfiguration.RelayConfiguration;
  const signature = yield* Signature.Signature;

  return EnvironmentPublishSignatures.of({
    verify: Effect.fnUntraced(function* (input) {
      return yield* verifyPublish({ ...input, relayIssuer }).pipe(
        Effect.provideService(Signature.Signature, signature),
      );
    }),
  });
});

export const layer = Layer.effect(EnvironmentPublishSignatures, make);
