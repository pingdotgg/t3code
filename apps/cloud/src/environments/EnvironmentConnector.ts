import type { CabriCodeSignInFacts } from "@t3tools/contracts/cabricodeCloud";
import { EnvironmentConnectHttpClientApi } from "@t3tools/contracts/environmentConnectHttp";
import {
  type RelayCloudEnvironmentHealthProofPayload,
  type RelayCloudMintCredentialProofPayload,
  RelayEnvironmentConnectNotAuthorizedReason,
  type RelayEnvironmentConnectResponse,
  RelayEnvironmentEndpointFailure,
  RelayEnvironmentHealthResponseProofPayload,
  RelayEnvironmentMintResponseProofPayload,
  type RelayEnvironmentStatusResponse,
} from "@t3tools/contracts/relay";
import {
  RELAY_HEALTH_REQUEST_TYP,
  RELAY_HEALTH_RESPONSE_TYP,
  RELAY_MINT_REQUEST_TYP,
  RELAY_MINT_RESPONSE_TYP,
  verifyRelayJwt,
} from "@t3tools/shared/relayJwt";
import { stableStringify } from "@t3tools/shared/relaySigning";
import { and, eq, gt } from "drizzle-orm";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { type AuditHeaders, recordAudit } from "../auth/audit.ts";
import { findRefusingOrgs, OrgPolicyRefused } from "../auth/orgAccessPolicy.ts";
import * as CloudMintSigner from "../auth/CloudMintSigner.ts";
import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import { organization, session, user } from "../persistence/auth-schema.ts";
import { diagnoseEndpointFailure } from "./endpointFailure.ts";
import * as EnvironmentGrants from "./EnvironmentGrants.ts";
import type { ActiveLink, EnvironmentKey } from "./EnvironmentLinks.ts";
import { hostSubjectOf } from "./EnvironmentSessions.ts";
import { managedEndpoint } from "./TunnelAllocations.ts";

export class EnvironmentConnectNotAuthorized extends Schema.TaggedError<EnvironmentConnectNotAuthorized>()(
  "EnvironmentConnectNotAuthorized",
  { reason: RelayEnvironmentConnectNotAuthorizedReason },
) {
  override get message(): string {
    return `Environment access is not authorized: ${this.reason}`;
  }
}

export class EnvironmentRequestFailed extends Schema.TaggedError<EnvironmentRequestFailed>()(
  "EnvironmentRequestFailed",
  {
    cause: Schema.Defect(),
    endpointFailure: Schema.optionalKey(RelayEnvironmentEndpointFailure),
    endpointStatus: Schema.optionalKey(Schema.Number),
  },
) {
  override get message(): string {
    return "The request to the environment failed";
  }
}

export class EnvironmentRequestTimedOut extends Schema.TaggedError<EnvironmentRequestTimedOut>()(
  "EnvironmentRequestTimedOut",
  {},
) {
  override get message(): string {
    return "The environment did not answer in time";
  }
}

export class EnvironmentResponseInvalid extends Schema.TaggedError<EnvironmentResponseInvalid>()(
  "EnvironmentResponseInvalid",
  {},
) {
  override get message(): string {
    return "The environment's answer was not signed for this request";
  }
}

export type EnvironmentConnectorError =
  | OrgPolicyRefused
  | EnvironmentConnectNotAuthorized
  | EnvironmentRequestFailed
  | EnvironmentRequestTimedOut
  | EnvironmentResponseInvalid
  | CloudDb.CloudDbError;

const REQUEST_TIMEOUT = "10 seconds";
const CLOCK_SKEW_MS = 60_000;

/**
 * Asks linked machines, through their tunnel, for their health and for client credentials. The
 * caller owns the machine or holds a grant to it, and the machine is told which.
 */
export class EnvironmentConnector extends Context.Service<
  EnvironmentConnector,
  {
    readonly connect: (input: {
      readonly userId: string;
      readonly signIn: CabriCodeSignInFacts | null;
      /** The session behind the request; null for a credential that has none. */
      readonly sessionId: string | null;
      readonly environmentId: string;
      readonly clientProofKeyThumbprint: string;
      readonly deviceId?: string;
      readonly headers: AuditHeaders;
    }) => Effect.Effect<RelayEnvironmentConnectResponse, EnvironmentConnectorError>;
    readonly status: (input: {
      readonly userId: string;
      readonly signIn: CabriCodeSignInFacts | null;
      readonly environmentId: string;
    }) => Effect.Effect<RelayEnvironmentStatusResponse, EnvironmentConnectorError>;
  }
>()("@cabricode/cloud/environments/EnvironmentConnector") {}

const currentTraceId = Effect.currentSpan.pipe(
  Effect.map((span) => span.traceId),
  Effect.orElseSucceed(() => "unavailable"),
);

const MAX_DISPLAY_NAME_LENGTH = 200;

const isLiveSession = async (tx: CloudDb.CloudDatabase, sessionId: string, userId: string) => {
  const rows = await tx
    .select({ id: session.id })
    .from(session)
    .where(
      and(
        eq(session.id, sessionId),
        eq(session.userId, userId),
        gt(session.expiresAt, CloudDb.utcNow),
      ),
    );
  return rows.length > 0;
};

/**
 * What the machine is told about the caller. Null is only for the owner it knows itself; one it was
 * handed over to is a stranger to it, and connects as a grantee with the highest level.
 */
const hostLevelOf = (
  { link, isOwner, grantedAccessLevel }: EnvironmentGrants.EnvironmentAccess,
  userId: string,
) => (isOwner && hostSubjectOf(link) !== userId ? "admin" : grantedAccessLevel);

export const layer = Layer.effect(
  EnvironmentConnector,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const grants = yield* EnvironmentGrants.EnvironmentGrants;
    const config = yield* CloudConfig.CloudConfig;
    const httpClient = yield* HttpClient.HttpClient;
    const random = yield* SecureRandom.SecureRandom;
    const signature = yield* Signature.Signature;
    const mint = yield* CloudMintSigner.CloudMintSigner;

    /** The link, its endpoint, a client for it, and the claims every request to it carries. */
    const prepare = Effect.fn("EnvironmentConnector.prepare")(function* (
      key: EnvironmentKey & { readonly signIn: CabriCodeSignInFacts | null },
    ) {
      const refuse = (reason: RelayEnvironmentConnectNotAuthorizedReason) =>
        new EnvironmentConnectNotAuthorized({ reason });
      const access = yield* grants.authorizeEnvironmentAccess(key.userId, key.environmentId);
      if (access === null) return yield* refuse("environment_link_not_found");
      const { link } = access;
      const [refusing] = yield* db.run("find-refusing-orgs", (tx) =>
        findRefusingOrgs(tx, key.userId, key.signIn, eq(organization.id, link.orgId)),
      );
      if (refusing) return yield* new OrgPolicyRefused({ code: refusing.code });
      if (link.endpoint.providerKind !== "cabricode_tunnel") {
        return yield* refuse("endpoint_provider_not_managed");
      }
      if (link.allocation === null) return yield* refuse("managed_endpoint_allocation_not_found");
      const endpoint = managedEndpoint(config, link.endpointKey);
      // The operator changed the public origin or tunnel domain after this machine linked.
      if (endpoint.httpBaseUrl !== link.endpoint.httpBaseUrl) {
        return yield* refuse("managed_endpoint_mismatch");
      }
      const now = yield* DateTime.now;
      const iat = Math.floor(now.epochMilliseconds / 1_000);
      const nonce = yield* random.uuidV4().pipe(Effect.orDie);
      const client = yield* HttpApiClient.make(EnvironmentConnectHttpClientApi, {
        baseUrl: endpoint.httpBaseUrl,
      }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
      return {
        link,
        accessLevel: hostLevelOf(access, key.userId),
        // Decoded when it was linked.
        environmentId: link.environmentId as RelayEnvironmentConnectResponse["environmentId"],
        released: link.allocation.releasedAt !== null,
        endpoint,
        client,
        now,
        nonce,
        claims: {
          iss: config.publicOrigin,
          aud: `t3-env:${link.environmentId}`,
          // Hosts accept no other `sub`. Who really connects is in `actorUserId`.
          sub: hostSubjectOf(link),
          jti: yield* random.uuidV4().pipe(Effect.orDie),
          iat,
          exp: iat + 2 * 60,
          environmentId: link.environmentId as RelayEnvironmentConnectResponse["environmentId"],
          nonce,
        },
      };
    });

    const sign = (input: Parameters<typeof mint.sign>[0]) => mint.sign(input).pipe(Effect.orDie);

    /** The payload of a proof the environment signed, or null when it did not. */
    const verifyAnswer = <A>(
      schema: Schema.ConstraintDecoder<A>,
      link: ActiveLink,
      answer: { readonly token: string; readonly typ: string },
    ) =>
      verifyRelayJwt(schema, {
        ...answer,
        publicKey: link.publicKey,
        issuer: `t3-env:${link.environmentId}`,
        audience: config.publicOrigin,
      }).pipe(
        Effect.provideService(Signature.Signature, signature),
        Effect.option,
        Effect.map(Option.getOrNull),
      );

    return EnvironmentConnector.of({
      status: Effect.fn("EnvironmentConnector.status")(function* (input) {
        const { link, environmentId, released, endpoint, client, now, nonce, claims } =
          yield* prepare(input);
        const offline = Effect.fnUntraced(function* (
          failure: ReturnType<typeof diagnoseEndpointFailure>,
          error: string,
        ) {
          return {
            environmentId,
            endpoint,
            status: "offline" as const,
            checkedAt: DateTime.formatIso(now),
            error,
            ...failure,
            ...(released ? { offlineReason: "tunnel_released" as const } : {}),
            traceId: yield* currentTraceId,
          };
        });
        const proof = yield* sign({
          typ: RELAY_HEALTH_REQUEST_TYP,
          payload: {
            ...claims,
            scope: ["environment:status"],
          } satisfies RelayCloudEnvironmentHealthProofPayload,
        });
        const answered = yield* client.connect
          .health({ payload: { proof } })
          .pipe(Effect.result, Effect.timeoutOption(REQUEST_TIMEOUT));
        if (Option.isNone(answered)) {
          return yield* offline(
            { endpointFailure: "timeout" },
            "The machine did not answer in time.",
          );
        }
        if (answered.value._tag === "Failure") {
          return yield* offline(
            diagnoseEndpointFailure(answered.value.failure),
            "The machine could not be reached.",
          );
        }
        const response = answered.value.success;
        const signed = yield* verifyAnswer(RelayEnvironmentHealthResponseProofPayload, link, {
          token: response.proof,
          typ: RELAY_HEALTH_RESPONSE_TYP,
        });
        const checkedAt = Option.getOrUndefined(DateTime.make(response.checkedAt));
        const receivedAt = yield* DateTime.now;
        if (
          signed === null ||
          checkedAt === undefined ||
          response.environmentId !== environmentId ||
          signed.environmentId !== environmentId ||
          signed.requestNonce !== nonce ||
          signed.status !== response.status ||
          signed.checkedAt !== response.checkedAt ||
          stableStringify(signed.descriptor) !== stableStringify(response.descriptor) ||
          checkedAt.epochMilliseconds < now.epochMilliseconds - CLOCK_SKEW_MS ||
          checkedAt.epochMilliseconds > receivedAt.epochMilliseconds + CLOCK_SKEW_MS
        ) {
          return yield* new EnvironmentResponseInvalid({});
        }
        return {
          environmentId,
          endpoint,
          status: "online",
          checkedAt: response.checkedAt,
          descriptor: response.descriptor,
        };
      }),

      connect: Effect.fn("EnvironmentConnector.connect")(function* (input) {
        const jkt = input.clientProofKeyThumbprint;
        const { link, accessLevel, environmentId, endpoint, client, nonce, claims } =
          yield* prepare(input);
        const [actor] = yield* db.run("find-actor-name", (tx) =>
          tx.select({ name: user.name }).from(user).where(eq(user.id, input.userId)),
        );
        const actorDisplayName = actor?.name.trim().slice(0, MAX_DISPLAY_NAME_LENGTH).trim();
        const proof = yield* sign({
          typ: RELAY_MINT_REQUEST_TYP,
          payload: {
            ...claims,
            clientProofKeyThumbprint: jkt,
            cnf: { jkt },
            ...(input.deviceId ? { deviceId: input.deviceId } : {}),
            scope: ["environment:connect"],
            actorUserId: input.userId,
            ...(actorDisplayName ? { actorDisplayName } : {}),
            ...(accessLevel === null ? {} : { grantAccessLevel: accessLevel }),
          } satisfies RelayCloudMintCredentialProofPayload,
        });
        const response = yield* client.connect.t3MintCredential({ payload: { proof } }).pipe(
          Effect.mapError(
            (cause) => new EnvironmentRequestFailed({ cause, ...diagnoseEndpointFailure(cause) }),
          ),
          Effect.timeoutOrElse({
            duration: REQUEST_TIMEOUT,
            orElse: () => Effect.fail(new EnvironmentRequestTimedOut({})),
          }),
        );
        const signed = yield* verifyAnswer(RelayEnvironmentMintResponseProofPayload, link, {
          token: response.proof,
          typ: RELAY_MINT_RESPONSE_TYP,
        });
        const expiresAt = Option.getOrUndefined(DateTime.make(response.expiresAt));
        if (
          signed === null ||
          expiresAt === undefined ||
          signed.environmentId !== environmentId ||
          signed.requestNonce !== nonce ||
          signed.clientProofKeyThumbprint !== jkt ||
          signed.credential !== response.credential ||
          signed.exp !== Math.floor(expiresAt.epochMilliseconds / 1_000) ||
          // A host that knows no grantees ignores who asked and answers with the owner's access.
          (accessLevel !== null &&
            (signed.actorUserId !== input.userId || signed.grantAccessLevel !== accessLevel))
        ) {
          return yield* new EnvironmentResponseInvalid({});
        }
        // Before the credential leaves. What ended while the machine answered must not hand one out:
        // whoever ended it has told the machine, or is about to. And no grantee gets one that is not
        // on record.
        const refused = yield* db.transaction("release-credential", async (tx) => {
          const now = await EnvironmentGrants.findEnvironmentAccess(
            tx,
            input.userId,
            link.environmentId,
          );
          if (
            now === null ||
            now.link.id !== link.id ||
            now.link.orgId !== link.orgId ||
            now.link.publicKey !== link.publicKey ||
            hostLevelOf(now, input.userId) !== accessLevel ||
            (input.sessionId !== null && !(await isLiveSession(tx, input.sessionId, input.userId)))
          ) {
            return "gone";
          }
          const [refusing] = await findRefusingOrgs(
            tx,
            input.userId,
            input.signIn,
            eq(organization.id, link.orgId),
          );
          if (refusing) return refusing.code;
          if (!now.isOwner) {
            await recordAudit(tx, {
              action: "environment.connect.granted",
              orgId: link.orgId,
              actorUserId: input.userId,
              targetType: "environment",
              targetId: link.environmentId,
              metadata: { accessLevel, ownerUserId: now.link.ownerUserId },
              headers: input.headers,
            });
          }
          return null;
        });
        if (refused !== null && refused !== "gone") {
          return yield* new OrgPolicyRefused({ code: refused });
        }
        if (refused === "gone") {
          return yield* new EnvironmentConnectNotAuthorized({
            reason: "environment_link_not_found",
          });
        }
        return {
          environmentId,
          endpoint,
          credential: response.credential,
          expiresAt: response.expiresAt,
        };
      }),
    });
  }),
);
