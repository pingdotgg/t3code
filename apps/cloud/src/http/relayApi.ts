import type { CabriCodeSignInFacts } from "@t3tools/contracts/cabricodeCloud";
import {
  RelayAccessTokenType,
  RelayApi,
  RelayAuthInvalidError,
  type RelayAuthInvalidReason,
  RelayClientAuth,
  RelayClientPrincipal,
  type RelayDpopAccessTokenScope,
  RelayDpopClientAuth,
  type RelayDpopFailureReason,
  RelayEnvironmentAuth,
  type RelayEnvironmentConnectRequest,
  RelayEnvironmentConnectNotAuthorizedError,
  RelayEnvironmentConnectScope,
  RelayEnvironmentEndpointTimedOutError,
  RelayEnvironmentEndpointUnavailableError,
  RelayEnvironmentLinkProofExpiredError,
  RelayEnvironmentLinkProofInvalidError,
  RelayEnvironmentPrincipal,
  RelayEnvironmentStatusScope,
  RelayHostRequestConflictError,
  RelayHostRequestInvalidError,
  RelayHostRequestNotFoundError,
  RelayHostRequestRateLimitedError,
  RelayInternalError,
  type RelayManagedEndpointOrigin,
  RelayManagedEndpointRecoveryProofPayload,
  RelayMobileRegistrationScope,
} from "@t3tools/contracts/relay";
import { encodeOAuthScope } from "@t3tools/shared/oauthScope";
import { RELAY_MANAGED_TUNNEL_RECOVERY_TYP, verifyRelayJwt } from "@t3tools/shared/relayJwt";
import { sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiError from "effect/http-api/HttpApiError";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { CLIENT_IP_HEADER, requestHeaders } from "../auth/audit.ts";
import * as CloudMintSigner from "../auth/CloudMintSigner.ts";
import * as DpopProofs from "../auth/DpopProofs.ts";
import * as IdentityProvider from "../auth/IdentityProvider.ts";
import { findRefusingOrgs, OrgPolicyRefused } from "../auth/orgAccessPolicy.ts";
import * as RelayTokens from "../auth/RelayTokens.ts";
import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import * as EnvironmentConnector from "../environments/EnvironmentConnector.ts";
import * as EnvironmentGrants from "../environments/EnvironmentGrants.ts";
import * as EnvironmentLinker from "../environments/EnvironmentLinker.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as HostRequests from "../environments/HostRequests.ts";
import { managedEndpoint } from "../environments/TunnelAllocations.ts";

// Errors

const currentTraceId = Effect.currentParentSpan.pipe(
  Effect.map((span) => span.traceId),
  Effect.orElseSucceed(() => "unavailable"),
);

const failWith = <E>(make: (traceId: string) => E) =>
  Effect.flatMap(currentTraceId, (traceId) => Effect.fail(make(traceId)));

const authInvalid = (reason: RelayAuthInvalidReason, dpopFailureReason?: RelayDpopFailureReason) =>
  failWith(
    (traceId) =>
      new RelayAuthInvalidError({
        code: "auth_invalid",
        reason,
        ...(dpopFailureReason && { dpopFailureReason }),
        traceId,
      }),
  );

const internalError = (reason: RelayInternalError["reason"]) =>
  failWith((traceId) => new RelayInternalError({ code: "internal_error", reason, traceId }));

const DPOP_FAILURES: Record<DpopProofs.DpopProofFailureCode, RelayDpopFailureReason> = {
  time_window: "time_window",
  key_mismatch: "key_mismatch",
  method_mismatch: "request_mismatch",
  url_mismatch: "request_mismatch",
  access_token_hash_mismatch: "token_mismatch",
  replayed: "replay",
  missing_proof: "invalid_proof",
  malformed_proof: "invalid_proof",
  invalid_signature: "invalid_proof",
  invalid_proof: "invalid_proof",
};

const isUnauthorized = Schema.is(HttpApiError.Unauthorized);
const isProofRejected = Schema.is(DpopProofs.DpopProofRejected);
const isDbError = Schema.is(CloudDb.CloudDbError);
type CommonError = HttpApiError.Unauthorized | DpopProofs.DpopProofRejected | CloudDb.CloudDbError;

const mapCommonErrors =
  (reason: RelayAuthInvalidReason) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.catch(
        (
          error,
        ): Effect.Effect<
          never,
          Exclude<E, CommonError> | RelayAuthInvalidError | RelayInternalError
        > => {
          if (isProofRejected(error)) {
            return authInvalid(
              reason,
              reason === "invalid_dpop" ? DPOP_FAILURES[error.code] : undefined,
            );
          }
          if (isUnauthorized(error)) {
            return authInvalid(reason, reason === "invalid_dpop" ? "invalid_proof" : undefined);
          }
          if (isDbError(error)) {
            return Effect.logError(error).pipe(Effect.andThen(internalError("persistence_failed")));
          }
          return Effect.fail(error as Exclude<E, CommonError>);
        },
      ),
    );

const isPolicyRefusal = Schema.is(OrgPolicyRefused);
/**
 * In the relay's own shape, which its clients decode, with the org's reason beside it: `policyCode`
 * is not part of their contract.
 */
const answerOrgPolicy = <A, E, R>(effect: Effect.Effect<A, E | OrgPolicyRefused, R>) =>
  effect.pipe(
    Effect.catch(
      (error): Effect.Effect<HttpServerResponse.HttpServerResponse, Exclude<E, OrgPolicyRefused>> =>
        isPolicyRefusal(error)
          ? Effect.map(currentTraceId, (traceId) => {
              const refused = { policyCode: error.code, detail: error.message, traceId };
              return error.code === "SESSION_EXPIRED_BY_ORG_POLICY"
                ? HttpServerResponse.jsonUnsafe(
                    {
                      _tag: "RelayAuthInvalidError",
                      code: "auth_invalid",
                      reason: "not_authorized",
                      ...refused,
                    },
                    { status: 401 },
                  )
                : HttpServerResponse.jsonUnsafe(
                    {
                      _tag: "RelayEnvironmentConnectNotAuthorizedError",
                      code: "environment_connect_not_authorized",
                      ...refused,
                    },
                    { status: 403 },
                  );
            })
          : Effect.fail(error as Exclude<E, OrgPolicyRefused>),
    ),
  );

const linkErrors = {
  EnvironmentLinkProofExpired: () =>
    failWith(
      (traceId) =>
        new RelayEnvironmentLinkProofExpiredError({
          code: "environment_link_proof_expired",
          traceId,
        }),
    ),
  EnvironmentLinkProofInvalid: ({ reason }: EnvironmentLinker.EnvironmentLinkProofInvalid) =>
    failWith(
      (traceId) =>
        new RelayEnvironmentLinkProofInvalidError({
          code: "environment_link_proof_invalid",
          reason,
          traceId,
        }),
    ),
};

const hostRequestErrors = {
  HostRequestInvalid: ({ reason }: HostRequests.HostRequestInvalid) =>
    failWith(
      (traceId) =>
        new RelayHostRequestInvalidError({ code: "host_request_invalid", reason, traceId }),
    ),
  HostRequestNotFound: () =>
    failWith(
      (traceId) => new RelayHostRequestNotFoundError({ code: "host_request_not_found", traceId }),
    ),
  HostRequestConflict: ({ status }: HostRequests.HostRequestConflict) =>
    failWith(
      (traceId) =>
        new RelayHostRequestConflictError({ code: "host_request_conflict", status, traceId }),
    ),
  HostRequestRateLimited: ({ retryAfterSeconds }: HostRequests.HostRequestRateLimited) =>
    HttpEffect.appendPreResponseHandler((_request, response) =>
      Effect.succeed(
        HttpServerResponse.setHeader(response, "retry-after", String(retryAfterSeconds)),
      ),
    ).pipe(
      Effect.andThen(
        failWith(
          (traceId) =>
            new RelayHostRequestRateLimitedError({ code: "host_request_rate_limited", traceId }),
        ),
      ),
    ),
};

const connectErrors = {
  EnvironmentConnectNotAuthorized: ({
    reason,
  }: EnvironmentConnector.EnvironmentConnectNotAuthorized) =>
    failWith(
      (traceId) =>
        new RelayEnvironmentConnectNotAuthorizedError({
          code: "environment_connect_not_authorized",
          reason,
          traceId,
        }),
    ),
  EnvironmentRequestFailed: ({
    endpointFailure,
    endpointStatus,
  }: EnvironmentConnector.EnvironmentRequestFailed) =>
    failWith(
      (traceId) =>
        new RelayEnvironmentEndpointUnavailableError({
          code: "environment_endpoint_unavailable",
          reason: "endpoint_request_failed",
          ...(endpointFailure && { endpointFailure }),
          ...(endpointStatus && { endpointStatus }),
          traceId,
        }),
    ),
  EnvironmentRequestTimedOut: () =>
    failWith(
      (traceId) =>
        new RelayEnvironmentEndpointTimedOutError({
          code: "environment_endpoint_timed_out",
          traceId,
        }),
    ),
  EnvironmentResponseInvalid: () =>
    failWith(
      (traceId) =>
        new RelayEnvironmentEndpointUnavailableError({
          code: "environment_endpoint_unavailable",
          reason: "endpoint_response_invalid",
          traceId,
        }),
    ),
};

// Authentication

/** Effect leaves the separator after the scheme in the credential. */
const readCredential = (credential: Redacted.Redacted<string>) =>
  Redacted.value(credential).trimStart();

export const neverCache = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(
    HttpServerResponse.setHeaders(response, { "cache-control": "no-store", pragma: "no-cache" }),
  ),
);

/** The org the caller's session has active; none for the CLI, whose token has no session. */
class ActiveOrganizationId extends Context.Reference<string | null>(
  "@cabricode/cloud/http/relayApi/ActiveOrganizationId",
  { defaultValue: () => null },
) {}

/** The session a DPoP token was minted from. */
class SessionId extends Context.Reference<string | null>(
  "@cabricode/cloud/http/relayApi/SessionId",
  { defaultValue: () => null },
) {}

/** How the caller signed in. */
class SignIn extends Context.Reference<CabriCodeSignInFacts>(
  "@cabricode/cloud/http/relayApi/SignIn",
  { defaultValue: () => ({ at: null, method: null }) },
) {}

const layerClientAuth = Layer.effect(
  RelayClientAuth,
  Effect.gen(function* () {
    const identity = yield* IdentityProvider.IdentityProvider;
    return {
      clientBearer: Effect.fn("RelayApi.clientBearer")(function* (httpEffect, { credential }) {
        const token = readCredential(credential);
        // Not a 401, on which clients sign out.
        const caller = yield* identity.verifyClientToken(token).pipe(CloudDb.dieOnDatabaseError);
        if (Option.isNone(caller)) return yield* authInvalid("invalid_bearer");
        const { userId, session, signIn } = caller.value;
        return yield* httpEffect.pipe(
          Effect.provideService(RelayClientPrincipal, { userId, token }),
          Effect.provideService(ActiveOrganizationId, session?.activeOrganizationId ?? null),
          Effect.provideService(SignIn, signIn),
        );
      }),
    };
  }),
);

const layerDpopClientAuth = Layer.effect(
  RelayDpopClientAuth,
  Effect.gen(function* () {
    const identity = yield* IdentityProvider.IdentityProvider;
    const relayTokens = yield* RelayTokens.RelayTokens;
    return {
      relayDpop: Effect.fn("RelayApi.relayDpop")(function* (httpEffect, { credential }) {
        yield* HttpEffect.appendPreResponseHandler((_request, response) =>
          Effect.succeed(
            response.status === 401
              ? HttpServerResponse.setHeader(response, "www-authenticate", "DPoP")
              : response,
          ),
        );
        const request = yield* HttpServerRequest.HttpServerRequest;
        const token = readCredential(credential);
        const claims = /^DPoP +/i.test(request.headers.authorization ?? "")
          ? yield* relayTokens.verifyDpopAccessToken({ token })
          : null;
        if (claims === null) return yield* authInvalid("invalid_bearer");
        const session = yield* identity
          .findSession({ sessionId: claims.sid, userId: claims.sub })
          .pipe(CloudDb.dieOnDatabaseError);
        if (Option.isNone(session)) return yield* authInvalid("invalid_bearer");
        return yield* httpEffect.pipe(
          Effect.provideService(RelayClientPrincipal, {
            userId: claims.sub,
            token,
            proofKeyThumbprint: claims.cnf.jkt,
            dpopScopes: claims.scope,
          }),
          Effect.provideService(SessionId, claims.sid),
          Effect.provideService(SignIn, session.value.signIn),
        );
      }),
    };
  }),
);

const layerEnvironmentAuth = Layer.effect(
  RelayEnvironmentAuth,
  Effect.gen(function* () {
    const links = yield* EnvironmentLinks.EnvironmentLinks;
    return {
      environmentBearer: Effect.fn("RelayApi.environmentBearer")(function* (
        httpEffect,
        { credential },
      ) {
        const token = readCredential(credential);
        const link = yield* links.authenticate(token).pipe(mapCommonErrors("not_authorized"));
        if (link === null) {
          // A machine gives up on a 401, and this one shall come back once the org does.
          const suspended = yield* links
            .isSuspended({ credential: token })
            .pipe(mapCommonErrors("not_authorized"));
          return yield* suspended
            ? internalError("upstream_unavailable")
            : authInvalid("not_authorized");
        }
        return yield* httpEffect.pipe(
          Effect.provideService(RelayEnvironmentPrincipal, {
            environmentId: link.environmentId,
            environmentPublicKey: link.publicKey,
          }),
        );
      }),
    };
  }),
);

const makeDpop = Effect.gen(function* () {
  const proofs = yield* DpopProofs.DpopProofs;
  const config = yield* CloudConfig.CloudConfig;

  /** Clients sign the public URL, which differs from the one a proxy forwards. */
  const consumeProof = Effect.fn("RelayApi.consumeProof")(function* (expected?: {
    readonly expectedThumbprint: string;
    readonly expectedAccessToken: string;
  }) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    return yield* proofs.verifyAndConsume({
      proof: request.headers.dpop,
      method: request.method,
      url: config.publicOrigin + request.url,
      ...expected,
    });
  });

  return {
    consumeProof,
    /** Checks the token's scope and that its holder signed this request. */
    requireScope: Effect.fn("RelayApi.requireScope")(function* (scope: RelayDpopAccessTokenScope) {
      const { userId, token, proofKeyThumbprint, dpopScopes } = yield* RelayClientPrincipal;
      if (!proofKeyThumbprint || !dpopScopes?.includes(scope)) {
        return yield* new HttpApiError.Unauthorized({});
      }
      yield* consumeProof({ expectedThumbprint: proofKeyThumbprint, expectedAccessToken: token });
      return { userId, proofKeyThumbprint };
    }),
  };
});

// Groups

const layerHealth = HttpApiBuilder.group(
  RelayApi,
  "health",
  Effect.fnUntraced(function* (handlers) {
    const db = yield* CloudDb.CloudDb;
    return handlers.handle("health", () =>
      db
        .run("health", (tx) => tx.execute(sql`select 1`))
        .pipe(
          Effect.as({ ok: true, service: "relay" as const }),
          Effect.catch(() => internalError("database_unavailable")),
        ),
    );
  }),
);

const layerMetadata = HttpApiBuilder.group(
  RelayApi,
  "metadata",
  Effect.fnUntraced(function* (handlers) {
    const { publicOrigin: issuer } = yield* CloudConfig.CloudConfig;
    const mint = yield* CloudMintSigner.CloudMintSigner;
    const scopes = [
      RelayEnvironmentConnectScope,
      RelayEnvironmentStatusScope,
      RelayMobileRegistrationScope,
    ] as const;
    return handlers
      .handle(
        "cloudMintKeys",
        Effect.fn("RelayApi.cloudMintKeys")(function* ({ query }) {
          // A cached answer could hide a new key until after it signs.
          yield* neverCache;
          const after = /^\d{1,9}$/u.test(query.after ?? "") ? Number(query.after) : 0;
          return { manifests: yield* mint.manifests(after) };
        }, CloudDb.dieOnDatabaseError),
      )
      .handle("authorizationServer", () =>
        Effect.succeed({
          issuer,
          token_endpoint: `${issuer}/v1/client/dpop-token`,
          grant_types_supported: ["urn:ietf:params:oauth:grant-type:token-exchange"],
          token_endpoint_auth_methods_supported: ["none"],
          dpop_signing_alg_values_supported: ["ES256"],
          scopes_supported: scopes,
        }),
      )
      .handle("protectedResource", () =>
        Effect.succeed({
          resource: issuer,
          authorization_servers: [issuer],
          scopes_supported: scopes,
          dpop_bound_access_tokens_required: true,
          dpop_signing_alg_values_supported: ["ES256"],
        }),
      );
  }),
);

/** Mobile push is not self-hosted. Registering succeeds, so apps do not retry it forever. */
const layerMobile = HttpApiBuilder.group(
  RelayApi,
  "mobile",
  Effect.fnUntraced(function* (handlers) {
    const dpop = yield* makeDpop;
    const accept = <A>(result: A) =>
      dpop
        .requireScope(RelayMobileRegistrationScope)
        .pipe(Effect.as(result), mapCommonErrors("invalid_dpop"));
    return handlers
      .handle("registerDevice", () => accept({ ok: true }))
      .handle("registerLiveActivity", () => accept({ ok: true }))
      .handle("getAgentActivitySnapshot", () => accept({ aggregate: null }))
      .handle("unregisterDevice", () => accept({ ok: true }));
  }),
);

const layerClient = HttpApiBuilder.group(
  RelayApi,
  "client",
  Effect.fnUntraced(function* (handlers) {
    const db = yield* CloudDb.CloudDb;
    const config = yield* CloudConfig.CloudConfig;
    const mint = yield* CloudMintSigner.CloudMintSigner;
    const random = yield* SecureRandom.SecureRandom;
    const relayTokens = yield* RelayTokens.RelayTokens;
    const linker = yield* EnvironmentLinker.EnvironmentLinker;
    const links = yield* EnvironmentLinks.EnvironmentLinks;
    const grants = yield* EnvironmentGrants.EnvironmentGrants;
    const hostRequests = yield* HostRequests.HostRequests;
    return (
      handlers
        .handle(
          "listEnvironments",
          Effect.fn("RelayApi.listEnvironments")(function* () {
            const { userId } = yield* RelayClientPrincipal;
            const activeOrganizationId = yield* ActiveOrganizationId;
            const orgId = yield* links.findLinkingOrg({ userId, activeOrganizationId });
            const environments =
              orgId === null ? [] : [...(yield* grants.listAccessibleEnvironments(userId, orgId))];
            // Viewers link no machines to the active org, but may hold grants in it.
            if (activeOrganizationId !== null && activeOrganizationId !== orgId) {
              const listed = new Set(environments.map(({ link }) => link.environmentId));
              const shared = yield* grants.listAccessibleEnvironments(userId, activeOrganizationId);
              environments.push(
                ...shared.filter(
                  ({ isOwner, link }) => !isOwner && !listed.has(link.environmentId),
                ),
              );
            }
            const signIn = yield* SignIn;
            const refusing = yield* db.run("find-refusing-orgs", (tx) =>
              findRefusingOrgs(tx, userId, signIn),
            );
            const isOpen = ({ link }: EnvironmentGrants.EnvironmentAccess) =>
              !refusing.some((org) => org.orgId === link.orgId);
            return {
              environments: environments.filter(isOpen).map(({ link }) => ({
                environmentId: link.environmentId as RelayEnvironmentId,
                label: link.label,
                endpoint: link.endpoint,
                linkedAt: link.createdAt.toISOString(),
              })),
            };
          }, mapCommonErrors("not_authorized")),
        )
        .handle("listDevices", () => Effect.succeed({ devices: [] }))
        .handle("listDevicesV2", () => Effect.succeed({ devices: [] }))
        .handle(
          "linkEnvironment",
          Effect.fn("RelayApi.linkEnvironment")(
            function* ({ payload }) {
              yield* neverCache;
              const { userId } = yield* RelayClientPrincipal;
              return {
                ok: true,
                cloudUserId: userId,
                ...(yield* linker
                  .link({
                    userId,
                    activeOrganizationId: yield* ActiveOrganizationId,
                    signIn: yield* SignIn,
                    headers: yield* requestHeaders,
                    request: payload,
                  })
                  .pipe(Effect.catchTags(linkErrors))),
                relayIssuer: config.publicOrigin,
                cloudMintPublicKey: yield* mint.publicKey,
              };
            },
            answerOrgPolicy,
            mapCommonErrors("not_authorized"),
          ),
        )
        .handle(
          "createEnvironmentLinkChallenge",
          Effect.fn("RelayApi.createEnvironmentLinkChallenge")(
            function* ({ payload }) {
              yield* neverCache;
              const { userId } = yield* RelayClientPrincipal;
              const activeOrganizationId = yield* ActiveOrganizationId;
              if ((yield* links.findLinkingOrg({ userId, activeOrganizationId })) === null) {
                return yield* new OrgPolicyRefused({ code: "LINKING_ORG_REQUIRED" });
              }
              const now = yield* DateTime.now;
              const expiresAt = DateTime.add(now, { minutes: 5 });
              const challenge = yield* relayTokens
                .issueLinkChallenge({
                  userId,
                  request: payload,
                  jti: yield* random.uuidV4().pipe(Effect.orDie),
                  issuedAtEpochSeconds: Math.floor(now.epochMilliseconds / 1_000),
                  expiresAtEpochSeconds: Math.floor(expiresAt.epochMilliseconds / 1_000),
                })
                .pipe(Effect.orDie);
              return { challenge, expiresAt: DateTime.formatIso(expiresAt) };
            },
            answerOrgPolicy,
            mapCommonErrors("not_authorized"),
          ),
        )
        .handle(
          "unlinkEnvironment",
          Effect.fn("RelayApi.unlinkEnvironment")(function* ({ params }) {
            const { userId } = yield* RelayClientPrincipal;
            const { environmentId } = params;
            const headers = yield* requestHeaders;
            return { ok: yield* links.unlink({ userId, environmentId, headers }) };
          }, mapCommonErrors("not_authorized")),
        )
        .handle(
          "releaseEnvironmentTunnel",
          Effect.fn("RelayApi.releaseEnvironmentTunnel")(function* ({ params }) {
            const { userId } = yield* RelayClientPrincipal;
            const { environmentId } = params;
            const headers = yield* requestHeaders;
            return { ok: yield* links.releaseTunnel({ userId, environmentId, headers }) };
          }, mapCommonErrors("not_authorized")),
        )
        .handle(
          "listHostRequests",
          Effect.fn("RelayApi.listHostRequests")(function* () {
            const { userId } = yield* RelayClientPrincipal;
            return {
              requests: yield* hostRequests.list(userId).pipe(Effect.catchTags(hostRequestErrors)),
            };
          }, mapCommonErrors("not_authorized")),
        )
        .handle(
          "approveHostRequest",
          Effect.fn("RelayApi.approveHostRequest")(
            function* ({ params, payload }) {
              const { userId } = yield* RelayClientPrincipal;
              return yield* hostRequests
                .approve({
                  userId,
                  signIn: yield* SignIn,
                  requestId: params.requestId,
                  hostKeyThumbprint: payload.hostKeyThumbprint,
                  headers: yield* requestHeaders,
                })
                .pipe(Effect.catchTags(hostRequestErrors));
            },
            answerOrgPolicy,
            mapCommonErrors("not_authorized"),
          ),
        )
        .handle(
          "rejectHostRequest",
          Effect.fn("RelayApi.rejectHostRequest")(function* ({ params }) {
            const { userId } = yield* RelayClientPrincipal;
            return yield* hostRequests
              .reject({ userId, requestId: params.requestId, headers: yield* requestHeaders })
              .pipe(Effect.catchTags(hostRequestErrors));
          }, mapCommonErrors("not_authorized")),
        )
        // T3 Chat plans belong to T3's own service.
        .handle("getT3ChatLink", () => Effect.succeed({ available: false, link: null }))
        .handle("createT3ChatLinkRequest", () => internalError("internal_error"))
        .handle("unlinkT3Chat", () => Effect.succeed({ ok: true }))
    );
  }),
);

type RelayEnvironmentId = Effect.Success<
  ReturnType<EnvironmentConnector.EnvironmentConnector["Service"]["status"]>
>["environmentId"];

const layerToken = HttpApiBuilder.group(
  RelayApi,
  "token",
  Effect.fnUntraced(function* (handlers) {
    const config = yield* CloudConfig.CloudConfig;
    const identity = yield* IdentityProvider.IdentityProvider;
    const random = yield* SecureRandom.SecureRandom;
    const relayTokens = yield* RelayTokens.RelayTokens;
    const dpop = yield* makeDpop;
    return handlers.handle(
      "exchangeDpopAccessToken",
      Effect.fn("RelayApi.exchangeDpopAccessToken")(function* ({ payload }) {
        yield* neverCache;
        const scopes = relayTokens.resolveDpopAccessTokenScopes({
          clientId: payload.client_id,
          scope: payload.scope,
        });
        if (payload.resource !== config.publicOrigin || scopes === null) {
          return yield* new HttpApiError.Unauthorized({});
        }
        const verified = yield* identity.verifySessionJwt(payload.subject_token);
        const caller = Option.getOrNull(verified);
        if (!caller?.session) return yield* authInvalid("invalid_bearer");
        const proofKeyThumbprint = yield* dpop.consumeProof();
        const now = yield* DateTime.now;
        const issuedAtEpochSeconds = Math.floor(now.epochMilliseconds / 1_000);
        const expires_in = Duration.toSeconds(RelayTokens.RELAY_DPOP_ACCESS_TOKEN_TTL);
        return {
          access_token: yield* relayTokens
            .issueDpopAccessToken({
              userId: caller.userId,
              sessionId: caller.session.id,
              proofKeyThumbprint,
              jti: yield* random.uuidV4().pipe(Effect.orDie),
              issuedAtEpochSeconds,
              expiresAtEpochSeconds: issuedAtEpochSeconds + expires_in,
              clientId: payload.client_id,
              scopes,
            })
            .pipe(Effect.orDie),
          issued_token_type: RelayAccessTokenType,
          token_type: "DPoP" as const,
          expires_in,
          scope: encodeOAuthScope(scopes),
        };
      }, mapCommonErrors("invalid_dpop")),
    );
  }),
);

/** The two fields name the same key; an older client sends only the first. */
const requestedThumbprint = (payload: RelayEnvironmentConnectRequest) => {
  const { clientKeyThumbprint: older, clientProofKeyThumbprint: newer } = payload;
  return older && newer && older !== newer ? undefined : (older ?? newer);
};

const layerDpopClient = HttpApiBuilder.group(
  RelayApi,
  "dpopClient",
  Effect.fnUntraced(function* (handlers) {
    const connector = yield* EnvironmentConnector.EnvironmentConnector;
    const dpop = yield* makeDpop;
    return handlers
      .handle(
        "connectEnvironment",
        Effect.fn("RelayApi.connectEnvironment")(
          function* ({ params, payload }) {
            yield* neverCache;
            const { userId, proofKeyThumbprint } = yield* dpop.requireScope(
              RelayEnvironmentConnectScope,
            );
            if (requestedThumbprint(payload) !== proofKeyThumbprint) {
              return yield* new HttpApiError.Unauthorized({});
            }
            return yield* connector
              .connect({
                userId,
                signIn: yield* SignIn,
                sessionId: yield* SessionId,
                environmentId: params.environmentId,
                clientProofKeyThumbprint: proofKeyThumbprint,
                headers: yield* requestHeaders,
                ...(payload.deviceId ? { deviceId: payload.deviceId } : {}),
              })
              .pipe(Effect.catchTags(connectErrors));
          },
          answerOrgPolicy,
          mapCommonErrors("invalid_dpop"),
        ),
      )
      .handle(
        "getEnvironmentStatus",
        Effect.fn("RelayApi.getEnvironmentStatus")(
          function* ({ params }) {
            const { userId } = yield* dpop.requireScope(RelayEnvironmentStatusScope);
            return yield* connector
              .status({ userId, signIn: yield* SignIn, environmentId: params.environmentId })
              .pipe(Effect.catchTags(connectErrors));
          },
          answerOrgPolicy,
          mapCommonErrors("invalid_dpop"),
        ),
      );
  }),
);

const layerServer = HttpApiBuilder.group(
  RelayApi,
  "server",
  Effect.fnUntraced(function* (handlers) {
    const config = yield* CloudConfig.CloudConfig;
    const links = yield* EnvironmentLinks.EnvironmentLinks;
    const mint = yield* CloudMintSigner.CloudMintSigner;
    const signature = yield* Signature.Signature;

    const requireOwnEnvironment = Effect.fn("RelayApi.requireOwnEnvironment")(function* (
      environmentId: string,
    ) {
      const principal = yield* RelayEnvironmentPrincipal;
      if (principal.environmentId !== environmentId) {
        return yield* new HttpApiError.Unauthorized({});
      }
      return principal;
    });

    /** The managed link the host may change: its credential and a proof for this very change. */
    const authorizeRecovery = Effect.fn("RelayApi.authorizeRecovery")(function* (input: {
      readonly action: "register" | "recover";
      readonly environmentId: string;
      readonly payload: {
        readonly proof: string;
        readonly cloudUserId: string;
        readonly origin: RelayManagedEndpointOrigin;
        readonly tunnelId?: string;
      };
    }) {
      const { environmentPublicKey } = yield* requireOwnEnvironment(input.environmentId);
      const { cloudUserId, origin, tunnelId } = input.payload;
      const proof = yield* verifyRelayJwt(RelayManagedEndpointRecoveryProofPayload, {
        publicKey: environmentPublicKey,
        token: input.payload.proof,
        typ: RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
        issuer: `t3-env:${input.environmentId}`,
        audience: config.publicOrigin,
      }).pipe(
        Effect.provideService(Signature.Signature, signature),
        // oxlint-disable-next-line t3code/require-error-cause -- the response must not say why the proof was rejected
        Effect.mapError(() => new HttpApiError.Unauthorized({})),
      );
      const link = yield* links.getForHost({
        userId: cloudUserId,
        environmentId: input.environmentId,
      });
      if (
        proof.environmentId !== input.environmentId ||
        proof.sub !== input.environmentId ||
        proof.cloudUserId !== cloudUserId ||
        proof.action !== input.action ||
        proof.origin.localHttpHost !== origin.localHttpHost ||
        proof.origin.localHttpPort !== origin.localHttpPort ||
        (proof.action === "register" && proof.tunnelId !== tunnelId) ||
        link === null ||
        link.publicKey !== environmentPublicKey ||
        link.endpoint.providerKind !== "cabricode_tunnel"
      ) {
        return yield* new HttpApiError.Unauthorized({});
      }
      return link;
    });

    const accept = <A>(environmentId: string, result: A) =>
      requireOwnEnvironment(environmentId).pipe(
        Effect.as(result),
        mapCommonErrors("not_authorized"),
      );

    return (
      handlers
        .handle(
          "registerManagedEndpointRecovery",
          Effect.fn("RelayApi.registerManagedEndpointRecovery")(function* ({ params, payload }) {
            yield* neverCache;
            const link = yield* authorizeRecovery({ action: "register", ...params, payload });
            const current = yield* links.updateOrigin(link, payload);
            return { status: current ? ("ready" as const) : ("recovery_required" as const) };
          }, mapCommonErrors("not_authorized")),
        )
        .handle(
          "recoverManagedEndpoint",
          Effect.fn("RelayApi.recoverManagedEndpoint")(function* ({ params, payload }) {
            yield* neverCache;
            const link = yield* authorizeRecovery({ action: "recover", ...params, payload });
            const endpointRuntime = yield* links.recoverTunnel(link, {
              origin: payload.origin,
              headers: yield* requestHeaders,
            });
            if (endpointRuntime === null) return yield* new HttpApiError.Unauthorized({});
            return { endpoint: managedEndpoint(config, link.endpointKey), endpointRuntime };
          }, mapCommonErrors("not_authorized")),
        )
        // Nothing receives agent activity or holds webhooks here; hosts keep working without.
        .handle("publishAgentActivity", ({ params }) =>
          accept(params.environmentId, { ok: true, deliveries: [] }),
        )
        .handle("updateLinkPreferences", ({ params, payload }) =>
          payload.holdWebhooksWhileOffline
            ? internalError("internal_error")
            : accept(params.environmentId, payload),
        )
        .handle("updateLiveActivityPreference", ({ params }) =>
          accept(params.environmentId, { ok: true }),
        )
        // The cloud waits for no machine before it revokes a key, so this only saves the next look.
        .handle(
          "mintKeyReadiness",
          Effect.fn("RelayApi.mintKeyReadiness")(function* ({ params, payload }) {
            yield* neverCache;
            yield* requireOwnEnvironment(params.environmentId);
            return { manifests: yield* mint.manifests(payload.generation) };
          }, mapCommonErrors("not_authorized")),
        )
        .handle("wakeHeldHooks", ({ params }) => accept(params.environmentId, { pending: false }))
    );
  }),
);

const layerHostEnrollment = HttpApiBuilder.group(
  RelayApi,
  "hostEnrollment",
  Effect.fnUntraced(function* (handlers) {
    const config = yield* CloudConfig.CloudConfig;
    const mint = yield* CloudMintSigner.CloudMintSigner;
    const hostRequests = yield* HostRequests.HostRequests;
    return handlers
      .handle(
        "createHostRequest",
        Effect.fn("RelayApi.createHostRequest")(function* ({ payload }) {
          yield* neverCache;
          const request = yield* HttpServerRequest.HttpServerRequest;
          return yield* hostRequests
            .create({
              clientIp: request.headers[CLIENT_IP_HEADER] ?? "unknown",
              proof: payload.proof,
            })
            .pipe(Effect.catchTags(hostRequestErrors));
        }, mapCommonErrors("not_authorized")),
      )
      .handle(
        "pollHostRequest",
        Effect.fn("RelayApi.pollHostRequest")(function* ({ params, payload }) {
          yield* neverCache;
          return yield* hostRequests
            .poll({ requestId: params.requestId, proof: payload.proof })
            .pipe(Effect.catchTags(hostRequestErrors));
        }, mapCommonErrors("not_authorized")),
      )
      .handle(
        "cancelHostRequest",
        Effect.fn("RelayApi.cancelHostRequest")(function* ({ params, payload }) {
          return yield* hostRequests
            .cancel({ requestId: params.requestId, proof: payload.proof })
            .pipe(Effect.catchTags(hostRequestErrors));
        }, mapCommonErrors("not_authorized")),
      )
      .handle(
        "linkHostRequest",
        Effect.fn("RelayApi.linkHostRequest")(
          function* ({ params, payload }) {
            yield* neverCache;
            const linked = yield* hostRequests
              .link({
                requestId: params.requestId,
                proof: payload.proof,
                headers: yield* requestHeaders,
              })
              .pipe(Effect.catchTags({ ...hostRequestErrors, ...linkErrors }));
            return {
              ok: true,
              ...linked,
              relayIssuer: config.publicOrigin,
              cloudMintPublicKey: yield* mint.publicKey,
            };
          },
          answerOrgPolicy,
          mapCommonErrors("not_authorized"),
        ),
      );
  }),
);

// Services of T3's hosted relay that a self-hosted cloud does not run.
const notFound = () => Effect.succeed(HttpServerResponse.empty({ status: 404 }));
const layerHooks = HttpApiBuilder.group(RelayApi, "hooks", (handlers) =>
  handlers
    .handle("forwardPost", notFound)
    .handle("forwardPut", notFound)
    .handle("forwardPatch", notFound)
    .handle("forwardGet", notFound),
);
const layerMobileTelemetry = HttpApiBuilder.group(RelayApi, "mobileTelemetry", (handlers) =>
  handlers.handle("ingest", notFound),
);
const layerAccountWebhooks = HttpApiBuilder.group(RelayApi, "accountWebhooks", (handlers) =>
  handlers.handle("clerk", notFound),
);

export const layer = HttpApiBuilder.layer(RelayApi).pipe(
  Layer.provide([
    layerHealth,
    layerMetadata,
    layerMobile,
    layerClient,
    layerToken,
    layerDpopClient,
    layerServer,
    layerHostEnrollment,
    layerHooks,
    layerMobileTelemetry,
    layerAccountWebhooks,
  ]),
  Layer.provide([layerClientAuth, layerDpopClientAuth, layerEnvironmentAuth]),
);
