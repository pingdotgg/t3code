import {
  authScopeRequiredResponse,
  AuthAccessTokenType,
  AuthAccessWriteScope,
  AuthStandardClientScopes,
  AuthGrantScope,
  EnvironmentAuthInvalidError,
  type EnvironmentAuthInvalidReason,
  EnvironmentConnectApprovalPendingError,
  EnvironmentHttpApi,
  EnvironmentHttpForbiddenError,
  EnvironmentInternalError,
  type EnvironmentInternalErrorReason,
  EnvironmentOperationForbiddenError,
  EnvironmentRequestInvalidError,
  type EnvironmentRequestInvalidReason,
  EnvironmentResourceNotFoundError,
  type EnvironmentResourceNotFoundReason,
  EnvironmentScopeRequiredError,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  mcpClientScopes,
  PEER_FORWARD_ROUTE_PREFIX,
} from "@t3tools/contracts";
import type {
  AuthEnvironmentScope,
  AuthTokenExchangeRequest,
  AuthWebSocketTicketUse,
  DpopFailureReason,
} from "@t3tools/contracts";
import { parseOAuthScope } from "@t3tools/shared/oauthScope";
import { causeErrorTag } from "@t3tools/shared/observability";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";
import * as Cookies from "effect/http/Cookies";
import * as HttpEffect from "effect/http/HttpEffect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";

import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import * as SessionStore from "./SessionStore.ts";
import { traceAuthenticatedRelayRequest, traceRelayRequest } from "../cloud/traceRelayRequest.ts";
import { deriveAuthClientMetadata } from "./utils.ts";
import { checkRequestDpopProof } from "./dpop.ts";
import { requestUrl } from "../requestUrl.ts";

const CREDENTIAL_RESPONSE_HEADERS = {
  "cache-control": "no-store",
  pragma: "no-cache",
} as const;

const appendCredentialResponseHeaders = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(HttpServerResponse.setHeaders(response, CREDENTIAL_RESPONSE_HEADERS)),
);

const appendDpopChallengeHeader = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(HttpServerResponse.setHeader(response, "www-authenticate", "DPoP")),
);

const appendDpopChallengeOnUnauthorized =
  /* Request instrumentation already owns the span; keep this helper in that context. */
  Effect.fnUntraced(function* (error: EnvironmentAuthInvalidError) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const usesDpop =
      (request.originalUrl.startsWith("/oauth/token") && request.headers.dpop !== undefined) ||
      /^DPoP /i.test(request.headers.authorization ?? "");
    if (usesDpop) {
      yield* appendDpopChallengeHeader;
    }
    return yield* error;
  });

const currentEnvironmentTraceId = Effect.currentParentSpan.pipe(
  Effect.map((span) => span.traceId),
  Effect.orElseSucceed(() => "unavailable"),
);

export const annotateEnvironmentRequest =
  /* Request instrumentation already owns the span; keep this helper in that context. */
  Effect.fnUntraced(function* (endpoint: string) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);
    const traceId = yield* currentEnvironmentTraceId;

    yield* Effect.addFinalizer((exit) =>
      exit._tag === "Failure"
        ? Effect.logWarning("environment api request failed", {
            endpoint,
            traceId,
            errorTag: causeErrorTag(exit.cause),
            cause: exit.cause,
          })
        : Effect.void,
    );
    yield* Effect.annotateLogsScoped({ "environment.endpoint": endpoint, traceId });
    yield* Effect.annotateCurrentSpan({
      "environment.endpoint": endpoint,
      "http.request.method": request.method,
      "url.path": url._tag === "Some" ? url.value.pathname : "unknown",
    });
  });

export function failEnvironmentAuthInvalid(
  reason: EnvironmentAuthInvalidReason,
  dpopFailureReason?: DpopFailureReason,
) {
  return currentEnvironmentTraceId.pipe(
    Effect.flatMap((traceId) =>
      Effect.fail(
        new EnvironmentAuthInvalidError({
          code: "auth_invalid",
          reason,
          ...(dpopFailureReason === undefined ? {} : { dpopFailureReason }),
          traceId,
        }),
      ),
    ),
  );
}

export function failEnvironmentInvalidRequest(reason: EnvironmentRequestInvalidReason) {
  return currentEnvironmentTraceId.pipe(
    Effect.flatMap((traceId) =>
      Effect.fail(new EnvironmentRequestInvalidError({ code: "invalid_request", reason, traceId })),
    ),
  );
}

export function failEnvironmentScopeRequired(requiredScope: AuthEnvironmentScope) {
  return currentEnvironmentTraceId.pipe(
    Effect.flatMap((traceId) =>
      Effect.fail(
        new EnvironmentScopeRequiredError({
          code: "insufficient_scope",
          ...authScopeRequiredResponse(requiredScope),
          traceId,
        }),
      ),
    ),
  );
}

function failEnvironmentOperationForbidden(reason: "current_session_revoke_not_allowed") {
  return currentEnvironmentTraceId.pipe(
    Effect.flatMap((traceId) =>
      Effect.fail(
        new EnvironmentOperationForbiddenError({
          code: "operation_forbidden",
          reason,
          traceId,
        }),
      ),
    ),
  );
}

export function failEnvironmentNotFound(reason: EnvironmentResourceNotFoundReason) {
  return currentEnvironmentTraceId.pipe(
    Effect.flatMap((traceId) =>
      Effect.fail(new EnvironmentResourceNotFoundError({ code: "not_found", reason, traceId })),
    ),
  );
}

/**
 * `<img>` and WebSocket cannot set headers, so media routes (device hub, preview stream)
 * authenticate the way the `/ws` upgrade does: a cookie for browser sessions, or a short-lived
 * `wsTicket` minted over authenticated HTTP for bearer and DPoP clients.
 */
export const authenticateMediaRequest =
  /* Request instrumentation already owns the span; keep this helper in that context. */
  Effect.fnUntraced(function* (requiredScope: AuthEnvironmentScope) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const session = yield* serverAuth.authenticateWebSocketUpgrade(request, "media").pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          if (EnvironmentAuth.isServerAuthCredentialError(error)) {
            return yield* failEnvironmentAuthInvalid(
              EnvironmentAuth.serverAuthCredentialReason(error),
              EnvironmentAuth.serverAuthDpopFailureReason(error),
            );
          }
          return yield* failEnvironmentInternal("internal_error", error);
        }),
      ),
    );
    if (!session.scopes.includes(requiredScope)) {
      return yield* failEnvironmentScopeRequired(requiredScope);
    }
    return session;
  });

export const failEnvironmentInternal =
  /* Request instrumentation already owns the span; keep this helper in that context. */
  Effect.fnUntraced(function* (
    reason: EnvironmentInternalErrorReason,
    error?: unknown,
    detail?: string,
  ) {
    const traceId = yield* currentEnvironmentTraceId;
    if (error !== undefined) {
      yield* Effect.logError("environment api operation failed", {
        reason,
        traceId,
        cause: error,
      });
    }
    return yield* new EnvironmentInternalError({
      code: "internal_error",
      reason,
      traceId,
      ...(detail === undefined ? {} : { detail }),
    });
  });

// Plaintext LAN servers still need the cookie; TLS arrives through a proxy that sets X-Forwarded-Proto.
const sessionCookieOptions = (request: HttpServerRequest.HttpServerRequest) => ({
  httpOnly: true,
  path: "/",
  sameSite: "lax" as const,
  secure: Option.exists(requestUrl(request), (url) => url.protocol === "https:"),
});

const appendSessionCookie = (
  request: HttpServerRequest.HttpServerRequest,
  cookieName: string,
  token: string,
  expiresAt: DateTime.DateTime,
) =>
  Effect.fromResult(
    Cookies.set(Cookies.empty, cookieName, token, {
      ...sessionCookieOptions(request),
      expires: DateTime.toDate(expiresAt),
    }),
  ).pipe(
    Effect.catch(() => failEnvironmentInternal("browser_session_cookie_failed")),
    Effect.flatMap((cookies) =>
      HttpEffect.appendPreResponseHandler((_request, response) =>
        Effect.succeed(HttpServerResponse.mergeCookies(response, cookies)),
      ),
    ),
  );

export const requireEnvironmentScope = Effect.fn("environment.auth.requireScope")(function* (
  scope: AuthEnvironmentScope,
) {
  const session = yield* EnvironmentAuthenticatedPrincipal;
  if (!session.scopes.has(scope)) {
    return yield* failEnvironmentScopeRequired(scope);
  }
  return session;
});

export const layerAuthenticatedAuth = Layer.effect(
  EnvironmentAuthenticatedAuth,
  Effect.gen(function* () {
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    return (httpEffect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const startTime = yield* Clock.currentTimeNanos;
        const session = yield* serverAuth.authenticateHttpRequest(request).pipe(
          Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
            failEnvironmentAuthInvalid(
              EnvironmentAuth.serverAuthCredentialReason(error),
              EnvironmentAuth.serverAuthDpopFailureReason(error),
            ),
          ),
          Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
            failEnvironmentInternal("internal_error", error),
          ),
        );
        const endTime = yield* Clock.currentTimeNanos;
        const handler = httpEffect.pipe(
          Effect.provideService(EnvironmentAuthenticatedPrincipal, {
            ...session,
            scopes: new Set(session.scopes),
          }),
        );
        return yield* session.subject === EnvironmentAuth.CLOUD_CONNECT_SUBJECT
          ? traceAuthenticatedRelayRequest(handler, { startTime, endTime })
          : handler;
      }).pipe(Effect.catchTags({ EnvironmentAuthInvalidError: appendDpopChallengeOnUnauthorized }));
  }),
);

/**
 * The session, token and WebSocket ticket endpoints, which also answer under the path where this
 * environment forwards a linked one: a client paired there renews and opens sockets with them.
 */
interface EndpointArgs {
  readonly endpoint: { readonly name: string };
}

const makeSessionEndpointHandlers = Effect.gen(function* () {
  const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const sessions = yield* SessionStore.SessionStore;
  const session = Effect.fn("environment.auth.session")(
    function* (args: EndpointArgs) {
      yield* annotateEnvironmentRequest(args.endpoint.name);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const result = yield* serverAuth.getSessionState(request);
      const credential = EnvironmentAuth.selectRequestCredential(
        request,
        sessions.cookieName,
        sessions.legacyCookieName,
      );
      if (
        credential?.source === "legacy-cookie" &&
        result.authenticated &&
        result.sessionMethod === "browser-session-cookie" &&
        result.expiresAt
      ) {
        yield* appendSessionCookie(
          request,
          sessions.cookieName,
          credential.token,
          result.expiresAt,
        );
        yield* appendCredentialResponseHeaders;
      }
      return result;
    },
    Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
      failEnvironmentInternal("internal_error", error),
    ),
  );
  const token = Effect.fn("environment.auth.token")(
    function* (
      args: EndpointArgs & {
        readonly payload: AuthTokenExchangeRequest;
        readonly headers: { readonly dpop?: string | undefined };
      },
    ) {
      yield* annotateEnvironmentRequest(args.endpoint.name);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const requestedScopes =
        args.payload.scope === undefined
          ? undefined
          : (parseOAuthScope(args.payload.scope)?.filter(Schema.is(AuthGrantScope)) ?? null);
      if (requestedScopes === null || requestedScopes?.length === 0) {
        return yield* failEnvironmentInvalidRequest("invalid_scope");
      }
      // Bootstrap exchanges leave the proof unrecorded because its key is not always trusted.
      const proof = args.headers.dpop
        ? yield* checkRequestDpopProof({ request }).pipe(
            Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
              appendDpopChallengeHeader.pipe(
                Effect.andThen(
                  failEnvironmentAuthInvalid(
                    "invalid_credential",
                    EnvironmentAuth.serverAuthDpopFailureReason(error),
                  ),
                ),
              ),
            ),
            Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
              failEnvironmentInternal("access_token_issuance_failed", error),
            ),
          )
        : undefined;
      yield* appendCredentialResponseHeaders;
      if (args.payload.subject_token_type === AuthAccessTokenType) {
        if (requestedScopes !== undefined) {
          return yield* failEnvironmentInvalidRequest("invalid_scope");
        }
        if (!proof) {
          yield* appendDpopChallengeHeader;
          return yield* failEnvironmentAuthInvalid("invalid_credential");
        }
        return yield* serverAuth.renewAccessToken(
          args.payload.subject_token,
          proof.thumbprint,
          proof.consume,
        );
      }
      return yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
        args.payload.subject_token,
        requestedScopes,
        deriveAuthClientMetadata({
          request,
          presented: {
            ...(args.payload.client_label ? { label: args.payload.client_label } : {}),
            ...(args.payload.client_device_type
              ? { deviceType: args.payload.client_device_type }
              : {}),
            ...(args.payload.client_os ? { os: args.payload.client_os } : {}),
          },
        }),
        proof ? { proofKeyThumbprint: proof.thumbprint } : undefined,
      );
    },
    traceRelayRequest,
    Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
      failEnvironmentAuthInvalid(
        EnvironmentAuth.serverAuthCredentialReason(error),
        EnvironmentAuth.serverAuthDpopFailureReason(error),
      ),
    ),
    Effect.catchTags({
      ServerAuthConnectApprovalPendingError: () =>
        currentEnvironmentTraceId.pipe(
          Effect.flatMap((traceId) =>
            Effect.fail(
              new EnvironmentConnectApprovalPendingError({
                code: "connect_approval_pending",
                traceId,
              }),
            ),
          ),
        ),
    }),
    Effect.catchIf(EnvironmentAuth.isServerAuthInvalidRequestError, (error) =>
      failEnvironmentInvalidRequest(EnvironmentAuth.serverAuthInvalidRequestReason(error)),
    ),
    Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
      failEnvironmentInternal("access_token_issuance_failed", error),
    ),
  );
  const webSocketTicket = Effect.fn("environment.auth.webSocketTicket")(
    function* (args: EndpointArgs) {
      yield* annotateEnvironmentRequest(args.endpoint.name);
      const session = yield* EnvironmentAuthenticatedPrincipal;
      yield* appendCredentialResponseHeaders;
      return yield* serverAuth.issueWebSocketTicket(session);
    },
    Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
      failEnvironmentInternal("websocket_ticket_issuance_failed", error),
    ),
  );
  const webSocketTicketFor = Effect.fn("environment.auth.webSocketTicketFor")(
    function* (args: EndpointArgs & { readonly params: { readonly use: AuthWebSocketTicketUse } }) {
      yield* annotateEnvironmentRequest(args.endpoint.name);
      const session = yield* EnvironmentAuthenticatedPrincipal;
      yield* appendCredentialResponseHeaders;
      return yield* serverAuth.issueWebSocketTicket(session, { use: args.params.use });
    },
    Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
      failEnvironmentInternal("websocket_ticket_issuance_failed", error),
    ),
  );
  return { session, token, webSocketTicket, webSocketTicketFor };
});

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "auth",
  Effect.fnUntraced(function* (handlers) {
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const sessions = yield* SessionStore.SessionStore;
    const shared = yield* makeSessionEndpointHandlers;

    return handlers
      .handle("session", shared.session)
      .handle(
        "browserSession",
        Effect.fn("environment.auth.browserSession")(
          function* (args) {
            yield* annotateEnvironmentRequest(args.endpoint.name);
            const request = yield* HttpServerRequest.HttpServerRequest;
            const previousCredential = EnvironmentAuth.selectRequestCredential(
              request,
              sessions.cookieName,
              sessions.legacyCookieName,
            );
            const result = yield* serverAuth.createBrowserSession(
              args.payload.credential,
              deriveAuthClientMetadata({ request }),
              previousCredential &&
                EnvironmentAuth.isBrowserCookieCredential(previousCredential.source)
                ? previousCredential.token
                : undefined,
            );
            const cookieName = result.cookieName ?? sessions.cookieName;
            const selectedCookie = yield* Effect.fromResult(
              Cookies.set(Cookies.empty, cookieName, result.sessionToken, {
                ...sessionCookieOptions(request),
                expires: DateTime.toDate(result.response.expiresAt),
              }),
            ).pipe(Effect.catch(() => failEnvironmentInternal("browser_session_cookie_failed")));
            const sessionCookies = result.expireNormalCookie
              ? yield* Effect.fromResult(
                  Cookies.expireCookie(
                    selectedCookie,
                    sessions.cookieName,
                    sessionCookieOptions(request),
                  ),
                ).pipe(Effect.catch(() => failEnvironmentInternal("browser_session_cookie_failed")))
              : selectedCookie;

            yield* HttpEffect.appendPreResponseHandler((_request, response) =>
              Effect.succeed(HttpServerResponse.mergeCookies(response, sessionCookies)),
            );
            yield* appendCredentialResponseHeaders;
            return result.response;
          },
          Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
            failEnvironmentAuthInvalid(
              EnvironmentAuth.serverAuthCredentialReason(error),
              EnvironmentAuth.serverAuthDpopFailureReason(error),
            ),
          ),
          Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
            failEnvironmentInternal("browser_session_issuance_failed", error),
          ),
        ),
      )
      .handle("token", shared.token)
      .handle("webSocketTicket", shared.webSocketTicket)
      .handle("webSocketTicketFor", shared.webSocketTicketFor)
      .handle(
        "pairingCredential",
        Effect.fn("environment.auth.pairingCredential")(
          function* (args) {
            yield* annotateEnvironmentRequest(args.endpoint.name);
            const session = yield* requireEnvironmentScope(AuthAccessWriteScope);
            const delegatedScopes = args.payload.access
              ? mcpClientScopes(args.payload.access)
              : (args.payload.scopes ?? AuthStandardClientScopes);
            if (
              delegatedScopes.length === 0 ||
              new Set<AuthEnvironmentScope>(delegatedScopes).size !== delegatedScopes.length
            ) {
              return yield* failEnvironmentInvalidRequest("invalid_scope");
            }
            for (const delegatedScope of delegatedScopes) {
              if (!session.scopes.has(delegatedScope)) {
                return yield* failEnvironmentScopeRequired(delegatedScope);
              }
            }
            return yield* serverAuth.issuePairingCredential(args.payload);
          },
          Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
            failEnvironmentInternal("pairing_credential_issuance_failed", error),
          ),
          Effect.catchTags({
            ManagedPolicyRefusedError: (error) =>
              Effect.fail(new EnvironmentHttpForbiddenError({ message: error.message })),
          }),
        ),
      )
      .handle(
        "revokePairingLink",
        Effect.fn("environment.auth.revokePairingLink")(
          function* (args) {
            yield* annotateEnvironmentRequest(args.endpoint.name);
            yield* requireEnvironmentScope(AuthAccessWriteScope);
            const revoked = yield* serverAuth.revokePairingLink(args.payload.id);
            return { revoked };
          },
          Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
            failEnvironmentInternal("pairing_link_revoke_failed", error),
          ),
        ),
      )
      .handle(
        "revokeClient",
        Effect.fn("environment.auth.revokeClient")(
          function* (args) {
            yield* annotateEnvironmentRequest(args.endpoint.name);
            const session = yield* requireEnvironmentScope(AuthAccessWriteScope);
            const revoked = yield* serverAuth.revokeClientSession(
              session.sessionId,
              args.payload.sessionId,
            );
            return { revoked };
          },
          Effect.catchTags({
            ServerAuthForbiddenOperationError: () =>
              failEnvironmentOperationForbidden("current_session_revoke_not_allowed"),
          }),
          Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
            failEnvironmentInternal("client_session_revoke_failed", error),
          ),
        ),
      )
      .handle(
        "setClientAccess",
        Effect.fn("environment.auth.setClientAccess")(
          function* (args) {
            yield* annotateEnvironmentRequest(args.endpoint.name);
            const session = yield* requireEnvironmentScope(AuthAccessWriteScope);
            const changed = yield* serverAuth.setClientAccess(
              session.scopes,
              args.payload.sessionId,
              args.payload.access,
            );
            return { changed };
          },
          Effect.catchTags({
            ServerAuthClientAccessScopeRequiredError: (error) =>
              failEnvironmentScopeRequired(error.requiredScope),
          }),
          Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
            failEnvironmentInternal("client_access_change_failed", error),
          ),
        ),
      )
      .handle(
        "approveConnectDevice",
        Effect.fn("environment.auth.approveConnectDevice")(
          function* (args) {
            yield* annotateEnvironmentRequest(args.endpoint.name);
            yield* requireEnvironmentScope(AuthAccessWriteScope);
            const approved = yield* serverAuth.approveConnectDevice(args.payload.pairingLinkId);
            return { approved };
          },
          Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
            failEnvironmentInternal("connect_device_approve_failed", error),
          ),
        ),
      )
      .handle(
        "revokeConnectDevice",
        Effect.fn("environment.auth.revokeConnectDevice")(
          function* (args) {
            yield* annotateEnvironmentRequest(args.endpoint.name);
            yield* requireEnvironmentScope(AuthAccessWriteScope);
            const revoked = yield* serverAuth.revokeConnectDevice(args.payload.proofKeyThumbprint);
            return { revoked };
          },
          Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
            failEnvironmentInternal("connect_device_revoke_failed", error),
          ),
        ),
      )
      .handle(
        "revokeOtherClients",
        Effect.fn("environment.auth.revokeOtherClients")(
          function* (args) {
            yield* annotateEnvironmentRequest(args.endpoint.name);
            const session = yield* requireEnvironmentScope(AuthAccessWriteScope);
            const revokedCount = yield* serverAuth.revokeOtherClientSessions(session.sessionId);
            return { revokedCount };
          },
          Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
            failEnvironmentInternal("client_session_revoke_failed", error),
          ),
        ),
      );
  }),
);

const forwardedSessionGroup = EnvironmentHttpApi.groups.auth.endpoints;
const ForwardedSessionApi = HttpApi.make("t3-peer-forward").add(
  HttpApiGroup.make("forwardedSession")
    .add(forwardedSessionGroup.session)
    .add(forwardedSessionGroup.token)
    .add(forwardedSessionGroup.webSocketTicket)
    .add(forwardedSessionGroup.webSocketTicketFor),
);

/**
 * This environment's own session endpoints, again under each path where it forwards a linked
 * environment (`/peers/<environmentId>/`). A client paired there holds a session here, and renews
 * it and opens its sockets at the base path it was paired at, as with any environment.
 */
export const layerForwardedSessionRoutes = HttpApiBuilder.layer(ForwardedSessionApi).pipe(
  Layer.provide(
    HttpApiBuilder.group(
      ForwardedSessionApi,
      "forwardedSession",
      Effect.fnUntraced(function* (handlers) {
        const shared = yield* makeSessionEndpointHandlers;
        return handlers
          .handle("session", shared.session)
          .handle("token", shared.token)
          .handle("webSocketTicket", shared.webSocketTicket)
          .handle("webSocketTicketFor", shared.webSocketTicketFor);
      }),
    ),
  ),
  Layer.provide(
    Layer.effect(
      HttpRouter.HttpRouter,
      HttpRouter.HttpRouter.pipe(
        Effect.map((router) => router.prefixed(`${PEER_FORWARD_ROUTE_PREFIX}/:peerEnvironmentId`)),
      ),
    ),
  ),
);
