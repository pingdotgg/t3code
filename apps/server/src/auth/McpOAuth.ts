import {
  AuthAccessWriteScope,
  AuthMcpClientAccess,
  AuthMcpRegistrationError,
  AuthMcpTokenError,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  MCP_PEER_LINK_SOFTWARE_ID,
  mcpClientScopes,
  parseMcpApprovalCode,
  type AuthMcpApprovalDecision,
  type AuthMcpAuthorizationRequest,
  type AuthMcpAuthorizationServerMetadata,
  type AuthMcpClientRegistration,
  type AuthMcpProtectedResourceMetadata,
  type AuthMcpTokenRequest,
  type AuthMcpTokenResult,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { encodeOAuthScope, parseOAuthScope } from "@t3tools/shared/oauthScope";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import { hostedAppUrlConfig } from "../cloud/publicConfig.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as PayloadSigner from "./PayloadSigner.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import {
  base64UrlDecodeUtf8,
  base64UrlEncode,
  deriveAuthClientMetadata,
  timingSafeEqualBase64Url,
} from "./utils.ts";
import { requestUrl } from "../requestUrl.ts";

// Request-derived origins support loopback, Tailscale and tunnels.
// Signed client metadata keeps unauthenticated registration stateless.

const SIGNING_SECRET_NAME = "mcp-oauth-signing-key";
const AUTHORIZATION_CODE_TTL_MS = 60_000;
const MAX_CLIENT_NAME_LENGTH = 100;
const MAX_REDIRECT_URIS = 10;
const MAX_REDIRECT_URI_LENGTH = 512;
// The client_id rides in the authorize URL. Past the original five-URI limit, cap it to leave room
// under Node's 16 KB header cap for an encoded redirect_uri and state.
const MAX_UNBOUNDED_CLIENT_ID_REDIRECT_URIS = 5;
const MAX_CLIENT_ID_LENGTH = 10_240;
const DEFAULT_CLIENT_NAME = "MCP client";
const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);
const CODE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const CODE_VERIFIER_PATTERN = /^[A-Za-z0-9\-._~]{43,128}$/;

const MCP_OAUTH_SCOPES = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];

export interface McpOAuthUrls {
  readonly issuer: string;
  readonly resource: string;
}

export const requestUrls = (request: HttpServerRequest.HttpServerRequest): McpOAuthUrls => {
  const origin = Option.match(requestUrl(request), {
    onNone: () => "http://localhost",
    onSome: (url) => url.origin,
  });
  return { issuer: origin, resource: `${origin}/mcp` };
};

export const protectedResourceMetadata = (
  urls: McpOAuthUrls,
): AuthMcpProtectedResourceMetadata => ({
  resource: urls.resource,
  authorization_servers: [urls.issuer],
  scopes_supported: MCP_OAUTH_SCOPES,
  bearer_methods_supported: ["header"],
  resource_name: "T3 Code",
});

export const authorizationServerMetadata = (
  urls: McpOAuthUrls,
): AuthMcpAuthorizationServerMetadata => ({
  issuer: urls.issuer,
  authorization_endpoint: `${urls.issuer}/oauth/mcp/authorize`,
  token_endpoint: `${urls.issuer}/oauth/mcp/token`,
  registration_endpoint: `${urls.issuer}/oauth/mcp/register`,
  revocation_endpoint: `${urls.issuer}/oauth/mcp/revoke`,
  response_types_supported: ["code"],
  grant_types_supported: ["authorization_code", "refresh_token"],
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: ["none"],
  scopes_supported: MCP_OAUTH_SCOPES,
  authorization_response_iss_parameter_supported: true,
});

const parseRedirect = (value: string): URL | undefined => {
  // URL.hash misses empty fragments, which RFC 6749 §3.1.2 also forbids.
  if (value.length > MAX_REDIRECT_URI_LENGTH || value.includes("#")) return undefined;
  try {
    const url = new URL(value);
    const allowed =
      url.protocol === "https:" ||
      (url.protocol === "http:" && LOOPBACK_HOSTNAMES.has(url.hostname));
    return allowed && url.username === "" && url.password === "" ? url : undefined;
  } catch {
    return undefined;
  }
};

/** Loopback redirects ignore port (RFC 8252 §7.3); HTTPS redirects match exactly. */
export const redirectMatches = (registered: string, presented: string): boolean => {
  const left = parseRedirect(registered);
  const right = parseRedirect(presented);
  if (left === undefined || right === undefined) return false;
  if (left.protocol === "https:" || right.protocol === "https:") return left.href === right.href;
  return (
    left.hostname === right.hostname &&
    left.pathname === right.pathname &&
    left.search === right.search
  );
};

const sameResource = (urls: McpOAuthUrls, presented: string | undefined): boolean => {
  if (presented === undefined) return true;
  // URL.hash and URL.search miss empty fragments/queries; RFC 8707 §2 forbids fragments and our resource URI has no query or userinfo.
  if (presented.includes("#") || presented.includes("?")) return false;
  try {
    const url = new URL(presented);
    if (url.search !== "" || url.username !== "" || url.password !== "") return false;
    return `${url.origin}${url.pathname.replace(/\/+$/u, "")}` === urls.resource;
  } catch {
    return false;
  }
};

const ClientIdPayload = Schema.Struct({
  v: Schema.Literal(1),
  n: Schema.String,
  r: Schema.Array(Schema.String),
  /** Registered as another T3 Code environment's peer link. */
  p: Schema.optionalKey(Schema.Literal(1)),
  /** Unique registration id for clients that asked for refresh tokens. */
  f: Schema.optionalKey(Schema.String),
});
const decodeClientIdPayload = Schema.decodeUnknownOption(Schema.fromJsonString(ClientIdPayload));

const RefreshGrant = Schema.Struct({
  sessionId: AuthSessionId,
  access: AuthMcpClientAccess,
  binding: Schema.String,
  generation: Schema.Int,
});
const encodeRefreshGrant = Schema.encodeEffect(Schema.fromJsonString(RefreshGrant));
const decodeRefreshGrant = Schema.decodeUnknownOption(Schema.fromJsonString(RefreshGrant));

export interface McpOAuthClient {
  readonly refreshable: boolean;
  readonly clientId: string;
  readonly name: string;
  readonly redirectUris: ReadonlyArray<string>;
  readonly peerLink: boolean;
}

export class McpOAuthPageError extends Schema.TaggedError<McpOAuthPageError>()(
  "McpOAuthPageError",
  { description: Schema.String },
) {
  override get message(): string {
    return this.description;
  }
}

export class McpOAuthRedirectError extends Schema.TaggedError<McpOAuthRedirectError>()(
  "McpOAuthRedirectError",
  {
    error: Schema.Literals(["invalid_request", "unsupported_response_type", "invalid_target"]),
    description: Schema.String,
    redirectUri: Schema.String,
    state: Schema.optional(Schema.RedactedFromValue(Schema.String)),
  },
) {}

export interface AuthorizationRequest {
  readonly client: McpOAuthClient;
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly state: Redacted.Redacted<string> | undefined;
  readonly resource: string;
  readonly issuer: string;
}

interface PendingCode {
  readonly clientId: string;
  readonly clientName: string;
  readonly peerLink: boolean;
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly resource: string;
  readonly access: AuthMcpClientAccess;
  readonly approvedAtRevocationCount: number;
  readonly expiresAtMs: number;
}

export type ApprovalDecision = Exclude<AuthMcpApprovalDecision, { readonly _tag: "deny" }>;

export class McpOAuth extends Context.Service<
  McpOAuth,
  {
    readonly register: (
      input: AuthMcpClientRegistration,
    ) => Effect.Effect<McpOAuthClient, AuthMcpRegistrationError>;
    /** Page errors must never redirect. */
    readonly validateAuthorization: (input: {
      readonly urls: McpOAuthUrls;
      readonly request: AuthMcpAuthorizationRequest;
    }) => Effect.Effect<AuthorizationRequest, McpOAuthPageError | McpOAuthRedirectError>;
    /** A browser cookie session, or a T3 Connect session from the hosted app, that may approve. */
    readonly approvingSession: (
      request: HttpServerRequest.HttpServerRequest,
      authorization: AuthorizationRequest,
    ) => Effect.Effect<
      | { readonly csrfToken: string; readonly scopes: ReadonlyArray<AuthEnvironmentScope> }
      | undefined
    >;
    readonly approve: (input: {
      readonly request: HttpServerRequest.HttpServerRequest;
      readonly authorization: AuthorizationRequest;
      readonly decision: ApprovalDecision;
    }) => Effect.Effect<string, EnvironmentAuth.ServerAuthMcpApprovalCodeError | McpOAuthPageError>;
    readonly deny: (authorization: AuthorizationRequest) => string;
    /** A managed policy's runtime-mode ceiling, shown on the approval page. */
    readonly runtimeModeCeiling:
      | { readonly organization: string; readonly maxRuntimeMode: RuntimeMode }
      | undefined;
    readonly revoke: (
      token: string,
    ) => Effect.Effect<boolean, EnvironmentAuth.ServerAuthInternalError>;
    readonly exchangeToken: (input: {
      readonly request: HttpServerRequest.HttpServerRequest;
      readonly urls: McpOAuthUrls;
      readonly token: AuthMcpTokenRequest;
    }) => Effect.Effect<AuthMcpTokenResult, AuthMcpTokenError>;
  }
>()("t3/auth/McpOAuth") {}

const redirectWith = (
  redirectUri: string,
  params: Record<string, string | Redacted.Redacted<string> | undefined>,
) => {
  const url = new URL(redirectUri);
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined) {
      url.searchParams.set(name, Redacted.isRedacted(value) ? Redacted.value(value) : value);
    }
  }
  return url.toString();
};

export const redirectForError = (error: McpOAuthRedirectError, issuer: string) =>
  redirectWith(error.redirectUri, {
    error: error.error,
    error_description: error.description,
    state: error.state,
    iss: issuer,
  });

const make = Effect.gen(function* () {
  const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const random = yield* SecureRandom.SecureRandom;
  const digester = yield* Digest.Digest;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const linksDisabled = managedCapabilityDenial(serverSettings.managedPolicy, "linkedEnvironments");
  const signer = yield* PayloadSigner.fromSecret(
    yield* secretStore.getOrCreateRandom(SIGNING_SECRET_NAME, 32).pipe(Effect.orDie),
  );
  const codes = yield* Ref.make<ReadonlyMap<string, PendingCode>>(new Map());

  const sign = (domain: string, payload: string) => signer.sign(`${domain}.${payload}`);

  const signClientId = (
    name: string,
    redirectUris: ReadonlyArray<string>,
    peerLink: boolean,
    registration: string | undefined,
  ) => {
    const body = base64UrlEncode(
      JSON.stringify({
        v: 1,
        n: name,
        r: redirectUris,
        f: registration,
        ...(peerLink ? { p: 1 } : {}),
      }),
    );
    return sign("mcp-client-id", body).pipe(Effect.map((signature) => `${body}.${signature}`));
  };

  // Untraced: only called inside the traced McpOAuth methods below.
  const parseClientId = Effect.fnUntraced(function* (
    clientId: string,
  ): Effect.fn.Return<McpOAuthClient | undefined> {
    const [body, signature, extra] = clientId.split(".");
    if (!body || !signature || extra !== undefined) return undefined;
    const verified = yield* signer.verify(`mcp-client-id.${body}`, signature);
    if (!verified) return undefined;
    const json = Option.liftThrowable(base64UrlDecodeUtf8)(body);
    if (Option.isNone(json)) return undefined;
    return Option.getOrUndefined(
      decodeClientIdPayload(json.value).pipe(
        Option.map((payload) => ({
          clientId,
          name: payload.n,
          redirectUris: payload.r,
          peerLink: payload.p === 1,
          refreshable: payload.f !== undefined && payload.p !== 1,
        })),
      ),
    );
  });

  const pkceVerifies = (verifier: string, challenge: string) =>
    CODE_VERIFIER_PATTERN.test(verifier)
      ? digester.digest(Digest.sha256, new TextEncoder().encode(verifier)).pipe(
          Effect.orDie,
          Effect.map((digest) => timingSafeEqualBase64Url(base64UrlEncode(digest), challenge)),
        )
      : Effect.succeed(false);

  const csrfToken = (holder: string, authorization: AuthorizationRequest) =>
    sign(
      "mcp-csrf",
      JSON.stringify([
        holder,
        authorization.client.clientId,
        authorization.redirectUri,
        authorization.codeChallenge,
      ]),
    );

  const register: McpOAuth["Service"]["register"] = Effect.fn("McpOAuth.register")(
    function* (metadata) {
      const rawName = metadata.client_name?.trim() ?? "";
      const name = (rawName.length > 0 ? rawName : DEFAULT_CLIENT_NAME).slice(
        0,
        MAX_CLIENT_NAME_LENGTH,
      );
      const redirectUris = metadata.redirect_uris ?? [];
      if (redirectUris.length === 0 || redirectUris.length > MAX_REDIRECT_URIS) {
        return yield* new AuthMcpRegistrationError({
          error: "invalid_redirect_uri",
          error_description: `Register between 1 and ${MAX_REDIRECT_URIS} redirect URIs.`,
        });
      }
      if (!redirectUris.every((uri) => parseRedirect(uri) !== undefined)) {
        return yield* new AuthMcpRegistrationError({
          error: "invalid_redirect_uri",
          error_description:
            "Redirect URIs must be https, or http on localhost, 127.0.0.1 or [::1].",
        });
      }
      // RFC 7591 allows ignoring unsupported registration options; all clients use public PKCE.
      const peerLink = metadata.software_id === MCP_PEER_LINK_SOFTWARE_ID;
      if (peerLink && linksDisabled !== undefined) {
        return yield* new AuthMcpRegistrationError({
          error: "invalid_client_metadata",
          error_description: linksDisabled,
        });
      }
      const refreshable = !peerLink && metadata.grant_types?.includes("refresh_token") === true;
      const registration = refreshable ? yield* random.uuidV4().pipe(Effect.orDie) : undefined;
      const clientId = yield* signClientId(name, redirectUris, peerLink, registration);
      if (
        redirectUris.length > MAX_UNBOUNDED_CLIENT_ID_REDIRECT_URIS &&
        clientId.length > MAX_CLIENT_ID_LENGTH
      ) {
        return yield* new AuthMcpRegistrationError({
          error: "invalid_redirect_uri",
          error_description: "Redirect URIs are too long to fit in an authorization request.",
        });
      }
      return {
        clientId,
        name,
        redirectUris,
        peerLink,
        refreshable,
      };
    },
  );

  const validateAuthorization: McpOAuth["Service"]["validateAuthorization"] = Effect.fn(
    "McpOAuth.validateAuthorization",
  )(function* ({ urls, request }) {
    const client = yield* parseClientId(request.client_id ?? "");
    if (client === undefined) {
      return yield* new McpOAuthPageError({
        // A local link opened on another computer reaches that computer's own server.
        description: LOOPBACK_HOSTNAMES.has(new URL(urls.issuer).hostname)
          ? "This T3 Code server doesn't recognize the app. If your agent runs on another computer, open this link on that computer."
          : "This sign-in link names an unknown app. Start the sign-in again from it.",
      });
    }
    if (client.peerLink && linksDisabled !== undefined) {
      return yield* new McpOAuthPageError({ description: linksDisabled });
    }
    const redirectUri = request.redirect_uri;
    if (
      redirectUri === undefined ||
      !client.redirectUris.some((registered) => redirectMatches(registered, redirectUri))
    ) {
      return yield* new McpOAuthPageError({
        description: "This sign-in link sends you to an address the app did not register.",
      });
    }
    const state = request.state;
    const fail = (error: McpOAuthRedirectError["error"], description: string) =>
      new McpOAuthRedirectError({
        error,
        description,
        redirectUri,
        ...(state === undefined ? {} : { state }),
      });
    if (request.response_type !== "code") {
      return yield* fail("unsupported_response_type", "Only response_type=code is supported.");
    }
    const codeChallenge = request.code_challenge;
    if (
      request.code_challenge_method !== "S256" ||
      codeChallenge === undefined ||
      !CODE_CHALLENGE_PATTERN.test(codeChallenge)
    ) {
      return yield* fail("invalid_request", "PKCE with code_challenge_method=S256 is required.");
    }
    if (!sameResource(urls, request.resource)) {
      return yield* fail("invalid_target", `This server only issues tokens for ${urls.resource}.`);
    }
    return {
      client,
      redirectUri,
      codeChallenge,
      state,
      resource: urls.resource,
      issuer: urls.issuer,
    } satisfies AuthorizationRequest;
  });

  const approvingSession: McpOAuth["Service"]["approvingSession"] = (request, authorization) =>
    environmentAuth.authenticateHttpRequest(request).pipe(
      Effect.flatMap((session) =>
        // Approving manages access, and a session may only hand out scopes it holds.
        session.scopes.includes(AuthAccessWriteScope) &&
        session.scopes.includes(AuthOrchestrationReadScope)
          ? // The hosted app may get a fresh credential per call, all bound to one browser key.
            csrfToken(
              session.proofKeyThumbprint === undefined
                ? session.sessionId
                : `dpop:${session.proofKeyThumbprint}`,
              authorization,
            ).pipe(Effect.map((token) => ({ csrfToken: token, scopes: session.scopes })))
          : Effect.undefined,
      ),
      Effect.orElseSucceed(() => undefined),
    );

  const mintCode = Effect.fn("McpOAuth.mintCode")(function* (
    authorization: AuthorizationRequest,
    access: AuthMcpClientAccess,
    approvedAtRevocationCount: number,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const code = Buffer.from(yield* random.randomBytes(32)).toString("base64url");
    yield* Ref.update(codes, (current) => {
      const next = new Map(Array.from(current).filter(([, pending]) => pending.expiresAtMs > now));
      next.set(code, {
        clientId: authorization.client.clientId,
        clientName: authorization.client.name,
        peerLink: authorization.client.peerLink,
        redirectUri: authorization.redirectUri,
        codeChallenge: authorization.codeChallenge,
        resource: authorization.resource,
        access,
        approvedAtRevocationCount,
        expiresAtMs: now + AUTHORIZATION_CODE_TTL_MS,
      });
      return next;
    });
    return code;
  });

  const approve: McpOAuth["Service"]["approve"] = Effect.fn("McpOAuth.approve")(function* (input) {
    if (input.authorization.client.peerLink && linksDisabled !== undefined) {
      return yield* new McpOAuthPageError({ description: linksDisabled });
    }
    const { decision } = input;
    // Read before the approver is checked: "revoke all others" then ends this sign-in whether
    // it lands before the check or after the code is handed out.
    const approvedAtRevocationCount = yield* environmentAuth.otherSessionRevocationCount;
    let access = decision.access;
    if (decision._tag === "pairing-code") {
      // An approval code is for one app's sign-in, never for linking another environment.
      if (input.authorization.client.peerLink && parseMcpApprovalCode(decision.code)) {
        return yield* new McpOAuthPageError({
          description: "Linking needs a plain pairing code, not an app approval code.",
        });
      }
      access = yield* environmentAuth
        .consumeMcpApprovalCode(decision.code, decision.access, input.authorization.client.peerLink)
        .pipe(
          Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (cause) =>
            Effect.logError("MCP approval code check failed.", { cause }).pipe(
              Effect.andThen(
                Effect.fail(
                  new McpOAuthPageError({
                    description: "The code could not be checked. Try again.",
                  }),
                ),
              ),
            ),
          ),
        );
    } else {
      const session = yield* approvingSession(input.request, input.authorization);
      if (
        session === undefined ||
        !timingSafeEqualBase64Url(decision.csrfToken, session.csrfToken) ||
        !mcpClientScopes(decision.access).every((scope) => session.scopes.includes(scope))
      ) {
        return yield* new McpOAuthPageError({
          description: "Your session cannot approve this request. Enter a pairing code instead.",
        });
      }
    }
    const code = yield* mintCode(input.authorization, access, approvedAtRevocationCount);
    yield* Effect.logInfo("Approved an MCP client sign-in.", {
      client: input.authorization.client.name,
      access,
      method: decision._tag,
    });
    return redirectWith(input.authorization.redirectUri, {
      code,
      state: input.authorization.state,
      iss: input.authorization.issuer,
    });
  });

  const deny: McpOAuth["Service"]["deny"] = (authorization) =>
    redirectWith(authorization.redirectUri, {
      error: "access_denied",
      state: authorization.state,
      iss: authorization.issuer,
    });

  const bindingFor = (clientId: string, resource: string) =>
    sign("mcp-refresh-binding", JSON.stringify([clientId, resource]));

  const refreshToken = Effect.fnUntraced(function* (grant: typeof RefreshGrant.Type) {
    const body = base64UrlEncode(yield* encodeRefreshGrant(grant).pipe(Effect.orDie));
    return `mrt.${body}.${yield* sign("mcp-refresh", body)}`;
  });

  const readRefresh = Effect.fnUntraced(function* (token: string) {
    const [prefix, body, signature, extra] = token.split(".");
    if (prefix !== "mrt" || !body || !signature || extra !== undefined) return undefined;
    if (!(yield* signer.verify(`mcp-refresh.${body}`, signature))) return undefined;
    return Option.getOrUndefined(decodeRefreshGrant(base64UrlDecodeUtf8(body)));
  });

  const revoke = Effect.fn("McpOAuth.revoke")(function* (token: string) {
    const grant = yield* readRefresh(token);
    return grant === undefined
      ? yield* environmentAuth.revokeMcpClientToken(token)
      : yield* environmentAuth.revokeSession(grant.sessionId);
  });

  const exchangeToken: McpOAuth["Service"]["exchangeToken"] = Effect.fn("McpOAuth.exchangeToken")(
    function* ({ request, urls, token }) {
      const fail = (error: AuthMcpTokenError["error"], description: string) =>
        new AuthMcpTokenError({ error, error_description: description });
      if (token.grant_type === "refresh_token") {
        if (!token.client_id || !token.refresh_token) {
          return yield* fail("invalid_request", "client_id and refresh_token are required.");
        }
        const grant = yield* readRefresh(Redacted.value(token.refresh_token));
        if (
          !grant ||
          !sameResource(urls, token.resource) ||
          grant.binding !== (yield* bindingFor(token.client_id, urls.resource))
        ) {
          return yield* fail("invalid_grant", "Invalid refresh grant.");
        }
        const scopes = mcpClientScopes(grant.access);
        if (token.scope !== undefined) {
          const requested = parseOAuthScope(token.scope);
          if (
            !requested ||
            requested.length !== scopes.length ||
            !scopes.every((s) => requested.includes(s))
          ) {
            return yield* fail("invalid_scope", "Refresh with the original scope or omit scope.");
          }
        }
        const issued = yield* environmentAuth.rotateMcpSession(grant).pipe(Effect.orDie);
        if (!issued) {
          // A consumed generation was presented again. End the whole grant (RFC 9700 §4.14).
          yield* environmentAuth.revokeSession(grant.sessionId).pipe(Effect.orDie);
          return yield* fail("invalid_grant", "Refresh grant expired, revoked or already used.");
        }
        const now = yield* Clock.currentTimeMillis;
        return {
          access_token: issued.token,
          refresh_token: yield* refreshToken({ ...grant, generation: grant.generation + 1 }),
          token_type: "Bearer",
          expires_in: Math.max(0, Math.floor((issued.expiresAt.epochMilliseconds - now) / 1000)),
          scope: encodeOAuthScope(scopes),
        };
      }
      if (token.grant_type !== "authorization_code") {
        return yield* fail("unsupported_grant_type", "Unsupported grant type.");
      }
      const { redirect_uri: redirectUri, client_id: clientId } = token;
      const code = token.code && Redacted.value(token.code);
      const verifier = token.code_verifier && Redacted.value(token.code_verifier);
      if (!code || !redirectUri || !clientId || !verifier) {
        return yield* fail(
          "invalid_request",
          "code, redirect_uri, client_id and code_verifier are required.",
        );
      }
      const client = yield* parseClientId(clientId);
      if (client === undefined) {
        return yield* fail("invalid_client", "The client is unknown.");
      }
      // A presented code is spent even when a later check fails (RFC 6749 §4.1.2).
      const pending = yield* Ref.modify(codes, (current) => {
        const found = current.get(code);
        if (found === undefined) return [undefined, current] as const;
        const next = new Map(current);
        next.delete(code);
        return [found, next] as const;
      });
      const now = yield* Clock.currentTimeMillis;
      if (
        pending === undefined ||
        pending.expiresAtMs <= now ||
        pending.clientId !== clientId ||
        pending.redirectUri !== redirectUri ||
        pending.resource !== urls.resource ||
        !sameResource(urls, token.resource) ||
        !(yield* pkceVerifies(verifier, pending.codeChallenge)) ||
        (pending.peerLink && linksDisabled !== undefined)
      ) {
        return yield* fail("invalid_grant", "The authorization code is invalid or expired.");
      }
      const issued = yield* environmentAuth
        .issueMcpClientSession({
          label: pending.clientName,
          refreshable: client.refreshable,
          access: pending.access,
          peerLink: pending.peerLink,
          client: deriveAuthClientMetadata({ request }),
          approvedAtRevocationCount: pending.approvedAtRevocationCount,
        })
        .pipe(
          Effect.catch((cause) =>
            cause._tag === "ServerAuthInvalidCredentialError"
              ? Effect.fail(fail("invalid_grant", "The authorization code is invalid or expired."))
              : Effect.logError("Could not issue an MCP client session.", { cause }).pipe(
                  Effect.andThen(
                    Effect.fail(fail("invalid_grant", "The session could not be issued.")),
                  ),
                ),
          ),
        );
      return {
        access_token: issued.token,
        ...(client.refreshable
          ? {
              refresh_token: yield* refreshToken({
                sessionId: issued.sessionId,
                access: pending.access,
                generation: 0,
                binding: yield* bindingFor(clientId, urls.resource),
              }),
            }
          : {}),
        token_type: "Bearer",
        expires_in: Math.max(0, Math.floor((issued.expiresAt.epochMilliseconds - now) / 1000)),
        scope: encodeOAuthScope(mcpClientScopes(pending.access)),
      };
    },
  );

  const managedPolicy = serverSettings.managedPolicy;
  const maxRuntimeMode = managedPolicy?.limits?.maxRuntimeMode;
  return McpOAuth.of({
    runtimeModeCeiling:
      managedPolicy === undefined || maxRuntimeMode === undefined
        ? undefined
        : { organization: managedPolicy.organization, maxRuntimeMode },
    register,
    validateAuthorization,
    approvingSession,
    approve,
    deny,
    exchangeToken,
    revoke,
  });
});

export const layer = Layer.effect(McpOAuth, make);

export const layerMcpClientAuthenticator = Layer.effect(
  McpHttpServer.McpClientAuthenticator,
  Effect.gen(function* () {
    const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const environmentId = yield* environment.getEnvironmentId;
    const hostedAppUrl = yield* hostedAppUrlConfig.pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Outside MCP clients get app.t3.codes thread links", { cause }).pipe(
          Effect.as(DEFAULT_HOSTED_APP_URL),
        ),
      ),
    );
    const connectAllowed = ManagedLimits.allowsConnect(yield* ManagedPolicy.ManagedPolicy);
    // Without T3 Connect the hosted app cannot reach this server; link to the origin the client used.
    const threadLinkOrigin = (request: HttpServerRequest.HttpServerRequest) =>
      connectAllowed ? hostedAppUrl : requestUrls(request).issuer;
    return McpHttpServer.McpClientAuthenticator.of({
      authenticate: Effect.fn("McpHttpServer.McpClientAuthenticator.authenticate")(
        function (request) {
          return environmentAuth.authenticateMcpClient(request).pipe(
            Effect.zipWith(
              Clock.currentTimeMillis,
              (client, issuedAt): McpInvocationContext.McpInvocationScope => ({
                environmentId,
                requestNamespace: `client:${client.sessionId}`,
                thread: undefined,
                client: {
                  sessionId: client.sessionId,
                  accessTokenExpiresAt: client.accessTokenExpiresAt,
                  label: client.label,
                  access: client.access,
                  linked: client.peerLink,
                  linkExpiresAt: client.linkExpiresAt,
                  ...(client.peerLink ? {} : { hostedAppUrl: threadLinkOrigin(request) }),
                },
                capabilities: new Set<McpInvocationContext.McpCapability>([
                  "orchestration",
                  "worktree",
                  "pull-requests",
                ]),
                issuedAt,
              }),
            ),
            Effect.catch((error) =>
              (EnvironmentAuth.isServerAuthCredentialError(error)
                ? Effect.void
                : Effect.logWarning("MCP client authentication failed.", { cause: error })
              ).pipe(Effect.as(undefined)),
            ),
          );
        },
      ),
    });
  }),
);
