import {
  RelayAgentActivityBatchPublishProofPayload,
  RelayAgentActivityPublishProofPayload,
  RelayAgentActivityPublishProofInvalidReason,
  type RelayAgentActivityBatchPublishRequest,
  type RelayAgentActivityPublishRequest,
  type RelayAgentActivityUpdate,
} from "@t3tools/contracts/relay";
import {
  decodeRelayJwt,
  normalizeRelayIssuer,
  RELAY_ACTIVITY_BATCH_PUBLISH_TYP,
  RELAY_ACTIVITY_PUBLISH_TYP,
  verifyRelayJwt,
} from "@t3tools/shared/relayJwt";
import { stableStringify } from "@t3tools/shared/relaySigning";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Signature from "effect/crypto/Signature";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as DpopProofs from "../auth/DpopProofs.ts";
import * as RelayConfiguration from "../Config.ts";

const describeThread = (threadId: string | null) =>
  threadId === null ? "a batch" : `thread '${threadId}'`;

export class EnvironmentPublishSignatureExpired extends Schema.TaggedError<EnvironmentPublishSignatureExpired>()(
  "EnvironmentPublishSignatureExpired",
  {
    environmentId: Schema.String,
    /** Null for a batch, whose proof covers several threads. */
    threadId: Schema.NullOr(Schema.String),
    expiresAt: Schema.String,
  },
) {
  override get message(): string {
    return `Environment '${this.environmentId}' publish signature for ${describeThread(this.threadId)} expired at ${this.expiresAt}`;
  }
}

export class EnvironmentPublishSignatureInvalid extends Schema.TaggedError<EnvironmentPublishSignatureInvalid>()(
  "EnvironmentPublishSignatureInvalid",
  {
    environmentId: Schema.String,
    threadId: Schema.NullOr(Schema.String),
    reason: RelayAgentActivityPublishProofInvalidReason,
    stage: Schema.Literals([
      "decode_token",
      "verify_proof",
      "validate_claims",
      "validate_expiration",
      "generate_replay_thumbprint",
      "consume_nonce",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Environment '${this.environmentId}' publish signature for ${describeThread(this.threadId)} is invalid during ${this.stage}: ${this.reason}`;
  }
}

export type EnvironmentPublishSignatureError =
  | EnvironmentPublishSignatureExpired
  | EnvironmentPublishSignatureInvalid
  | DpopProofs.DpopProofReplayPersistenceError;

export class EnvironmentPublishSignatures extends Context.Service<
  EnvironmentPublishSignatures,
  {
    readonly verify: (input: {
      readonly environmentId: string;
      readonly environmentPublicKey: string;
      readonly threadId: string;
      readonly request: RelayAgentActivityPublishRequest;
    }) => Effect.Effect<void, EnvironmentPublishSignatureError>;
    /** Returns the updates the proof carries; the request body holds nothing else. */
    readonly verifyBatch: (input: {
      readonly environmentId: string;
      readonly environmentPublicKey: string;
      readonly request: RelayAgentActivityBatchPublishRequest;
    }) => Effect.Effect<ReadonlyArray<RelayAgentActivityUpdate>, EnvironmentPublishSignatureError>;
  }
>()("t3code-relay/environments/EnvironmentPublishSignatures") {}

function environmentPublishReplayThumbprintData(input: {
  readonly environmentId: string;
  readonly environmentPublicKey: string;
}) {
  return new TextEncoder().encode(
    stableStringify({
      environmentId: input.environmentId,
      environmentPublicKey: input.environmentPublicKey,
    }),
  );
}

const formatEnvironmentPublishReplayThumbprint = (digest: Uint8Array) =>
  `env-publish:${Base64Url.encode(digest)}`;

const make = Effect.gen(function* () {
  const proofReplay = yield* DpopProofs.DpopProofReplay;
  const config = yield* RelayConfiguration.RelayConfiguration;
  const crypto = yield* Digest.Digest;
  const signature = yield* Signature.Signature;

  const verifyProof = Effect.fnUntraced(function* <
    P extends { readonly jti: string; readonly iat: number; readonly exp: number },
  >(input: {
    readonly environmentId: string;
    readonly environmentPublicKey: string;
    readonly threadId: string | null;
    readonly token: string;
    readonly typ: string;
    readonly schema: Schema.Codec<P, unknown>;
    readonly claimsValid: (proof: P) => boolean;
  }) {
    const invalid = (
      stage: EnvironmentPublishSignatureInvalid["stage"],
      reason: EnvironmentPublishSignatureInvalid["reason"] = "invalid_signature_or_payload",
      cause?: unknown,
    ) =>
      new EnvironmentPublishSignatureInvalid({
        environmentId: input.environmentId,
        threadId: input.threadId,
        reason,
        stage,
        ...(cause === undefined ? {} : { cause }),
      });
    const now = yield* DateTime.now;
    const decoded = yield* decodeRelayJwt(input.token).pipe(
      Effect.mapError((cause) => invalid("decode_token", undefined, cause)),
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
    const proof = yield* verifyRelayJwt(input.schema, {
      publicKey: input.environmentPublicKey,
      token: input.token,
      typ: input.typ,
      issuer: `t3-env:${input.environmentId}`,
      audience: normalizeRelayIssuer(config.relayIssuer),
    }).pipe(
      Effect.provideService(Signature.Signature, signature),
      Effect.mapError((cause) => invalid("verify_proof", undefined, cause)),
    );
    if (!input.claimsValid(proof)) {
      return yield* invalid("validate_claims");
    }
    const expiresAt = DateTime.make(proof.exp * 1_000);
    if (expiresAt._tag === "None") {
      return yield* invalid("validate_expiration");
    }
    const thumbprint = yield* crypto
      .digest(
        Digest.sha256,
        environmentPublishReplayThumbprintData({
          environmentId: input.environmentId,
          environmentPublicKey: input.environmentPublicKey,
        }),
      )
      .pipe(
        Effect.map(formatEnvironmentPublishReplayThumbprint),
        Effect.mapError((cause) => invalid("generate_replay_thumbprint", undefined, cause)),
      );
    const consumedNonce = yield* proofReplay.consume({
      thumbprint,
      jti: proof.jti,
      iat: proof.iat,
      expiresAt: expiresAt.value,
    });
    if (!consumedNonce) {
      return yield* invalid("consume_nonce", "replayed_nonce");
    }
    return proof;
  });

  return EnvironmentPublishSignatures.of({
    verify: Effect.fn("relay.environment_publish_signatures.verify")(function* (input) {
      yield* Effect.annotateCurrentSpan({
        "relay.environment_id": input.environmentId,
        "relay.thread_id": input.threadId,
      });
      yield* verifyProof({
        environmentId: input.environmentId,
        environmentPublicKey: input.environmentPublicKey,
        threadId: input.threadId,
        token: input.request.proof,
        typ: RELAY_ACTIVITY_PUBLISH_TYP,
        schema: RelayAgentActivityPublishProofPayload,
        claimsValid: (proof) =>
          proof.environmentId === input.environmentId &&
          proof.threadId === input.threadId &&
          proof.sub === input.environmentId &&
          stableStringify(proof.state) === stableStringify(input.request.state) &&
          (input.request.state === null ||
            (input.request.state.environmentId === input.environmentId &&
              input.request.state.threadId === input.threadId)),
      });
    }),

    verifyBatch: Effect.fn("relay.environment_publish_signatures.verify_batch")(function* (input) {
      yield* Effect.annotateCurrentSpan({ "relay.environment_id": input.environmentId });
      const proof = yield* verifyProof({
        environmentId: input.environmentId,
        environmentPublicKey: input.environmentPublicKey,
        threadId: null,
        token: input.request.proof,
        typ: RELAY_ACTIVITY_BATCH_PUBLISH_TYP,
        schema: RelayAgentActivityBatchPublishProofPayload,
        claimsValid: (proof) =>
          proof.environmentId === input.environmentId &&
          proof.sub === input.environmentId &&
          new Set(proof.updates.map((update) => update.threadId)).size === proof.updates.length &&
          proof.updates.every(
            (update) =>
              update.state === null ||
              (update.state.environmentId === input.environmentId &&
                update.state.threadId === update.threadId),
          ),
      });
      yield* Effect.annotateCurrentSpan({
        "relay.agent_activity.batch_size": proof.updates.length,
      });
      return proof.updates;
    }),
  });
});

export const layer = Layer.effect(EnvironmentPublishSignatures, make);
