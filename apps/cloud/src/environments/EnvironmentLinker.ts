import type { CabriCodeSignInFacts } from "@t3tools/contracts/cabricodeCloud";
import {
  RelayEnvironmentLinkProofInvalidReason,
  RelayEnvironmentLinkProofPayload,
  type RelayEnvironmentLinkRequest,
  type RelayManagedEndpoint,
  type RelayManagedEndpointRuntimeConfig,
} from "@t3tools/contracts/relay";
import { decodeRelayJwt, RELAY_LINK_PROOF_TYP, verifyRelayJwt } from "@t3tools/shared/relayJwt";
import * as Context from "effect/Context";
import * as Signature from "effect/crypto/Signature";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import type { AuditHeaders } from "../auth/audit.ts";
import * as DpopProofs from "../auth/DpopProofs.ts";
import type { OrgPolicyRefused } from "../auth/orgAccessPolicy.ts";
import * as RelayTokens from "../auth/RelayTokens.ts";
import * as CloudConfig from "../config.ts";
import type * as CloudDb from "../db.ts";
import * as EnvironmentLinks from "./EnvironmentLinks.ts";

export class EnvironmentLinkProofExpired extends Schema.TaggedError<EnvironmentLinkProofExpired>()(
  "EnvironmentLinkProofExpired",
  { environmentId: Schema.String },
) {
  override get message(): string {
    return `Environment '${this.environmentId}' link proof expired`;
  }
}

export class EnvironmentLinkProofInvalid extends Schema.TaggedError<EnvironmentLinkProofInvalid>()(
  "EnvironmentLinkProofInvalid",
  { reason: RelayEnvironmentLinkProofInvalidReason, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Environment link proof is invalid: ${this.reason}`;
  }
}

export type EnvironmentLinkError =
  | EnvironmentLinkProofExpired
  | EnvironmentLinkProofInvalid
  | OrgPolicyRefused
  | CloudDb.CloudDbError;

/** Turns a machine's signed link proof into an active link of the user who asked for it. */
export class EnvironmentLinker extends Context.Service<
  EnvironmentLinker,
  {
    readonly link: (input: {
      readonly userId: string;
      readonly activeOrganizationId: string | null;
      readonly signIn: CabriCodeSignInFacts;
      readonly headers: AuditHeaders;
      readonly request: RelayEnvironmentLinkRequest;
    }) => Effect.Effect<
      {
        readonly environmentId: RelayEnvironmentLinkProofPayload["environmentId"];
        readonly endpoint: RelayManagedEndpoint;
        readonly endpointRuntime: RelayManagedEndpointRuntimeConfig | null;
        readonly environmentCredential: string;
      },
      EnvironmentLinkError
    >;
  }
>()("@cabricode/cloud/environments/EnvironmentLinker") {}

const decodeProof = Schema.decodeUnknownEffect(RelayEnvironmentLinkProofPayload);

const invalid = (reason: RelayEnvironmentLinkProofInvalidReason) => (cause?: unknown) =>
  new EnvironmentLinkProofInvalid({ reason, cause });

const LOOPBACK = /^(?:127\.0\.0\.1|localhost|\[?::1\]?)$/i;

const allowsRequested = (
  { scopes }: RelayEnvironmentLinkProofPayload,
  request: RelayEnvironmentLinkRequest,
) =>
  (!request.managedTunnelsEnabled || scopes.includes("managed_tunnels")) &&
  (!(request.notificationsEnabled || request.liveActivitiesEnabled) ||
    scopes.includes("agent_activity_notifications"));

export const layer = Layer.effect(
  EnvironmentLinker,
  Effect.gen(function* () {
    const links = yield* EnvironmentLinks.EnvironmentLinks;
    const proofs = yield* DpopProofs.DpopProofs;
    const relayTokens = yield* RelayTokens.RelayTokens;
    const config = yield* CloudConfig.CloudConfig;
    const signature = yield* Signature.Signature;

    return EnvironmentLinker.of({
      link: Effect.fn("EnvironmentLinker.link")(function* ({ request, ...caller }) {
        const { proof: token, ...capabilities } = request;
        const candidate = yield* decodeRelayJwt(token).pipe(
          Effect.flatMap(decodeProof),
          Effect.mapError(invalid("invalid_signature_or_scope")),
        );
        const now = yield* DateTime.now;
        if (candidate.exp * 1_000 <= now.epochMilliseconds) {
          return yield* new EnvironmentLinkProofExpired({ environmentId: candidate.environmentId });
        }
        const proof = yield* verifyRelayJwt(RelayEnvironmentLinkProofPayload, {
          publicKey: candidate.environmentPublicKey,
          token,
          typ: RELAY_LINK_PROOF_TYP,
          issuer: `t3-env:${candidate.environmentId}`,
          audience: config.publicOrigin,
        }).pipe(
          Effect.provideService(Signature.Signature, signature),
          Effect.mapError(invalid("invalid_signature_or_scope")),
        );
        if (proof.sub !== proof.environmentId || !allowsRequested(proof, request)) {
          return yield* invalid("invalid_signature_or_scope")();
        }
        if (proof.descriptor.environmentId !== proof.environmentId) {
          return yield* invalid("descriptor_mismatch")();
        }
        const challenge = yield* relayTokens.verifyLinkChallenge({
          token: proof.challenge,
          userId: caller.userId,
          request: capabilities,
        });
        if (challenge === null) return yield* invalid("challenge_invalid")();
        if (request.managedTunnelsEnabled && !LOOPBACK.test(proof.origin.localHttpHost.trim())) {
          return yield* invalid("origin_not_allowed")();
        }
        const expiresAtEpochSeconds = proof.exp + 60;
        const freshProof = yield* proofs.consume({
          thumbprint: proof.environmentPublicKey,
          jti: proof.jti,
          iat: proof.iat,
          expiresAtEpochSeconds,
        });
        if (!freshProof) return yield* invalid("replayed_nonce")();
        const freshChallenge = yield* proofs.consume({
          thumbprint: "environment-link-challenge",
          jti: challenge.jti,
          iat: challenge.iat,
          expiresAtEpochSeconds: challenge.exp + 60,
        });
        if (!freshChallenge) return yield* invalid("challenge_invalid")();

        const linked = yield* links
          .link({
            ...caller,
            environmentId: proof.environmentId,
            label: proof.descriptor.label,
            publicKey: proof.environmentPublicKey,
            origin: request.managedTunnelsEnabled ? proof.origin : null,
            endpoint: proof.endpoint,
          })
          .pipe(
            Effect.catchTags({
              EnvironmentKeyMismatch: (cause) =>
                Effect.fail(invalid("environment_key_mismatch")(cause)),
            }),
          );
        return {
          environmentId: proof.environmentId,
          endpoint: linked.endpoint,
          endpointRuntime: linked.runtime,
          environmentCredential: linked.credential,
        };
      }),
    });
  }),
);
