/**
 * Linear OAuth for the agent: `actor=app` install, secret-store tokens, single-flight refresh,
 * revoke. A refresh rotates both tokens, so the new pair is persisted before use; a lost response
 * is retried with the same refresh token (valid for 30 minutes after the rotation).
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- PKCE needs a SHA-256 digest and random bytes.
import * as NodeCrypto from "node:crypto";
import {
  LINEAR_AGENT_OAUTH_CALLBACK_PATH,
  LINEAR_AGENT_SCOPES,
  LinearAgentError,
  type LinearAgentInstall,
} from "@t3tools/contracts";
import {
  LinearAgentApi,
  type LinearAgentApiError,
} from "@t3tools/issue-tracker-linear/server/LinearAgentApi";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { HttpClient, HttpClientRequest } from "effect/http";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as PublicAccess from "../publicAccess/PublicAccess.ts";
import * as LinearAgentStore from "./LinearAgentStore.ts";

export const CLIENT_SECRET = "linear-agent-client-secret";
export const WEBHOOK_SECRET = "linear-agent-webhook-secret";
export const PATH_TOKEN = "linear-agent-path-token";
const tokensName = (organizationId: string) => `linear-agent-tokens-${organizationId}`;

const REFRESH_MARGIN_MS = 5 * 60_000;
const STATE_TTL_MS = 10 * 60_000;
const TRANSPORT_RETRIES = 3;

const OAuthConfig = Config.all({
  apiUrl: Config.String("T3CODE_LINEAR_OAUTH_URL").pipe(
    Config.withDefault("https://api.linear.app"),
  ),
  authorizeUrl: Config.String("T3CODE_LINEAR_AUTHORIZE_URL").pipe(
    Config.withDefault("https://linear.app/oauth/authorize"),
  ),
});

const StoredTokens = Schema.Struct({
  accessToken: Schema.String,
  refreshToken: Schema.String,
  expiresAt: Schema.Number,
  /** The refresh token this pair replaced, kept for the 30-minute retry window. */
  previous: Schema.optional(
    Schema.Struct({ refreshToken: Schema.String, rotatedAt: Schema.Number }),
  ),
});
type StoredTokens = typeof StoredTokens.Type;
const decodeTokens = Schema.decodeUnknownOption(Schema.fromJsonString(StoredTokens));
const encodeTokens = Schema.encodeSync(Schema.fromJsonString(StoredTokens));

const TokenResponse = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.optional(Schema.String),
  expires_in: Schema.optional(Schema.Number),
  scope: Schema.optional(Schema.String),
});
const decodeTokenResponse = Schema.decodeUnknownOption(TokenResponse);
const OAuthErrorBody = Schema.Struct({ error: Schema.optional(Schema.String) });
const decodeOAuthError = Schema.decodeUnknownOption(OAuthErrorBody);

const base64Url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const randomToken = (bytes: number) => base64Url(NodeCrypto.randomBytes(bytes));
const challengeOf = (verifier: string) =>
  base64Url(NodeCrypto.createHash("sha256").update(verifier).digest());

const linearError = (code: LinearAgentError["code"], message: string) =>
  new LinearAgentError({ code, message });

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const bytes = (value: string) => new TextEncoder().encode(value);

export class LinearAgentOAuth extends Context.Service<
  LinearAgentOAuth,
  {
    /** `http://localhost:<port>` or the public origin, plus the callback path. */
    readonly callbackUrl: (
      callback: "public" | "loopback",
    ) => Effect.Effect<string, LinearAgentError>;
    readonly callbackUrls: Effect.Effect<ReadonlyArray<string>>;
    readonly authorizeUrl: (input: {
      readonly callback: "public" | "loopback";
      readonly returnTo?: string | undefined;
    }) => Effect.Effect<{ readonly url: string; readonly expiresAt: number }, LinearAgentError>;
    /** Exchanges the code, stores the install and tokens, and seeds disabled team routes. */
    readonly completeInstall: (input: {
      readonly code: string;
      readonly state: string;
    }) => Effect.Effect<
      { readonly organizationId: string; readonly returnTo: string | null },
      LinearAgentError
    >;
    /** Runs `use` with a fresh access token; on a 401 it refreshes once and retries. */
    readonly withAccessToken: <A, E>(
      organizationId: string,
      use: (token: string) => Effect.Effect<A, E | LinearAgentApiError>,
    ) => Effect.Effect<A, E | LinearAgentApiError | LinearAgentError>;
    /**
     * Revokes the tokens at Linear and deletes them; false when Linear did not confirm it. The
     * install row stays for the caller.
     */
    readonly revoke: (organizationId: string) => Effect.Effect<boolean>;
    readonly hasTokens: (organizationId: string) => Effect.Effect<boolean>;
    readonly secretHint: (name: string) => Effect.Effect<string | null>;
    readonly writeSecret: (name: string, value: string) => Effect.Effect<void, LinearAgentError>;
    readonly readSecret: (name: string) => Effect.Effect<string | null>;
    readonly removeSecret: (name: string) => Effect.Effect<void>;
    /**
     * The webhook path token. Without `create` it fails while none was made; with it, it makes one
     * only when none exists. A failed read fails either way, so it never replaces a token.
     */
    readonly pathToken: (create: boolean) => Effect.Effect<string, LinearAgentError>;
  }
>()("t3/linearAgent/LinearAgentOAuth") {}

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const store = yield* LinearAgentStore.LinearAgentStore;
  const api = yield* LinearAgentApi;
  const httpClient = yield* HttpClient.HttpClient;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const resolveBase = (yield* PublicAccess.PublicAccess).resolveUrl;
  const oauth = yield* OAuthConfig.pipe(Effect.orDie);
  const locks = new Map<string, Semaphore.Semaphore>();

  const lockFor = Effect.fn("LinearAgentOAuth.lockFor")(function* (organizationId: string) {
    const existing = locks.get(organizationId);
    if (existing !== undefined) return existing;
    const created = yield* Semaphore.make(1);
    locks.set(organizationId, created);
    return created;
  });

  const readSecret: LinearAgentOAuth["Service"]["readSecret"] = Effect.fn(
    "LinearAgentOAuth.readSecret",
  )(function* (name) {
    const value = yield* secrets.get(name).pipe(Effect.orElseSucceed(() => Option.none()));
    return Option.isSome(value) ? text(value.value) : null;
  });
  const writeSecret: LinearAgentOAuth["Service"]["writeSecret"] = Effect.fn(
    "LinearAgentOAuth.writeSecret",
  )(function* (name, value) {
    yield* secrets
      .set(name, bytes(value))
      .pipe(Effect.mapError(() => linearError("unavailable", "The secret could not be saved.")));
  });
  const removeSecret: LinearAgentOAuth["Service"]["removeSecret"] = Effect.fn(
    "LinearAgentOAuth.removeSecret",
  )(function* (name) {
    yield* secrets.remove(name).pipe(Effect.ignore);
  });
  const secretHint: LinearAgentOAuth["Service"]["secretHint"] = Effect.fn(
    "LinearAgentOAuth.secretHint",
  )(function* (name) {
    const value = yield* readSecret(name);
    return value === null || value === "" ? null : `••••${value.slice(-4)}`;
  });
  const pathToken: LinearAgentOAuth["Service"]["pathToken"] = Effect.fn(
    "LinearAgentOAuth.pathToken",
  )(function* (create) {
    if (!create) {
      const existing = yield* secrets
        .get(PATH_TOKEN)
        .pipe(
          Effect.mapError(() => linearError("unavailable", "The webhook token could not be read.")),
        );
      if (Option.isNone(existing)) {
        return yield* linearError("not-configured", "No webhook token was made yet.");
      }
      return base64Url(existing.value);
    }
    const raw = yield* secrets
      .getOrCreateRandom(PATH_TOKEN, 24)
      .pipe(
        Effect.mapError(() => linearError("unavailable", "The webhook token could not be saved.")),
      );
    return base64Url(raw);
  });

  const readTokens = Effect.fn("LinearAgentOAuth.readTokens")(function* (organizationId: string) {
    const raw = yield* readSecret(tokensName(organizationId));
    return raw === null ? Option.none<StoredTokens>() : decodeTokens(raw);
  });
  const hasTokens: LinearAgentOAuth["Service"]["hasTokens"] = Effect.fn(
    "LinearAgentOAuth.hasTokens",
  )(function* (organizationId) {
    return Option.isSome(yield* readTokens(organizationId));
  });
  const writeTokens = Effect.fn("LinearAgentOAuth.writeTokens")(function* (
    organizationId: string,
    tokens: StoredTokens,
  ) {
    yield* writeSecret(tokensName(organizationId), encodeTokens(tokens));
  });

  const callbackUrl: LinearAgentOAuth["Service"]["callbackUrl"] = Effect.fn(
    "LinearAgentOAuth.callbackUrl",
  )(function* (callback) {
    if (callback === "loopback") {
      return `http://localhost:${serverConfig.port}${LINEAR_AGENT_OAUTH_CALLBACK_PATH}`;
    }
    const base = yield* resolveBase;
    if (Option.isNone(base)) {
      return yield* linearError("not-configured", "Set the public URL of this host first.");
    }
    return `${base.value}${LINEAR_AGENT_OAUTH_CALLBACK_PATH}`;
  });
  const callbackUrls = Effect.gen(function* () {
    const base = yield* resolveBase;
    return Array.from(
      new Set([
        ...(Option.isSome(base) ? [`${base.value}${LINEAR_AGENT_OAUTH_CALLBACK_PATH}`] : []),
        `http://localhost:${serverConfig.port}${LINEAR_AGENT_OAUTH_CALLBACK_PATH}`,
      ]),
    );
  });

  const clientCredentials = Effect.fn("LinearAgentOAuth.clientCredentials")(function* () {
    const clientId = yield* store.getConfig("client_id");
    const clientSecret = yield* readSecret(CLIENT_SECRET);
    if (clientId === null || clientId === "" || clientSecret === null || clientSecret === "") {
      return yield* linearError(
        "not-configured",
        "Save the Linear app's client ID and secret first.",
      );
    }
    return { clientId, clientSecret };
  });

  const authorizeUrl: LinearAgentOAuth["Service"]["authorizeUrl"] = Effect.fn(
    "LinearAgentOAuth.authorizeUrl",
  )(function* (input) {
    const { clientId } = yield* clientCredentials();
    const redirectUri = yield* callbackUrl(input.callback);
    const now = yield* Clock.currentTimeMillis;
    const state = randomToken(24);
    const verifier = randomToken(48);
    const expiresAt = now + STATE_TTL_MS;
    yield* store.putOAuthState({
      state,
      verifier,
      callback: redirectUri,
      returnTo: input.returnTo ?? null,
      expiresAt,
    });
    const url = new URL(oauth.authorizeUrl);
    url.search = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: LINEAR_AGENT_SCOPES.join(","),
      state,
      actor: "app",
      prompt: "consent",
      code_challenge: challengeOf(verifier),
      code_challenge_method: "S256",
    }).toString();
    return { url: url.toString(), expiresAt };
  });

  type TokenOutcome =
    | { readonly _tag: "ok"; readonly body: typeof TokenResponse.Type }
    | { readonly _tag: "invalid-grant" }
    | { readonly _tag: "rejected"; readonly status: number }
    | { readonly _tag: "transport" };

  const postToken = Effect.fn("LinearAgentOAuth.postToken")(function* (
    params: Record<string, string>,
  ) {
    const response = yield* HttpClientRequest.post(`${oauth.apiUrl}/oauth/token`).pipe(
      HttpClientRequest.bodyUrlParams(params),
      httpClient.execute,
      Effect.timeout("20 seconds"),
      Effect.option,
    );
    if (Option.isNone(response)) return { _tag: "transport" } as TokenOutcome;
    const body = yield* response.value.json.pipe(Effect.orElseSucceed(() => null));
    if (response.value.status >= 200 && response.value.status < 300) {
      const parsed = decodeTokenResponse(body);
      return Option.isSome(parsed)
        ? ({ _tag: "ok", body: parsed.value } as TokenOutcome)
        : ({ _tag: "rejected", status: response.value.status } as TokenOutcome);
    }
    const error = decodeOAuthError(body);
    if (response.value.status >= 500 || response.value.status === 429) {
      return { _tag: "transport" } as TokenOutcome;
    }
    return Option.isSome(error) && error.value.error === "invalid_grant"
      ? ({ _tag: "invalid-grant" } as TokenOutcome)
      : ({ _tag: "rejected", status: response.value.status } as TokenOutcome);
  });

  const completeInstall: LinearAgentOAuth["Service"]["completeInstall"] = Effect.fn(
    "LinearAgentOAuth.completeInstall",
  )(function* (input) {
    const now = yield* Clock.currentTimeMillis;
    const pending = yield* store.consumeOAuthState(input.state, now);
    if (pending === null) {
      return yield* linearError(
        "invalid-input",
        "This install link expired. Start the install again.",
      );
    }
    const { clientId, clientSecret } = yield* clientCredentials();
    const outcome = yield* postToken({
      grant_type: "authorization_code",
      code: input.code,
      redirect_uri: pending.callback,
      client_id: clientId,
      client_secret: clientSecret,
      code_verifier: pending.verifier,
    });
    if (outcome._tag !== "ok" || outcome.body.refresh_token === undefined) {
      return yield* linearError(
        "linear-failed",
        "Linear refused the install. Check the client ID, client secret and redirect URIs.",
      );
    }
    const accessToken = outcome.body.access_token;
    const viewer = yield* api
      .viewer(accessToken)
      .pipe(Effect.mapError((error) => linearError("linear-failed", error.message)));
    const organizationId = viewer.organization.id;
    yield* writeTokens(organizationId, {
      accessToken,
      refreshToken: outcome.body.refresh_token,
      expiresAt: now + (outcome.body.expires_in ?? 86_400) * 1000,
    });
    const nowIso = DateTime.formatIso(DateTime.makeUnsafe(now));
    const existing = yield* store.getInstall(organizationId);
    const install: LinearAgentInstall = {
      organizationId,
      organizationName: viewer.organization.name,
      urlKey: viewer.organization.urlKey,
      appUserId: viewer.appUser.id,
      appUserName: viewer.appUser.name,
      scopes: (outcome.body.scope ?? LINEAR_AGENT_SCOPES.join(","))
        .split(/[\s,]+/u)
        .filter((scope) => scope !== ""),
      status: "connected",
      installedAt: existing?.installedAt ?? nowIso,
      updatedAt: nowIso,
    };
    yield* store.upsertInstall(install);
    const teams = yield* api.teams(accessToken).pipe(Effect.orElseSucceed(() => []));
    for (const team of teams) {
      const route = yield* store.getRoute(organizationId, team.id);
      if (route !== null) {
        yield* store.upsertRoute({
          ...route,
          teamKey: team.key,
          teamName: team.name,
          accessRemoved: false,
        });
        continue;
      }
      yield* store.upsertRoute({
        organizationId,
        teamId: team.id,
        teamKey: team.key,
        teamName: team.name,
        enabled: false,
        projectId: null,
        defaultPipelineId: null,
        runtimeMode: null,
        allowedUserIds: null,
        accessRemoved: false,
        mirrorLinkedThreads: true,
      });
    }
    return { organizationId, returnTo: pending.returnTo };
  });

  const markNeedsReconnect = Effect.fn("LinearAgentOAuth.markNeedsReconnect")(function* (
    organizationId: string,
  ) {
    const now = yield* Clock.currentTimeMillis;
    yield* store.setInstallStatus(
      organizationId,
      "needs-reconnect",
      DateTime.formatIso(DateTime.makeUnsafe(now)),
    );
  });

  /**
   * One refresh at a time per workspace. A caller that was waiting re-reads the pair and finds
   * the refresh already done. `stale` is the access token a 401 rejected.
   */
  const freshToken = Effect.fn("LinearAgentOAuth.freshToken")(function* (
    organizationId: string,
    stale: string | null,
  ) {
    const lock = yield* lockFor(organizationId);
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const stored = yield* readTokens(organizationId);
        if (Option.isNone(stored)) {
          return yield* linearError("needs-reconnect", "This workspace is not connected.");
        }
        const tokens = stored.value;
        const now = yield* Clock.currentTimeMillis;
        const fresh = tokens.expiresAt - now > REFRESH_MARGIN_MS;
        if (fresh && (stale === null || tokens.accessToken !== stale)) return tokens.accessToken;
        const { clientId, clientSecret } = yield* clientCredentials();
        for (let attempt = 1; ; attempt += 1) {
          const outcome = yield* postToken({
            grant_type: "refresh_token",
            refresh_token: tokens.refreshToken,
            client_id: clientId,
            client_secret: clientSecret,
          });
          if (outcome._tag === "ok" && outcome.body.refresh_token !== undefined) {
            const rotatedAt = yield* Clock.currentTimeMillis;
            // Persisted before anything uses it: the old refresh token is spent.
            yield* writeTokens(organizationId, {
              accessToken: outcome.body.access_token,
              refreshToken: outcome.body.refresh_token,
              expiresAt: rotatedAt + (outcome.body.expires_in ?? 86_400) * 1000,
              previous: { refreshToken: tokens.refreshToken, rotatedAt },
            });
            return outcome.body.access_token;
          }
          if (
            outcome._tag === "invalid-grant" ||
            outcome._tag === "rejected" ||
            outcome._tag === "ok"
          ) {
            yield* markNeedsReconnect(organizationId);
            return yield* linearError(
              "needs-reconnect",
              "Linear no longer accepts this workspace's tokens. Reconnect it.",
            );
          }
          if (attempt >= TRANSPORT_RETRIES) {
            return yield* linearError(
              "unavailable",
              "Linear could not be reached to refresh the token.",
            );
          }
          // The response may have been lost after Linear rotated; the same refresh token still works.
          yield* Effect.sleep(`${attempt} seconds`);
        }
      }),
    );
  });

  const withAccessToken: LinearAgentOAuth["Service"]["withAccessToken"] = Effect.fn(
    "LinearAgentOAuth.withAccessToken",
  )(function* <A, E>(
    organizationId: string,
    use: (token: string) => Effect.Effect<A, E | LinearAgentApiError>,
  ) {
    const token = yield* freshToken(organizationId, null);
    return yield* use(token).pipe(
      Effect.catchIf(
        (error): error is E | LinearAgentApiError =>
          typeof error === "object" &&
          error !== null &&
          "_tag" in error &&
          error._tag === "LinearAgentApiError" &&
          "reason" in error &&
          error.reason === "unauthenticated",
        (error) =>
          freshToken(organizationId, token).pipe(
            Effect.flatMap((next) => (next === token ? Effect.fail(error) : use(next))),
          ),
      ),
    );
  });

  const revokeOne = (
    token: string,
    hint: "refresh_token" | "access_token",
    credentials: { readonly clientId: string; readonly clientSecret: string },
  ) =>
    HttpClientRequest.post(`${oauth.apiUrl}/oauth/revoke`).pipe(
      HttpClientRequest.bodyUrlParams({
        token,
        token_type_hint: hint,
        client_id: credentials.clientId,
        client_secret: credentials.clientSecret,
      }),
      httpClient.execute,
      Effect.timeout("15 seconds"),
      Effect.map((response) => response.status >= 200 && response.status < 300),
      Effect.orElseSucceed(() => false),
    );

  // Under the refresh lock: a refresh in flight would otherwise store a new, unrevoked pair.
  const revoke: LinearAgentOAuth["Service"]["revoke"] = Effect.fn("LinearAgentOAuth.revoke")(
    function* (organizationId) {
      const lock = yield* lockFor(organizationId);
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const stored = yield* readTokens(organizationId);
          if (Option.isNone(stored)) return true;
          const credentials = yield* clientCredentials().pipe(Effect.option);
          let revoked = false;
          if (Option.isSome(credentials)) {
            const refresh = yield* revokeOne(
              stored.value.refreshToken,
              "refresh_token",
              credentials.value,
            );
            const access = yield* revokeOne(
              stored.value.accessToken,
              "access_token",
              credentials.value,
            );
            revoked = refresh && access;
          }
          if (!revoked) {
            yield* Effect.logWarning(
              "Linear did not confirm revoking a workspace's tokens; they are deleted here anyway",
              { organizationId },
            );
          }
          yield* removeSecret(tokensName(organizationId));
          return revoked;
        }),
      );
    },
  );

  return LinearAgentOAuth.of({
    callbackUrl,
    callbackUrls,
    authorizeUrl,
    completeInstall,
    withAccessToken,
    revoke,
    hasTokens,
    secretHint,
    writeSecret,
    readSecret,
    removeSecret,
    pathToken,
  });
});

export const layer = Layer.effect(LinearAgentOAuth, make);
