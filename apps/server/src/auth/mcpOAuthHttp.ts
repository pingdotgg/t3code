import {
  AuthMcpApprovalError,
  AuthMcpAuthorizationRequest,
  AuthMcpClientAccess,
  AuthMcpClientRegistration,
  AuthMcpRegistrationError,
  mcpClientScopes,
} from "@t3tools/contracts/auth";
import {
  type EnvironmentCloudLinkStateResult,
  EnvironmentHttpApi,
} from "@t3tools/contracts/environmentHttp";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";

import * as CloudLink from "../cloud/CloudLink.ts";
import { agentApprovalAppUrlConfig } from "../cloud/publicConfig.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import * as McpOAuth from "./McpOAuth.ts";
import { renderErrorPage } from "./mcpOAuthHtml.ts";

const APPROVAL_PAGE_PATH = "/connect-agent";
const HOSTED_APPROVAL_PATH = "/approve-agent";

const PAGE_HEADERS = {
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
  "x-frame-options": "DENY",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

// OAuth responses contain credentials and must not be cached.
const noStore = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(
    HttpServerResponse.setHeaders(response, { "cache-control": "no-store", pragma: "no-cache" }),
  ),
);

const requestUrls = Effect.map(HttpServerRequest.HttpServerRequest, McpOAuth.requestUrls);
const decodeAuthorizationRequest = Schema.decodeEffect(AuthMcpAuthorizationRequest);
// Decoded by the handler so malformed metadata gets the RFC 7591 error, not HttpApi's empty 400.
const decodeClientRegistration = Schema.decodeUnknownEffect(
  Schema.fromJsonString(AuthMcpClientRegistration),
);

/**
 * An unverified client or redirect is reported, never redirected; any other problem goes back to
 * the agent through its (verified) redirect URI.
 */
const forwardedAuthorization =
  /* Request instrumentation already owns the span; keep this helper in that context. */
  Effect.fnUntraced(function* (
    oauth: McpOAuth.McpOAuth["Service"],
    request: AuthMcpAuthorizationRequest,
  ) {
    const urls = yield* requestUrls;
    return yield* oauth.validateAuthorization({ urls, request }).pipe(
      Effect.catchTags({
        McpOAuthPageError: (error) =>
          Effect.fail(new AuthMcpApprovalError({ message: error.description })),
        McpOAuthRedirectError: (error) =>
          Effect.succeed({ redirectTo: McpOAuth.redirectForError(error, urls.issuer) }),
      }),
    );
  });

export type McpOAuthCloudLinkState = Pick<
  EnvironmentCloudLinkStateResult,
  "linked" | "linkRevoked" | "tunnelHostname"
>;

export const layerWithLinkState = <E = never>(
  readLinkState: () => Effect.Effect<McpOAuthCloudLinkState, E>,
) =>
  HttpApiBuilder.group(
    EnvironmentHttpApi,
    "mcpOAuth",
    Effect.fnUntraced(function* (handlers) {
      const oauth = yield* McpOAuth.McpOAuth;
      const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const serverEnvironment = yield* ServerEnvironment.ServerEnvironmentIdentity;
      const hostedAppUrl = yield* agentApprovalAppUrlConfig.pipe(
        Effect.orElseSucceed(() => DEFAULT_HOSTED_APP_URL),
      );
      // T3 Connect serves this host, so the owner can approve on the hosted app by signing in there.
      const hostedApprovalUrl = (issuer: string, search: string) =>
        readLinkState().pipe(
          Effect.flatMap((state) =>
            state.linked && !state.linkRevoked && state.tunnelHostname === new URL(issuer).hostname
              ? serverEnvironment.getEnvironmentId.pipe(
                  Effect.map((environmentId) => {
                    const url = new URL(HOSTED_APPROVAL_PATH, hostedAppUrl);
                    url.search = search;
                    url.searchParams.set("environment", environmentId);
                    return Option.some(url.toString());
                  }),
                )
              : Effect.succeedNone,
          ),
          Effect.orElseSucceed(Option.none),
        );
      const protectedResource = () =>
        requestUrls.pipe(Effect.map(McpOAuth.protectedResourceMetadata));

      return handlers
        .handle("protectedResource", protectedResource)
        .handle("mcpProtectedResource", protectedResource)
        .handle("authorizationServer", () =>
          requestUrls.pipe(Effect.map(McpOAuth.authorizationServerMetadata)),
        )
        .handleRaw("register", ({ request }) =>
          request.text.pipe(
            Effect.orDie,
            Effect.flatMap(decodeClientRegistration),
            Effect.mapError(
              (cause) =>
                new AuthMcpRegistrationError({
                  error: "invalid_client_metadata",
                  error_description: `Invalid client metadata: ${cause.message}`,
                }),
            ),
            Effect.flatMap(oauth.register),
            Effect.map((client) => ({
              client_id: client.clientId,
              client_name: client.name,
              redirect_uris: client.redirectUris,
              grant_types: ["authorization_code" as const],
              response_types: ["code" as const],
              token_endpoint_auth_method: "none" as const,
            })),
            Effect.tap(() => noStore),
          ),
        )
        .handleRaw("authorize", ({ request }) =>
          Effect.gen(function* () {
            const urls = yield* requestUrls;
            const url = new URL(request.url, urls.issuer);
            const authorizationRequest = yield* decodeAuthorizationRequest(
              Object.fromEntries(url.searchParams),
            ).pipe(Effect.orDie);
            const authorization = yield* oauth
              .validateAuthorization({ urls, request: authorizationRequest })
              .pipe(Effect.result);
            const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer" };
            if (Result.isSuccess(authorization)) {
              // A link needs a plain pairing code, so it stays on this environment's own page.
              const hosted = authorization.success.client.peerLink
                ? Option.none()
                : yield* hostedApprovalUrl(urls.issuer, url.search);
              return HttpServerResponse.redirect(
                Option.getOrElse(hosted, () => `${APPROVAL_PAGE_PATH}${url.search}`),
                { headers },
              );
            }
            const error = authorization.failure;
            return error._tag === "McpOAuthPageError"
              ? HttpServerResponse.text(renderErrorPage(error.description), {
                  status: 400,
                  contentType: "text/html; charset=utf-8",
                  headers: PAGE_HEADERS,
                })
              : HttpServerResponse.redirect(McpOAuth.redirectForError(error, urls.issuer), {
                  headers,
                });
          }),
        )
        .handle("approval", ({ payload, request }) =>
          Effect.gen(function* () {
            const resolved = yield* forwardedAuthorization(oauth, payload);
            if ("redirectTo" in resolved) return resolved;
            const urls = yield* requestUrls;
            const session = yield* oauth.approvingSession(request, resolved);
            yield* noStore;
            return {
              clientName: resolved.client.name,
              redirectHost: new URL(resolved.redirectUri).host,
              environmentHost: new URL(urls.issuer).host,
              ...(oauth.runtimeModeCeiling === undefined
                ? {}
                : { runtimeModeCeiling: oauth.runtimeModeCeiling }),
              ...(session === undefined
                ? {}
                : {
                    csrfToken: session.csrfToken,
                    oneClickAccess: AuthMcpClientAccess.literals.filter((access) =>
                      mcpClientScopes(access).every((scope) => session.scopes.includes(scope)),
                    ),
                  }),
            };
          }),
        )
        .handle("decision", ({ payload, request }) =>
          Effect.gen(function* () {
            const resolved = yield* forwardedAuthorization(oauth, payload.authorization);
            if ("redirectTo" in resolved) return resolved;
            yield* noStore;
            const { decision } = payload;
            if (decision._tag === "deny") return { redirectTo: oauth.deny(resolved) };
            return yield* oauth.approve({ request, authorization: resolved, decision }).pipe(
              Effect.map((redirectTo) => ({ redirectTo })),
              Effect.mapError(
                (error) =>
                  new AuthMcpApprovalError({
                    message: error.message,
                    ...(error._tag === "ServerAuthMcpApprovalCodeError"
                      ? { codeRejected: true }
                      : {}),
                  }),
              ),
            );
          }),
        )
        .handle("token", ({ payload, request }) =>
          Effect.gen(function* () {
            yield* noStore;
            return yield* oauth.exchangeCode({ request, urls: yield* requestUrls, token: payload });
          }),
        )
        .handle("revoke", ({ payload }) =>
          Effect.gen(function* () {
            yield* noStore;
            // RFC 7009 §2.2: an unknown or already revoked token gets the same 200 as a revoked one.
            if (payload.token === undefined) return;
            yield* environmentAuth
              .revokeMcpClientToken(Redacted.value(payload.token))
              .pipe(Effect.orDie);
          }),
        );
    }),
  );

export const layer = Layer.unwrap(
  Effect.map(CloudLink.CloudLink, (cloudLink) => layerWithLinkState(cloudLink.linkState)),
);
