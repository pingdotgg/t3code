import {
  RelayEnvironmentLinkProofPayload,
  RelayEnvironmentLinkProofInvalidReason,
  ENVIRONMENT_LINK_LIMIT,
  type RelayEnvironmentLinkRequest,
} from "@t3tools/contracts/relay";
import {
  decodeRelayJwt,
  normalizeRelayIssuer,
  RELAY_LINK_PROOF_TYP,
  verifyRelayJwt,
} from "@t3tools/shared/relayJwt";
import * as Context from "effect/Context";
import * as Signature from "effect/crypto/Signature";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlError from "effect/sql/SqlError";

import * as DpopProofs from "../auth/DpopProofs.ts";
import * as RelayTokens from "../auth/RelayTokens.ts";
import * as RelayDb from "../db.ts";
import * as EnvironmentCredentials from "./EnvironmentCredentials.ts";
import * as EnvironmentLinks from "./EnvironmentLinks.ts";
import * as ManagedEndpointProvider from "./ManagedEndpointProvider.ts";
import * as RelayConfiguration from "../Config.ts";

// Matches `verifyRelayJwt`, which accepts a challenge for this long past its expiry.
const LINK_CHALLENGE_CLOCK_TOLERANCE_SECONDS = 60;

export class EnvironmentLinkProofExpired extends Schema.TaggedError<EnvironmentLinkProofExpired>()(
  "EnvironmentLinkProofExpired",
  {
    userId: Schema.String,
    environmentId: Schema.String,
    expiresAt: Schema.String,
  },
) {
  override get message(): string {
    return `Environment '${this.environmentId}' link proof expired at ${this.expiresAt}`;
  }
}

export class EnvironmentLinkProofInvalid extends Schema.TaggedError<EnvironmentLinkProofInvalid>()(
  "EnvironmentLinkProofInvalid",
  {
    userId: Schema.String,
    environmentId: Schema.String,
    reason: RelayEnvironmentLinkProofInvalidReason,
    stage: Schema.Literals([
      "decode_token",
      "decode_payload",
      "verify_proof",
      "authorize_capabilities",
      "validate_descriptor",
      "verify_challenge",
      "validate_expiration",
      "consume_proof_nonce",
      "consume_challenge_nonce",
      "validate_origin",
      "validate_existing_link",
      "validate_endpoint",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Environment '${this.environmentId}' link proof is invalid during ${this.stage}: ${this.reason}`;
  }
}

export class EnvironmentLinkCountExceeded extends Schema.TaggedError<EnvironmentLinkCountExceeded>()(
  "EnvironmentLinkCountExceeded",
  { userId: Schema.String, environmentId: Schema.String },
) {
  override get message(): string {
    return `User '${this.userId}' already has ${ENVIRONMENT_LINK_LIMIT} linked environments`;
  }
}

export type EnvironmentLinkError =
  | EnvironmentLinkCountExceeded
  | EnvironmentLinks.EnvironmentLinkListPersistenceError
  | EnvironmentLinkProofExpired
  | EnvironmentLinkProofInvalid
  | DpopProofs.DpopProofReplayPersistenceError
  | EnvironmentLinks.EnvironmentLinkUpsertPersistenceError
  | EnvironmentLinks.EnvironmentLinkLookupPersistenceError
  | ManagedEndpointProvider.ManagedEndpointDeprovisioningFailed
  | EnvironmentCredentials.EnvironmentCredentialCreatePersistenceError
  | ManagedEndpointProvider.ManagedEndpointProviderError;

export class EnvironmentLinker extends Context.Service<
  EnvironmentLinker,
  {
    readonly link: (input: {
      readonly userId: string;
      readonly request: RelayEnvironmentLinkRequest;
    }) => Effect.Effect<
      {
        readonly environmentId: RelayEnvironmentLinkProofPayload["environmentId"];
        readonly endpoint: RelayEnvironmentLinkProofPayload["endpoint"];
        readonly endpointRuntime:
          | ManagedEndpointProvider.ManagedEndpointProvisioningResult["runtime"]
          | null;
        readonly environmentCredential: string;
        readonly directAccess: boolean;
        /** Set when the account had no tunnel left, so the link was saved without one. */
        readonly tunnelLimitReached?: number;
      },
      EnvironmentLinkError
    >;
  }
>()("t3code-relay/environments/EnvironmentLinker") {}

const decodeProof = Schema.decodeUnknownEffect(RelayEnvironmentLinkProofPayload);

function proofAuthorizesRequestedCapabilities(
  proof: RelayEnvironmentLinkProofPayload,
  request: RelayEnvironmentLinkRequest,
): boolean {
  const scopes = new Set(proof.scopes);
  if (request.managedTunnelsEnabled && !scopes.has("managed_tunnels")) {
    return false;
  }
  // An older host signs no direct_access scope. It can still have a tunnel, but not go without one.
  if (
    request.directAccessEnabled === true &&
    !request.managedTunnelsEnabled &&
    !scopes.has("direct_access")
  ) {
    return false;
  }
  return !(
    (request.notificationsEnabled || request.liveActivitiesEnabled) &&
    !scopes.has("agent_activity_notifications")
  );
}

function isSecureManagedEndpoint(endpoint: RelayEnvironmentLinkProofPayload["endpoint"]): boolean {
  try {
    const httpUrl = new URL(endpoint.httpBaseUrl);
    const wsUrl = new URL(endpoint.wsBaseUrl);
    return httpUrl.protocol === "https:" && wsUrl.protocol === "wss:";
  } catch {
    return false;
  }
}

function normalizeHostname(hostname: string): string {
  return hostname
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/u, "$1");
}

function isLoopbackManagedTunnelOrigin(
  origin: RelayEnvironmentLinkProofPayload["origin"],
): boolean {
  const hostname = normalizeHostname(origin.localHttpHost);
  return (
    (hostname === "127.0.0.1" || hostname === "::1" || hostname === "localhost") &&
    Number.isInteger(origin.localHttpPort) &&
    origin.localHttpPort > 0 &&
    origin.localHttpPort <= 65_535
  );
}

const make = Effect.gen(function* () {
  const links = yield* EnvironmentLinks.EnvironmentLinks;
  const transactions = yield* RelayDb.RelayTransactions;
  const credentials = yield* EnvironmentCredentials.EnvironmentCredentials;
  const managedEndpointProvider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
  const proofReplay = yield* DpopProofs.DpopProofReplay;
  const relayTokens = yield* RelayTokens.RelayTokens;
  const config = yield* RelayConfiguration.RelayConfiguration;
  const signature = yield* Signature.Signature;

  return EnvironmentLinker.of({
    link: Effect.fn("relay.environment_linker.link")(function* (input) {
      const now = yield* DateTime.now;
      const nowSeconds = Math.floor(now.epochMilliseconds / 1_000);
      const unverified = yield* decodeRelayJwt(input.request.proof).pipe(
        Effect.mapError(
          (cause) =>
            new EnvironmentLinkProofInvalid({
              userId: input.userId,
              environmentId: "unknown",
              reason: "invalid_signature_or_scope",
              stage: "decode_token",
              cause,
            }),
        ),
      );
      const candidate = yield* decodeProof(unverified).pipe(
        Effect.mapError(
          (cause) =>
            new EnvironmentLinkProofInvalid({
              userId: input.userId,
              environmentId: "unknown",
              reason: "invalid_signature_or_scope",
              stage: "decode_payload",
              cause,
            }),
        ),
      );
      yield* Effect.annotateCurrentSpan({
        "relay.environment_id": candidate.environmentId,
        "relay.link.notifications_enabled": input.request.notificationsEnabled,
        "relay.link.live_activities_enabled": input.request.liveActivitiesEnabled,
        "relay.link.managed_tunnels_enabled": input.request.managedTunnelsEnabled,
        "relay.link.can_pin_ml_dsa": candidate.mintKeyAlgorithms?.includes("ML-DSA-65") === true,
      });
      if (candidate.exp <= nowSeconds) {
        return yield* new EnvironmentLinkProofExpired({
          userId: input.userId,
          environmentId: candidate.environmentId,
          expiresAt: DateTime.formatIso(DateTime.makeUnsafe(candidate.exp * 1_000)),
        });
      }
      const issuer = `t3-env:${candidate.environmentId}`;
      const relayIssuer = normalizeRelayIssuer(config.relayIssuer);
      const verified = yield* verifyRelayJwt(RelayEnvironmentLinkProofPayload, {
        publicKey: candidate.environmentPublicKey,
        token: input.request.proof,
        typ: RELAY_LINK_PROOF_TYP,
        issuer,
        audience: relayIssuer,
      }).pipe(
        Effect.provideService(Signature.Signature, signature),
        Effect.mapError(
          (cause) =>
            new EnvironmentLinkProofInvalid({
              userId: input.userId,
              environmentId: candidate.environmentId,
              reason: "invalid_signature_or_scope",
              stage: "verify_proof",
              cause,
            }),
        ),
      );
      if (
        verified.sub !== verified.environmentId ||
        !proofAuthorizesRequestedCapabilities(verified, input.request)
      ) {
        return yield* new EnvironmentLinkProofInvalid({
          userId: input.userId,
          environmentId: candidate.environmentId,
          reason: "invalid_signature_or_scope",
          stage: "authorize_capabilities",
        });
      }
      if (verified.descriptor.environmentId !== verified.environmentId) {
        return yield* new EnvironmentLinkProofInvalid({
          userId: input.userId,
          environmentId: verified.environmentId,
          reason: "descriptor_mismatch",
          stage: "validate_descriptor",
        });
      }
      const challenge = yield* relayTokens.verifyLinkChallenge({
        token: verified.challenge,
        userId: input.userId,
        request: {
          notificationsEnabled: input.request.notificationsEnabled,
          liveActivitiesEnabled: input.request.liveActivitiesEnabled,
          managedTunnelsEnabled: input.request.managedTunnelsEnabled,
        },
      });
      if (challenge === null) {
        return yield* new EnvironmentLinkProofInvalid({
          userId: input.userId,
          environmentId: verified.environmentId,
          reason: "challenge_invalid",
          stage: "verify_challenge",
        });
      }
      const expiresAt = DateTime.make(verified.exp * 1_000);
      if (expiresAt._tag === "None") {
        return yield* new EnvironmentLinkProofInvalid({
          userId: input.userId,
          environmentId: verified.environmentId,
          reason: "invalid_signature_or_scope",
          stage: "validate_expiration",
        });
      }
      const consumedNonce = yield* proofReplay.consume({
        thumbprint: verified.environmentPublicKey,
        jti: verified.jti,
        iat: verified.iat,
        expiresAt: expiresAt.value,
      });
      if (!consumedNonce) {
        return yield* new EnvironmentLinkProofInvalid({
          userId: input.userId,
          environmentId: verified.environmentId,
          reason: "replayed_nonce",
          stage: "consume_proof_nonce",
        });
      }
      const consumedChallenge = yield* proofReplay.consume({
        thumbprint: "relay-environment-link-challenge",
        jti: challenge.jti,
        iat: challenge.iat,
        // Its own expiry, not the proof's: a host with a slow clock signs proofs that end sooner.
        expiresAt: DateTime.makeUnsafe(
          (challenge.exp + LINK_CHALLENGE_CLOCK_TOLERANCE_SECONDS + 1) * 1_000,
        ),
      });
      if (!consumedChallenge) {
        return yield* new EnvironmentLinkProofInvalid({
          userId: input.userId,
          environmentId: verified.environmentId,
          reason: "challenge_invalid",
          stage: "consume_challenge_nonce",
        });
      }
      if (input.request.managedTunnelsEnabled && !isLoopbackManagedTunnelOrigin(verified.origin)) {
        return yield* new EnvironmentLinkProofInvalid({
          userId: input.userId,
          environmentId: verified.environmentId,
          reason: "origin_not_allowed",
          stage: "validate_origin",
        });
      }
      const key = { userId: input.userId, environmentId: verified.environmentId };
      // Read before the link, so no teardown below can reach the tunnel of a link made since.
      const allocated = yield* managedEndpointProvider.prepareDeprovision(key);
      // The account bearer alone must not move an active link, its tunnel and its trusted key to
      // another key. Unlinking first releases the tunnel.
      const existing = yield* links.getForUser(key);
      if (existing !== null && existing.environmentPublicKey !== verified.environmentPublicKey) {
        return yield* new EnvironmentLinkProofInvalid({
          userId: input.userId,
          environmentId: verified.environmentId,
          reason: "environment_key_mismatch",
          stage: "validate_existing_link",
        });
      }
      const renewOnly = input.request.renewOnly === true;
      const linkRemoved = new EnvironmentLinkProofInvalid({
        ...key,
        reason: "link_removed",
        stage: "validate_existing_link",
      });
      if (existing === null && renewOnly) return yield* linkRemoved;
      // An unlink whose teardown failed leaves its tunnel behind, and provisioning would reuse it by
      // name. Finish the teardown before any new link, publish-only too: once that link is active
      // it could turn tunnels on and inherit the old one. Forced, because a host whose link was
      // revoked keeps its connector up, and Cloudflare refuses to delete a connected tunnel.
      if (existing === null) {
        // Two links racing here can pass together, which an abuse guard can afford.
        if ((yield* links.countForUser({ userId: input.userId })) >= ENVIRONMENT_LINK_LIMIT) {
          return yield* new EnvironmentLinkCountExceeded(key);
        }
        const removed = yield* managedEndpointProvider.deprovision({
          ...key,
          target: allocated,
          forceDisconnect: true,
        });
        if (!removed) {
          return yield* new ManagedEndpointProvider.ManagedEndpointDeprovisioningFailed({
            ...key,
            stage: "claim-deprovision",
            cause: "an earlier tunnel for this environment is still being torn down",
          });
        }
      }
      // An active link going publish-only releases its own tunnel/DNS; best-effort deprovision is idempotent.
      if (existing !== null && !input.request.managedTunnelsEnabled) {
        yield* managedEndpointProvider.deprovision({ ...key, target: allocated }).pipe(
          Effect.tapError((error) =>
            Effect.logWarning("managed endpoint deprovision on publish-only link failed", {
              environmentId: verified.environmentId,
              errorTag: error._tag,
            }),
          ),
          Effect.ignore,
        );
      }
      const directAccess =
        input.request.directAccessEnabled === true && verified.scopes.includes("direct_access");
      let tunnelLimitReached: number | undefined;
      const provisioned = input.request.managedTunnelsEnabled
        ? yield* managedEndpointProvider
            .provision({
              userId: input.userId,
              environmentId: verified.environmentId,
              origin: verified.origin,
            })
            .pipe(
              Effect.catchTags({
                ManagedTunnelLimitExceeded: (error) => {
                  if (!directAccess) return Effect.fail(error);
                  tunnelLimitReached = error.maxTunnels;
                  return Effect.succeed(null);
                },
              }),
            )
        : null;
      const endpoint = provisioned?.endpoint ?? {
        ...verified.endpoint,
        providerKind: "manual" as const,
      };
      // Only advertised managed endpoints need secure URLs; a link without a tunnel routes out of band.
      if (provisioned !== null && !isSecureManagedEndpoint(endpoint)) {
        return yield* new EnvironmentLinkProofInvalid({
          userId: input.userId,
          environmentId: verified.environmentId,
          reason: "endpoint_not_secure",
          stage: "validate_endpoint",
        });
      }
      const environmentCredential = yield* transactions
        .withTransaction(
          links
            .upsert({
              userId: input.userId,
              request: { ...input.request, managedTunnelsEnabled: provisioned !== null },
              proof: verified,
              endpoint,
              directAccess,
              renews: renewOnly ? existing?.linkedAt : undefined,
            })
            .pipe(
              Effect.flatMap((saved) =>
                saved
                  ? credentials.create({
                      environmentId: verified.environmentId,
                      environmentPublicKey: verified.environmentPublicKey,
                    })
                  : Effect.succeed(null),
              ),
            ),
        )
        .pipe(
          Effect.mapError((cause) =>
            SqlError.isSqlError(cause)
              ? new EnvironmentLinks.EnvironmentLinkUpsertPersistenceError({
                  userId: input.userId,
                  environmentId: verified.environmentId,
                  cause,
                })
              : cause,
          ),
        );
      if (environmentCredential === null) {
        // Removed meanwhile. The tunnel made here goes too, unless a newer link uses it.
        const unused =
          provisioned === null ? null : yield* managedEndpointProvider.prepareDeprovision(key);
        if (
          unused !== null &&
          unused.tunnelId === provisioned?.runtime.tunnelId &&
          (yield* links.getForUser(key))?.endpoint.providerKind !== "cloudflare_tunnel"
        ) {
          yield* managedEndpointProvider.deprovision({
            ...key,
            target: unused,
            forceDisconnect: true,
          });
        }
        return yield* linkRemoved;
      }
      return {
        environmentId: verified.environmentId,
        endpoint,
        endpointRuntime: provisioned?.runtime ?? null,
        environmentCredential,
        directAccess,
        ...(tunnelLimitReached === undefined ? {} : { tunnelLimitReached }),
      };
    }),
  });
});

export const layer = Layer.effect(EnvironmentLinker, make);
