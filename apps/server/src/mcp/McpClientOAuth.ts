// T3 Code signs agents' MCP servers in itself and keeps the tokens in its secret store.
// Only the MCP gateway reads them, to add them to the upstream request; they never reach
// provider config, logs, transcripts or tool output.
import type { ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FiberMap from "effect/FiberMap";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as KeyedLock from "@t3tools/shared/KeyedLock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { transportErrorCode, UNTRUSTED_CERTIFICATE_CODES } from "../httpClientErrors.ts";
import {
  accountFromClaims,
  type McpLoginAccount,
  OAuthGrant,
} from "./loginSync/McpLoginGrantRecord.ts";
import { parseCredentialDestination } from "./mcpUpstreamDestination.ts";

/** Safe to show: never carries a URL with a code, a token or a secret. */
export class McpClientOAuthError extends Schema.TaggedError<McpClientOAuthError>()(
  "McpClientOAuthError",
  {
    server: Schema.String,
    detail: Schema.String,
    /** T3 refused where the server sends its sign-in; no other client may sign it in either. */
    untrusted: Schema.optional(Schema.Boolean),
    /** The authorization server refused the grant or client; retrying won't help. */
    rejected: Schema.optional(Schema.Boolean),
  },
) {}

/** Holds tokens: it only goes to the secret store, or sealed to another environment. */
export type StoredToken = typeof OAuthGrant.Type;
const StoredTokenJson = Schema.fromJsonString(OAuthGrant);
const decodeStored = Schema.decodeUnknownOption(StoredTokenJson);
const encodeStored = Schema.encodeEffect(StoredTokenJson);
const JsonObject = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeJsonObject = Schema.decodeUnknownOption(JsonObject);
const encodeRegistration = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

interface Discovery {
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly registrationEndpoint: string | undefined;
  readonly userinfoEndpoint: string | undefined;
  readonly scopes: ReadonlyArray<string>;
  readonly basicAuthOnly: boolean;
}

interface PendingSignIn {
  readonly startedAt: number;
  readonly configuredClient: boolean;
  readonly state: string;
  readonly verifier: string;
  readonly redirectUri: string;
  readonly clientId: string;
  readonly issuedClientSecret: string | undefined;
  readonly discovery: Discovery;
  readonly url: string;
}

const REFRESH_MARGIN_MS = 5 * 60_000;
/** The background refresh waits at least this long, so a short-lived or unrefreshable token never spins. */
const BACKGROUND_RETRY_MS = 60_000;
/**
 * How much later than its owner another environment's grant is refreshed in the background, so
 * both don't spend its one-time refresh token at the same moment. Still inside the margin.
 */
const IMPORTED_REFRESH_LAG_MS = 60_000;
const PENDING_TTL_MS = 10 * 60_000;
/** RFC 6749 token error codes; anything else an upstream sends is not shown. */
const OAUTH_ERROR_CODES: ReadonlySet<string> = new Set([
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
  "access_denied",
  "server_error",
  "temporarily_unavailable",
]);
const DISCOVERY_TTL_MS = 10 * 60_000;
/** Metadata and token responses are small JSON; a larger body is not one T3 will hold. */
const MAX_RESPONSE_BYTES = 256 * 1024;
/**
 * Token errors that mean the grant itself is gone. A refused client (`invalid_client`,
 * `unauthorized_client`) is a settings problem: fixing the client recovers the same grant.
 */
const TERMINAL_OAUTH_ERRORS: ReadonlySet<string> = new Set(["invalid_grant"]);
const REQUEST_TIMEOUT = "15 seconds";
/** Callers wait on recovery, which may ask other environments that never answer. */
const RECOVERY_TIMEOUT = "30 seconds";

const stringOf = (value: unknown) => (typeof value === "string" ? value : undefined);

/** The body as text, or undefined once it passes `MAX_RESPONSE_BYTES`; it is read no further. */
const readCapped = <E>(body: Stream.Stream<Uint8Array, E>) =>
  Effect.suspend(() => {
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    let over = false;
    return body.pipe(
      Stream.takeWhile((chunk) => {
        size += chunk.byteLength;
        over = size > MAX_RESPONSE_BYTES;
        if (!over) chunks.push(chunk);
        return !over;
      }),
      Stream.runDrain,
      Effect.map(() => {
        if (over) return undefined;
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return new TextDecoder().decode(bytes);
      }),
    );
  });

/** A pasted address may lack its scheme. */
function parsePasted(text: string): URL | undefined {
  for (const candidate of [text.trim(), `http://${text.trim()}`]) {
    if (URL.canParse(candidate)) return new URL(candidate);
  }
  return undefined;
}

/** Equal as identifiers: RFC 8414 and 9728 compare them exactly, a trailing slash aside. */
const sameIdentifier = (left: string, right: string) =>
  left.replace(/\/$/, "") === right.replace(/\/$/, "");

const configuredOAuth = (server: ResolvedMcpServer) =>
  server.transport.type === "http" ? server.transport.oauth : undefined;
const configuredSecret = (server: ResolvedMcpServer) =>
  configuredOAuth(server)?.clientSecret?.value || undefined;

/**
 * Where a client from settings may sign in: the issuer pinned in settings, else, when it has a
 * secret, only the server's own origin. Discovery alone never decides where a secret goes.
 */
const configuredIssuerAllowed = (server: ResolvedMcpServer, issuer: string) => {
  const pinned = configuredOAuth(server)?.issuer;
  if (pinned !== undefined) return sameIdentifier(pinned, issuer);
  if (configuredSecret(server) === undefined || server.transport.type !== "http") return true;
  return new URL(issuer).origin === new URL(server.transport.url).origin;
};

/**
 * A client secret from settings goes only to the issuer's own origin or the exact endpoint pinned
 * in settings. Without one, everything sent there (codes, verifiers, a secret the issuer itself
 * issued, refresh tokens) came from that issuer, so the token endpoint its verified metadata
 * names is trusted: providers such as PlanetScale serve it from another host.
 */
const tokenEndpointTrusted = (server: ResolvedMcpServer, issuer: string, endpoint: string) => {
  const pinned = configuredOAuth(server)?.tokenEndpoint;
  // Exactly the pinned address: secrets go where the request goes, slash and all.
  if (pinned !== undefined) return URL.canParse(pinned) && new URL(pinned).href === endpoint;
  if (configuredSecret(server) === undefined) return true;
  return new URL(endpoint).origin === new URL(issuer).origin;
};

/**
 * A grant serves the client and endpoints it was issued for: a settings change of client, issuer
 * or token endpoint retires it before anything is sent with it.
 */
const grantMatches = (
  server: ResolvedMcpServer,
  grant: {
    readonly configuredClient?: boolean | undefined;
    readonly clientId: string;
    readonly issuer: string;
    readonly tokenEndpoint: string;
  },
) => {
  const configured = configuredOAuth(server);
  if (!tokenEndpointTrusted(server, grant.issuer, grant.tokenEndpoint)) return false;
  if (grant.configuredClient !== true) return configured === undefined;
  return configured?.clientId === grant.clientId && configuredIssuerAllowed(server, grant.issuer);
};

function discoveryFrom(
  issuer: string,
  protectedResource: Readonly<Record<string, unknown>> | undefined,
  authServer: Readonly<Record<string, unknown>> | undefined,
): Discovery | null {
  // The metadata must name the issuer it was fetched for, or another server's endpoints could
  // stand in for it (RFC 8414 §3.3).
  const named = stringOf(authServer?.issuer);
  if (named === undefined || !sameIdentifier(named, issuer)) return null;
  // Codes, verifiers, client secrets and refresh tokens go to these, so each must pass the
  // same policy as the server itself; a discovery document can name any address.
  const endpoint = (value: unknown) => {
    const text = stringOf(value);
    return text === undefined ? undefined : parseCredentialDestination(text)?.toString();
  };
  const authorizationEndpoint = endpoint(authServer?.authorization_endpoint);
  const tokenEndpoint = endpoint(authServer?.token_endpoint);
  if (authorizationEndpoint === undefined || tokenEndpoint === undefined) return null;
  const scopes = protectedResource?.scopes_supported;
  const methods = authServer?.token_endpoint_auth_methods_supported;
  return {
    issuer,
    authorizationEndpoint,
    tokenEndpoint,
    // Like the token endpoint, wherever the issuer's verified metadata puts it: registration
    // sends no secret, and any secret it issues is the issuer's own.
    registrationEndpoint: endpoint(authServer?.registration_endpoint),
    userinfoEndpoint: endpoint(authServer?.userinfo_endpoint),
    scopes: Array.isArray(scopes)
      ? scopes.filter((scope): scope is string => typeof scope === "string")
      : [],
    // RFC 8414 §2: without the list, the server takes `client_secret_basic`.
    basicAuthOnly:
      methods === undefined ||
      (Array.isArray(methods) &&
        methods.includes("client_secret_basic") &&
        !methods.includes("client_secret_post")),
  };
}

/** `refused` is the refresh token the issuer no longer takes. */
type GrantHook = (server: ResolvedMcpServer, refused: string) => Effect.Effect<void>;
type GrantListener = (
  server: ResolvedMcpServer,
  change: "signed-in" | "refreshed",
) => Effect.Effect<void>;
type LapseHook = (server: ResolvedMcpServer) => Effect.Effect<void, McpClientOAuthError>;
type SignOutHook = (server: ResolvedMcpServer) => Effect.Effect<void, McpClientOAuthError>;

/**
 * What held when a recovery began, for the `importGrant` it makes. That is asked for later, so a
 * sign-out or new sign-in made while it was fetching would otherwise look like the starting point.
 */
const Recovering = Context.Reference<
  | {
      readonly key: string;
      readonly refused: string;
      readonly signOuts: ReadonlyMap<string, number>;
    }
  | undefined
>("t3/mcp/McpClientOAuth/Recovering", { defaultValue: () => undefined });

export class McpClientOAuth extends Context.Service<
  McpClientOAuth,
  {
    /** The page to approve on. Its redirect is a loopback address the user pastes back. */
    readonly start: (
      server: ResolvedMcpServer,
    ) => Effect.Effect<{ readonly authorizationUrl: string }, McpClientOAuthError>;
    readonly complete: (
      server: ResolvedMcpServer,
      callbackUrl: string,
    ) => Effect.Effect<void, McpClientOAuthError>;
    /**
     * `noSignIn`: it answers but offers no OAuth sign-in; `unreachable`: nothing answered.
     * Undefined for a server with no address, which runs as a command.
     */
    readonly status: (
      server: ResolvedMcpServer,
    ) => Effect.Effect<
      "signedIn" | "signedOut" | "noSignIn" | "unreachable" | "untrustedCertificate" | undefined
    >;
    /** A fresh access token; undefined when T3 holds no usable sign-in for the server's URL. */
    readonly accessToken: (
      server: ResolvedMcpServer,
      refused?: string,
    ) => Effect.Effect<string | undefined>;
    readonly holdsToken: (server: ResolvedMcpServer) => Effect.Effect<boolean>;
    /** Forgets T3's sign-in to the server, and any sign-in still waiting for its address. */
    readonly signOut: (server: ResolvedMcpServer) => Effect.Effect<void, McpClientOAuthError>;
    /** The sign-in `holdsToken` reads, to copy to another environment. */
    readonly exportGrant: (server: ResolvedMcpServer) => Effect.Effect<StoredToken | undefined>;
    /** Whether any sign-in is stored for this name and URL, even one its client no longer fits. */
    readonly storesGrant: (server: ResolvedMcpServer) => Effect.Effect<boolean>;
    /**
     * Saves another environment's sign-in; refused unless it fits this server's URL and client, or
     * if the user signed out since it was asked for. Inside `recover` that means since recovery
     * began, and it is also refused once the refused grant has been replaced. With `replacing`,
     * it is refused unless that is still what is held here.
     */
    readonly importGrant: (
      server: ResolvedMcpServer,
      token: StoredToken,
      replacing?: { readonly grant: StoredToken | undefined },
    ) => Effect.Effect<void, McpClientOAuthError>;
    /**
     * Takes back an `importGrant` of `token`, without signing out: other servers may use the same
     * grant. False, and nothing changes, when something else is held by now.
     */
    readonly discardGrant: (
      server: ResolvedMcpServer,
      token: StoredToken,
    ) => Effect.Effect<boolean, McpClientOAuthError>;
    /**
     * Runs `listener` in its own fiber after this environment saves a grant from a sign-in or a
     * refresh, never after `importGrant`.
     */
    readonly onGrantChanged: (listener: GrantListener) => Effect.Effect<void>;
    /** Runs at the start of every sign-out, which fails when `hook` does. */
    readonly onSignOut: (hook: SignOutHook) => Effect.Effect<void>;
    /**
     * Runs before a grant that can no longer be used is forgotten: it expired without a refresh
     * token, or was refused. That waits for `hook`, and the grant is kept, to be tried again, when
     * `hook` fails. It must not ask for this server's token.
     */
    readonly onGrantLapse: (hook: LapseHook) => Effect.Effect<void>;
    /**
     * Asks the issuer's identity endpoint, if it has one, whose grant this is. The answer only
     * tells the user's accounts apart.
     */
    readonly identify: (
      server: ResolvedMcpServer,
      token: StoredToken,
    ) => Effect.Effect<McpLoginAccount>;
    /**
     * Runs when the issuer refuses a refresh token, before the grant is forgotten. `recover` may
     * `importGrant` a newer one, which is then used instead. One runs per server at a time, and it
     * is interrupted after 30 seconds. It must not ask for this server's token.
     */
    readonly setRecoverGrant: (recover: GrantHook) => Effect.Effect<void>;
  }
>()("t3/mcp/McpClientOAuth") {}

const make = Effect.gen(function* () {
  const store = yield* ServerSecretStore.ServerSecretStore;
  const http = yield* HttpClient.HttpClient;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const pending = new Map<string, PendingSignIn>();
  const discovered = new Map<string, { readonly at: number; readonly value: Discovery | null }>();
  // Per server, so one slow sign-in server never holds another server's requests.
  const refreshLock = yield* KeyedLock.make<string>();
  /** Grants a refresh rotated that couldn't be saved yet; they stay authoritative until saved. */
  const unsaved = new Map<string, StoredToken>();
  /** Sign-outs per server, so a start or import that began before one never publishes. */
  const signOuts = new Map<string, number>();
  /**
   * The grant each background refresh waits on and the latest config to refresh it with. A read
   * that finds the grant unusable under newer settings removes it, so none goes out stale.
   */
  const backgroundGrants = new Map<
    string,
    { readonly server: ResolvedMcpServer; readonly expiresAt: number }
  >();
  const backgroundRefreshes = yield* FiberMap.make<string>();
  const scope = yield* Effect.scope;
  const changeListeners = new Set<GrantListener>();
  const signOutHooks = new Set<SignOutHook>();
  const lapseHooks = new Set<LapseHook>();
  let recoverGrant: GrantHook | undefined;
  /** The latest recovery per server; `settled` orders it against the calls that might share it. */
  const recoveries = new Map<
    string,
    {
      readonly refused: string;
      readonly done: Deferred.Deferred<void>;
      settled: number | undefined;
    }
  >();
  let settledRecoveries = 0;
  // Forked so a slow listener holds neither the request nor the lock, and outlives a background
  // refresh that the new grant's own timer replaces. A fork copies the context, so a recovery's
  // is cleared: what a listener imports later is not part of it.
  const grantChanged = (server: ResolvedMcpServer, change: Parameters<GrantListener>[1]) =>
    Effect.forEach(
      changeListeners,
      (listener) => Effect.forkIn(listener(server, change), scope, { startImmediately: true }),
      { discard: true },
    ).pipe(Effect.provideService(Recovering, undefined));

  // Name and URL: two projects can give one name different servers, each with its own grant.
  const keyOf = (server: ResolvedMcpServer) =>
    digest
      .digestHex(
        Digest.sha256,
        new TextEncoder().encode(`${server.name}\u0000${urlOf(server) ?? ""}`),
      )
      .pipe(Effect.map((hex) => `mcp-client-oauth-${hex.slice(0, 32)}`));
  const urlOf = (server: ResolvedMcpServer) =>
    server.transport.type === "http" ? server.transport.url : undefined;
  const fail = (server: ResolvedMcpServer, detail: string) =>
    new McpClientOAuthError({ server: server.name, detail });
  const refuseTrust = (server: ResolvedMcpServer) =>
    new McpClientOAuthError({
      server: server.name,
      detail: `${server.name} sends its sign-in to a server it doesn't trust. Set its OAuth issuer and token endpoint to trust them.`,
      untrusted: true,
    });
  const randomText = (bytes: number) =>
    random.randomBytes(bytes).pipe(Effect.map(Base64Url.encode));

  /** Status and a JSON object body; redirects are never followed, so a token can't leave. */
  const send = (request: HttpClientRequest.HttpClientRequest) =>
    http.execute(HttpClientRequest.acceptJson(request)).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      // Span attributes would record discovered and configured URLs.
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.flatMap((response) =>
        readCapped(response.stream).pipe(
          Effect.map((text) => ({
            status: response.status,
            body: text === undefined ? undefined : Option.getOrUndefined(decodeJsonObject(text)),
          })),
        ),
      ),
      Effect.timeout(REQUEST_TIMEOUT),
    );

  /**
   * A server may name its resource metadata only in the challenge to an unauthenticated request
   * (MCP authorization, RFC 9728 §5.1). Only an address on the server's own origin is followed.
   */
  const challengedMetadata = (resource: URL) =>
    http.execute(HttpClientRequest.get(resource.toString())).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.map((response) => {
        const challenge = response.headers["www-authenticate"] ?? "";
        const named = /resource_metadata="([^"]+)"/i.exec(challenge)?.[1];
        const url = named === undefined ? undefined : parseCredentialDestination(named);
        return response.status === 401 && url?.origin === resource.origin ? url : undefined;
      }),
      Effect.orElseSucceed(() => undefined),
      Effect.flatMap((url) => (url === undefined ? Effect.undefined : metadata(url.toString()))),
    );

  const metadata = (url: string) =>
    send(HttpClientRequest.get(url)).pipe(
      Effect.map((response) => (response.status === 200 ? response.body : undefined)),
      Effect.orElseSucceed(() => undefined),
    );

  /** RFC 9728 resource metadata, then RFC 8414 server metadata; null when it takes no OAuth. */
  const discover = Effect.fn("McpClientOAuth.discover")(function* (url: string) {
    const now = yield* Clock.currentTimeMillis;
    const cached = discovered.get(url);
    if (cached !== undefined && now - cached.at < DISCOVERY_TTL_MS) return cached.value;
    const resource = parseCredentialDestination(url);
    if (resource === undefined) return null;
    const resourcePath = resource.pathname === "/" ? "" : resource.pathname;
    const protectedResource =
      (yield* metadata(`${resource.origin}/.well-known/oauth-protected-resource${resourcePath}`)) ??
      (yield* metadata(`${resource.origin}/.well-known/oauth-protected-resource`)) ??
      (yield* challengedMetadata(resource));
    // A resource document naming another resource describes some other server (RFC 9728 §3.3).
    const named = stringOf(protectedResource?.resource);
    if (named !== undefined && !sameIdentifier(named, url)) {
      discovered.set(url, { at: now, value: null });
      return null;
    }
    const servers = protectedResource?.authorization_servers;
    const issuerText =
      Array.isArray(servers) && typeof servers[0] === "string" ? servers[0] : resource.origin;
    const issuer = parseCredentialDestination(issuerText);
    if (issuer === undefined) return null;
    const issuerPath = issuer.pathname === "/" ? "" : issuer.pathname;
    const authServer =
      (yield* metadata(`${issuer.origin}/.well-known/oauth-authorization-server${issuerPath}`)) ??
      (yield* metadata(`${issuer.origin}/.well-known/openid-configuration${issuerPath}`)) ??
      // OpenID Connect Discovery appends to an issuer's path instead.
      (issuerPath === ""
        ? undefined
        : yield* metadata(`${issuer.origin}${issuerPath}/.well-known/openid-configuration`));
    const value = discoveryFrom(issuer.toString(), protectedResource, authServer);
    discovered.set(url, { at: now, value });
    return value;
  });

  /** The grant held for `key`, whether or not the current settings can use it. */
  const readHeld = Effect.fnUntraced(function* (key: string) {
    const held = unsaved.get(key);
    return held !== undefined
      ? Option.some(held)
      : Option.flatMap(
          yield* store.get(key).pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>())),
          (value) => decodeStored(new TextDecoder().decode(value)),
        );
  });
  const readStored = Effect.fn("McpClientOAuth.readStored")(function* (server: ResolvedMcpServer) {
    const stored = yield* readHeld(yield* keyOf(server));
    return stored.pipe(
      Option.filter((token) => token.url === urlOf(server) && grantMatches(server, token)),
    );
  });
  const writeStored = Effect.fn("McpClientOAuth.writeStored")(function* (
    server: ResolvedMcpServer,
    token: StoredToken,
  ) {
    const text = yield* encodeStored(token);
    yield* store.set(yield* keyOf(server), new TextEncoder().encode(text));
  });
  const forget = (server: ResolvedMcpServer) =>
    keyOf(server).pipe(
      Effect.tap((key) => Effect.sync(() => unsaved.delete(key))),
      Effect.flatMap(store.remove),
      Effect.ignore,
    );

  /** Only for a grant `readStored` matched to the current client. */
  const clientSecretOf = (server: ResolvedMcpServer, token: StoredToken) =>
    token.issuedClientSecret ??
    (token.configuredClient === true ? configuredSecret(server) : undefined);

  const tokenRequest = Effect.fn("McpClientOAuth.tokenRequest")(function* (
    server: ResolvedMcpServer,
    endpoint: string,
    form: Record<string, string>,
    client: { readonly id: string; readonly secret: string | undefined },
    basicAuthOnly: boolean,
  ) {
    const fields: Record<string, string> = { ...form, client_id: client.id };
    let request = HttpClientRequest.post(endpoint);
    if (client.secret !== undefined) {
      if (basicAuthOnly) {
        request = HttpClientRequest.basicAuth(
          request,
          encodeURIComponent(client.id),
          encodeURIComponent(client.secret),
        );
      } else {
        fields.client_secret = client.secret;
      }
    }
    const response = yield* send(HttpClientRequest.bodyUrlParams(request, fields)).pipe(
      Effect.mapError(() => fail(server, `Couldn't reach ${server.name}'s sign-in server.`)),
    );
    const accessToken = stringOf(response.body?.access_token);
    if (response.status === 200 && accessToken !== undefined) {
      const expiresIn = response.body?.expires_in;
      const refreshToken = stringOf(response.body?.refresh_token);
      const now = yield* Clock.currentTimeMillis;
      return {
        accessToken,
        ...(refreshToken === undefined ? {} : { refreshToken }),
        ...(typeof expiresIn === "number" ? { expiresAt: now + expiresIn * 1000 } : {}),
      };
    }
    // The server's error code only: some descriptions echo the request.
    const sent = stringOf(response.body?.error);
    const code = sent !== undefined && OAUTH_ERROR_CODES.has(sent) ? sent : "";
    return yield* new McpClientOAuthError({
      server: server.name,
      ...((response.status === 400 || response.status === 401) && TERMINAL_OAUTH_ERRORS.has(code)
        ? { rejected: true }
        : {}),
      detail:
        code === "invalid_client"
          ? `${server.name} didn't accept the client. Check its client ID and secret.`
          : `${server.name} didn't accept the sign-in${code ? ` (${code})` : ""}. Start again.`,
    });
  });

  const register = Effect.fn("McpClientOAuth.register")(function* (
    server: ResolvedMcpServer,
    endpoint: string,
    redirectUri: string,
  ) {
    const body = yield* encodeRegistration({
      client_name: "T3 Code",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }).pipe(Effect.orDie);
    const response = yield* send(
      HttpClientRequest.post(endpoint).pipe(HttpClientRequest.bodyText(body, "application/json")),
    ).pipe(Effect.mapError(() => fail(server, `Couldn't reach ${server.name}'s sign-in server.`)));
    const clientId = stringOf(response.body?.client_id);
    if (clientId === undefined) {
      return yield* fail(server, `${server.name} didn't register T3 Code as a client.`);
    }
    return { clientId, issuedClientSecret: stringOf(response.body?.client_secret) };
  });

  const start = Effect.fn("McpClientOAuth.start")(function* (server: ResolvedMcpServer) {
    const key = yield* keyOf(server);
    const signOutsAtStart = signOuts.get(key) ?? 0;
    const url = urlOf(server);
    if (url === undefined) {
      return yield* fail(server, `${server.name} runs locally; it has no sign-in.`);
    }
    const discovery = yield* discover(url);
    if (discovery === null) {
      return yield* fail(server, `${server.name} doesn't offer an OAuth sign-in.`);
    }
    if (!tokenEndpointTrusted(server, discovery.issuer, discovery.tokenEndpoint)) {
      return yield* refuseTrust(server);
    }
    // Nothing listens here: the user pastes back the address the browser was sent to.
    const port = yield* random.intBetween(20_000, 60_000);
    const redirectUri = `http://127.0.0.1:${port}/callback`;
    const registered =
      server.transport.type === "http" ? server.transport.oauth?.clientId : undefined;
    let client: { readonly clientId: string; readonly issuedClientSecret: string | undefined };
    if (registered !== undefined) {
      if (!configuredIssuerAllowed(server, discovery.issuer)) return yield* refuseTrust(server);
      client = { clientId: registered, issuedClientSecret: undefined };
    } else if (discovery.registrationEndpoint !== undefined) {
      client = yield* register(server, discovery.registrationEndpoint, redirectUri);
    } else {
      return yield* fail(
        server,
        `${server.name} needs a client you register with it. Add its client ID (and secret) to the server.`,
      );
    }
    const verifier = yield* randomText(32);
    const state = yield* randomText(16);
    const challenge = Base64Url.encode(
      yield* digest.digest(Digest.sha256, new TextEncoder().encode(verifier)),
    );
    const authorization = new URL(discovery.authorizationEndpoint);
    const params = authorization.searchParams;
    params.set("response_type", "code");
    params.set("client_id", client.clientId);
    params.set("redirect_uri", redirectUri);
    params.set("state", state);
    params.set("code_challenge", challenge);
    params.set("code_challenge_method", "S256");
    params.set("resource", url);
    if (discovery.scopes.length > 0) params.set("scope", discovery.scopes.join(" "));
    // Google issues a refresh token only when asked for offline access.
    if (authorization.hostname.endsWith("google.com")) {
      params.set("access_type", "offline");
      params.set("prompt", "consent");
    }
    const startedAt = yield* Clock.currentTimeMillis;
    // Checked and published with nothing in between, so a sign-out can't land between the two.
    if ((signOuts.get(key) ?? 0) !== signOutsAtStart) {
      return yield* fail(server, `Start the sign-in to ${server.name} again.`);
    }
    pending.set(key, {
      startedAt,
      configuredClient: registered !== undefined,
      state,
      verifier,
      redirectUri,
      clientId: client.clientId,
      issuedClientSecret: client.issuedClientSecret,
      discovery,
      url,
    });
    return { authorizationUrl: authorization.toString() };
  });

  const complete = Effect.fn("McpClientOAuth.complete")(function* (
    server: ResolvedMcpServer,
    callbackUrl: string,
  ) {
    const key = yield* keyOf(server);
    const attempt = pending.get(key);
    const now = yield* Clock.currentTimeMillis;
    // The attempt must still be fresh, for the same URL, client and trusted issuer.
    if (
      attempt === undefined ||
      now - attempt.startedAt > PENDING_TTL_MS ||
      attempt.url !== urlOf(server) ||
      !grantMatches(server, {
        configuredClient: attempt.configuredClient,
        clientId: attempt.clientId,
        issuer: attempt.discovery.issuer,
        tokenEndpoint: attempt.discovery.tokenEndpoint,
      })
    ) {
      // A newer attempt stored meanwhile stays: only this one is stale.
      if (pending.get(key) === attempt) pending.delete(key);
      return yield* fail(server, `Start the sign-in to ${server.name} again.`);
    }
    const callback = parsePasted(callbackUrl);
    if (callback === undefined) {
      return yield* fail(
        server,
        "That isn't an address. Paste the whole address from your browser.",
      );
    }
    if (
      `${callback.origin}${callback.pathname}` !== attempt.redirectUri ||
      callback.searchParams.get("state") !== attempt.state
    ) {
      return yield* fail(
        server,
        "That address isn't from this sign-in. Paste the address your browser went to after you approved.",
      );
    }
    const code = callback.searchParams.get("code");
    if (code === null) {
      return yield* fail(
        server,
        callback.searchParams.get("error") === "access_denied"
          ? `The sign-in to ${server.name} was declined.`
          : `${server.name} didn't finish the sign-in. Start again.`,
      );
    }
    const granted = yield* tokenRequest(
      server,
      attempt.discovery.tokenEndpoint,
      {
        grant_type: "authorization_code",
        code,
        redirect_uri: attempt.redirectUri,
        code_verifier: attempt.verifier,
        resource: attempt.url,
      },
      {
        id: attempt.clientId,
        secret:
          attempt.issuedClientSecret ??
          (attempt.configuredClient ? configuredSecret(server) : undefined),
      },
      attempt.discovery.basicAuthOnly,
    );
    const grant: StoredToken = {
      ...granted,
      tokenEndpoint: attempt.discovery.tokenEndpoint,
      clientId: attempt.clientId,
      issuer: attempt.discovery.issuer,
      ...(attempt.configuredClient ? { configuredClient: true } : {}),
      ...(attempt.discovery.basicAuthOnly ? { basicAuth: true } : {}),
      ...(attempt.issuedClientSecret === undefined
        ? {}
        : { issuedClientSecret: attempt.issuedClientSecret }),
      resource: attempt.url,
      url: attempt.url,
    };
    // Under the refresh lock: a refresh already running must not overwrite the new grant. The
    // attempt must still be the current one, or a sign-out or a newer sign-in came meanwhile.
    yield* refreshLock.withLock(
      key,
      Effect.gen(function* () {
        if (pending.get(key) !== attempt) {
          return yield* fail(server, `Start the sign-in to ${server.name} again.`);
        }
        yield* writeStored(server, grant).pipe(
          Effect.mapError(() => fail(server, `Couldn't save the sign-in to ${server.name}.`)),
        );
        unsaved.delete(key);
        // A newer sign-in may have started while this one saved; leave its attempt alone.
        if (pending.get(key) === attempt) pending.delete(key);
        yield* grantChanged(server, "signed-in");
        yield* keepFresh(key, server, grant);
      }).pipe(Effect.uninterruptible),
    );
  });

  /** Called under the server's lock, so every later reader of the refused grant finds it. */
  const startRecovery = Effect.fnUntraced(function* (
    key: string,
    server: ResolvedMcpServer,
    refused: string,
    recover: GrantHook,
  ) {
    const done = yield* Deferred.make<void>();
    const recovery = { refused, done, settled: undefined as number | undefined };
    recoveries.set(key, recovery);
    // Its own fiber: it outlives a cancelled caller, and an import replaces the background
    // refresh that may be waiting on it.
    yield* recover(server, refused).pipe(
      Effect.provideService(Recovering, { key, refused, signOuts: new Map(signOuts) }),
      Effect.timeout(RECOVERY_TIMEOUT),
      // A crash or timeout found nothing. Its cause may hold a token, so it isn't logged.
      // Interrupted by shutdown, the waiters are too, rather than forgetting the grant.
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("mcp-client-oauth.recovery-failed", { server: server.name }),
      ),
      Effect.onExit((exit) =>
        Effect.suspend(() => {
          recovery.settled = ++settledRecoveries;
          return Deferred.done(done, exit);
        }),
      ),
      Effect.forkIn(scope),
    );
    return done;
  });

  /** False when a hook failed: the grant must then be kept. */
  const grantLapses = (server: ResolvedMcpServer) =>
    Effect.forEach(lapseHooks, (hook) =>
      hook(server).pipe(
        Effect.as(true),
        // Its cause may hold a token, so it isn't logged.
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("mcp-client-oauth.lapse-hook-failed", {
                server: server.name,
              }).pipe(Effect.as(false)),
        ),
      ),
    ).pipe(Effect.map((ran) => ran.every(Boolean)));

  /**
   * A token good for a few more minutes, refreshed when it isn't or when the upstream just
   * refused it; none once it can't be.
   */
  const freshToken = (
    server: ResolvedMcpServer,
    refused?: string,
    /**
     * Refresh tokens the issuer has refused during this call, and access tokens whose lapse the
     * hooks know of.
     */
    dead: ReadonlySet<string> = new Set(),
    /** Recoveries settled before this call began. */
    since = settledRecoveries,
  ): Effect.Effect<StoredToken | undefined> =>
    keyOf(server).pipe(
      Effect.flatMap((key) =>
        refreshLock.withLock(
          key,
          Effect.gen(function* () {
            const stored = yield* readStored(server);
            if (Option.isNone(stored)) return undefined;
            const token = stored.value;
            if (unsaved.has(key)) {
              yield* writeStored(server, token).pipe(
                Effect.tap(() => Effect.sync(() => unsaved.delete(key))),
                Effect.tap(() => grantChanged(server, "refreshed")),
                Effect.ignore,
              );
            }
            // Forgets it once the hooks, which run outside the lock, know of its end.
            const end = Effect.suspend(() =>
              dead.has(token.accessToken)
                ? Effect.as(forget(server), undefined)
                : Effect.succeed({
                    wait: grantLapses(server),
                    dead: [token.accessToken, token.refreshToken],
                  }),
            );
            const now = yield* Clock.currentTimeMillis;
            const rejected = refused !== undefined && refused === token.accessToken;
            if (
              !rejected &&
              (token.expiresAt === undefined || token.expiresAt - now > REFRESH_MARGIN_MS)
            ) {
              return token;
            }
            if (token.refreshToken === undefined) {
              // A token that still works lasts until it expires; then the user signs in again.
              if (!rejected && token.expiresAt !== undefined && token.expiresAt > now) return token;
              return yield* end;
            }
            // The token to carry on with when a refresh fails. Read after the request, which
            // takes time: the old token must still be good then, not when it began.
            const stillUsable = Clock.currentTimeMillis.pipe(
              Effect.map((after) =>
                !rejected && token.expiresAt !== undefined && token.expiresAt > after
                  ? token
                  : undefined,
              ),
            );
            const latest = recoveries.get(key);
            const shared = latest?.refused === token.refreshToken ? latest : undefined;
            // Another caller is recovering this grant: wait, sending and forgetting nothing.
            if (shared !== undefined && shared.settled === undefined) {
              return {
                wait: Effect.as(Deferred.await(shared.done), true),
                dead: [token.refreshToken],
              };
            }
            // Refused already, and recovery during this call found nothing newer: gone for good.
            if (dead.has(token.refreshToken) || (shared?.settled ?? 0) > since) {
              return (yield* stillUsable) ?? (yield* end);
            }
            const refreshed = yield* tokenRequest(
              server,
              token.tokenEndpoint,
              {
                grant_type: "refresh_token",
                refresh_token: token.refreshToken,
                resource: token.resource,
              },
              { id: token.clientId, secret: clientSecretOf(server, token) },
              token.basicAuth === true,
            ).pipe(Effect.result);
            if (refreshed._tag === "Failure") {
              // Only a refused grant is forgotten; an outage keeps it for the next try.
              const rejectedGrant = refreshed.failure.rejected === true;
              if (rejectedGrant && recoverGrant !== undefined) {
                const done = yield* startRecovery(key, server, token.refreshToken, recoverGrant);
                return { wait: Effect.as(Deferred.await(done), true), dead: [token.refreshToken] };
              }
              const usable = yield* stillUsable;
              return rejectedGrant && usable === undefined ? yield* end : usable;
            }
            // A refresh without `expires_in` leaves no expiry, not the old token's.
            const { expiresAt: _previous, ...kept } = token;
            const next: StoredToken = {
              ...kept,
              ...refreshed.success,
              refreshToken: refreshed.success.refreshToken ?? token.refreshToken,
            };
            // The issuer may already have retired the old refresh token: until the new grant is
            // saved, it stays the one this process uses.
            yield* writeStored(server, next).pipe(
              Effect.tap(() => Effect.sync(() => unsaved.delete(key))),
              Effect.tap(() => grantChanged(server, "refreshed")),
              Effect.catch(() =>
                Effect.sync(() => unsaved.set(key, next)).pipe(
                  Effect.andThen(
                    Effect.logWarning("mcp-client-oauth.save-failed", { server: server.name }),
                  ),
                ),
              ),
            );
            return next;
            // A caller that stops must not abandon a refresh between the issuer rotating the
            // grant and its save. Waiting for the lock stays interruptible, and each request
            // still ends at its own timeout.
          }).pipe(
            Effect.tap((result) =>
              result !== undefined && "wait" in result
                ? Effect.void
                : keepFresh(key, server, result),
            ),
            Effect.uninterruptible,
          ),
        ),
      ),
      Effect.filterOrElse(
        (result): result is StoredToken | undefined => result === undefined || !("wait" in result),
        // Outside the lock, which `importGrant` takes.
        ({ wait, dead: ended }) =>
          Effect.flatMap(wait, (settled) =>
            settled
              ? freshToken(
                  server,
                  refused,
                  new Set([...dead, ...ended.filter((token) => token !== undefined)]),
                  since,
                )
              : Effect.undefined,
          ),
      ),
    );

  /**
   * Refreshes a grant ahead of its expiry even while nothing calls the server, so a request
   * rarely waits on the issuer and an idle refresh token doesn't lapse. One per server, timed
   * to the newest grant; it ends when the grant can no longer be refreshed, and a sign-out stops it.
   */
  const keepFresh = (
    key: string,
    server: ResolvedMcpServer,
    token: StoredToken | undefined,
    lag = 0,
  ) =>
    Effect.suspend(() => {
      if (token?.refreshToken === undefined || token.expiresAt === undefined) {
        backgroundGrants.delete(key);
        return Effect.void;
      }
      const waitingOn = backgroundGrants.get(key)?.expiresAt;
      backgroundGrants.set(key, { server, expiresAt: token.expiresAt });
      if (waitingOn === token.expiresAt) return Effect.void;
      // Replaces the refresh timed to an older grant, even when this runs inside it.
      return FiberMap.run(backgroundRefreshes, key, refreshAhead(key, token.expiresAt, lag)).pipe(
        Effect.asVoid,
      );
    });

  // Untraced: one span would last as long as the sign-in.
  const refreshAhead = Effect.fnUntraced(function* (key: string, expiresAt: number, lag: number) {
    for (;;) {
      const due = expiresAt - REFRESH_MARGIN_MS + lag - (yield* Clock.currentTimeMillis);
      yield* Effect.sleep(Duration.millis(Math.max(due, BACKGROUND_RETRY_MS)));
      const grant = backgroundGrants.get(key);
      if (grant?.expiresAt !== expiresAt) return;
      // Only an unchanged grant (the issuer was unreachable) is retried here; a new one has
      // its own refresh, and a lapsed one has none.
      if ((yield* freshToken(grant.server))?.expiresAt !== expiresAt) return;
    }
  });

  const status = Effect.fn("McpClientOAuth.status")(function* (server: ResolvedMcpServer) {
    const url = urlOf(server);
    if (url === undefined) return undefined;
    if ((yield* freshToken(server)) !== undefined) return "signedIn" as const;
    if ((yield* discover(url)) !== null) return "signedOut" as const;
    // GET may open an event stream. Any HEAD response, even a 405, confirms the server answered.
    return yield* http.execute(HttpClientRequest.head(url)).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.match({
        onSuccess: () => "noSignIn" as const,
        onFailure: (error) => {
          // Retry discovery on the next check in case the server comes back with OAuth.
          discovered.delete(url);
          const code = transportErrorCode(error);
          return code !== undefined && UNTRUSTED_CERTIFICATE_CODES.has(code)
            ? ("untrustedCertificate" as const)
            : ("unreachable" as const);
        },
      }),
    );
  });

  /** A token a request can carry now; one the upstream just refused is refreshed first. */
  const accessToken = Effect.fn("McpClientOAuth.accessToken")(function* (
    server: ResolvedMcpServer,
    refused?: string,
  ) {
    return (yield* freshToken(server, refused))?.accessToken;
  });

  /** Whether T3 holds a sign-in for this server at its current URL; reads only the store. */
  const holdsToken = Effect.fn("McpClientOAuth.holdsToken")(function* (server: ResolvedMcpServer) {
    const stored = yield* readStored(server);
    if (Option.isNone(stored)) return false;
    const { expiresAt, refreshToken } = stored.value;
    return (
      refreshToken !== undefined ||
      expiresAt === undefined ||
      expiresAt > (yield* Clock.currentTimeMillis)
    );
  });

  const signOut = Effect.fn("McpClientOAuth.signOut")(function* (server: ResolvedMcpServer) {
    // Before the lock: a hook waits on imports, which take it.
    yield* Effect.forEach(signOutHooks, (hook) => hook(server), { discard: true });
    const key = yield* keyOf(server);
    yield* refreshLock.withLock(
      key,
      Effect.gen(function* () {
        signOuts.set(key, (signOuts.get(key) ?? 0) + 1);
        pending.delete(key);
        // Unlike a lapsed grant's cleanup, a sign-out the user asked for must not pretend.
        yield* store
          .remove(key)
          .pipe(Effect.mapError(() => fail(server, `Couldn't sign out of ${server.name}.`)));
        // Only now: if the removal failed, a rotated grant held here is still the current one.
        unsaved.delete(key);
        backgroundGrants.delete(key);
        yield* FiberMap.remove(backgroundRefreshes, key);
      }).pipe(Effect.uninterruptible),
    );
  });

  const exportGrant = Effect.fn("McpClientOAuth.exportGrant")(function* (
    server: ResolvedMcpServer,
  ) {
    return Option.getOrUndefined(yield* readStored(server));
  });

  const storesGrant = Effect.fn("McpClientOAuth.storesGrant")(function* (
    server: ResolvedMcpServer,
  ) {
    return Option.isSome(yield* readHeld(yield* keyOf(server)));
  });

  const discardGrant = Effect.fn("McpClientOAuth.discardGrant")(function* (
    server: ResolvedMcpServer,
    token: StoredToken,
  ) {
    const key = yield* keyOf(server);
    return yield* refreshLock.withLock(
      key,
      Effect.gen(function* () {
        const held = Option.getOrUndefined(yield* readHeld(key));
        if (!Equal.equals(held, token)) return false;
        yield* store
          .remove(key)
          .pipe(
            Effect.mapError(() => fail(server, `Couldn't undo the sign-in to ${server.name}.`)),
          );
        unsaved.delete(key);
        backgroundGrants.delete(key);
        yield* FiberMap.remove(backgroundRefreshes, key);
        return true;
      }).pipe(Effect.uninterruptible),
    );
  });

  const importGrant = Effect.fn("McpClientOAuth.importGrant")(function* (
    server: ResolvedMcpServer,
    token: StoredToken,
    replacing?: { readonly grant: StoredToken | undefined },
  ) {
    // Checked before writing: a grant `readStored` would reject must not replace a working one.
    if (token.url !== urlOf(server) || !grantMatches(server, token)) {
      return yield* fail(server, `That sign-in doesn't fit ${server.name}'s settings.`);
    }
    const key = yield* keyOf(server);
    const recovery = yield* Recovering;
    const signOutsAtRequest = (recovery?.signOuts ?? signOuts).get(key) ?? 0;
    yield* refreshLock.withLock(
      key,
      Effect.gen(function* () {
        if ((signOuts.get(key) ?? 0) !== signOutsAtRequest) {
          return yield* fail(server, `You signed out of ${server.name}; it stays signed out.`);
        }
        if (recovery?.key === key) {
          const held = yield* readHeld(key);
          if (Option.isSome(held) && held.value.refreshToken !== recovery.refused) {
            return yield* fail(server, `${server.name} has a newer sign-in; it is kept.`);
          }
        }
        if (replacing !== undefined) {
          const held = Option.getOrUndefined(yield* readStored(server));
          if (!Equal.equals(held, replacing.grant)) {
            return yield* fail(server, `The sign-in to ${server.name} just changed; it is kept.`);
          }
        }
        yield* writeStored(server, token).pipe(
          Effect.mapError(() => fail(server, `Couldn't save the sign-in to ${server.name}.`)),
        );
        unsaved.delete(key);
        yield* keepFresh(key, server, token, IMPORTED_REFRESH_LAG_MS);
      }).pipe(Effect.uninterruptible),
    );
  });

  const identify = Effect.fn("McpClientOAuth.identify")(function* (
    server: ResolvedMcpServer,
    token: StoredToken,
  ) {
    const url = urlOf(server);
    const discovery = url === undefined ? null : yield* discover(url);
    // The token goes only to the issuer that made it.
    if (discovery?.userinfoEndpoint === undefined || discovery.issuer !== token.issuer) {
      return accountFromClaims(undefined);
    }
    const answer = yield* send(
      HttpClientRequest.get(discovery.userinfoEndpoint).pipe(
        HttpClientRequest.bearerToken(token.accessToken),
      ),
    ).pipe(Effect.orElseSucceed(() => undefined));
    return accountFromClaims(answer?.status === 200 ? answer.body : undefined);
  });

  const onGrantChanged = Effect.fn("McpClientOAuth.onGrantChanged")((listener: GrantListener) =>
    Effect.sync(() => void changeListeners.add(listener)),
  );

  const onSignOut = Effect.fn("McpClientOAuth.onSignOut")((hook: SignOutHook) =>
    Effect.sync(() => void signOutHooks.add(hook)),
  );

  const onGrantLapse = Effect.fn("McpClientOAuth.onGrantLapse")((hook: LapseHook) =>
    Effect.sync(() => void lapseHooks.add(hook)),
  );

  const setRecoverGrant = Effect.fn("McpClientOAuth.setRecoverGrant")((recover: GrantHook) =>
    Effect.sync(() => {
      recoverGrant = recover;
    }),
  );

  return McpClientOAuth.of({
    start,
    complete,
    status,
    accessToken,
    holdsToken,
    signOut,
    exportGrant,
    storesGrant,
    importGrant,
    discardGrant,
    onGrantChanged,
    onSignOut,
    onGrantLapse,
    identify,
    setRecoverGrant,
  });
});

export const layer = Layer.effect(McpClientOAuth, make);
