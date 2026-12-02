import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type { DesktopOpenConnectAuthState } from "@t3tools/contracts";

import * as ElectronProtocol from "../electron/ElectronProtocol.ts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

declare const __T3CODE_BUILD_RELAY_URL__: string | undefined;

const OPENCONNECT_CLIENT_ID = "t3code-desktop";
const OPENCONNECT_SCOPE =
  "openid profile email offline_access environment:connect environment:status";
const OPENCONNECT_AUTH_FILE_NAME = "openconnect-auth.enc";
const TOKEN_REFRESH_SKEW_MS = 60_000;
const OAUTH_HTTP_TIMEOUT = Duration.seconds(30);
const SIGN_IN_CALLBACK_TIMEOUT = Duration.minutes(10);

const SIGNED_OUT_STATE: DesktopOpenConnectAuthState = {
  relayUrl: null,
  signedIn: false,
  accountId: null,
  email: null,
  displayName: null,
  accessToken: null,
  accessTokenExpiresAt: null,
};

function resolveDesktopRelayHostname(relayUrl: string | undefined): string | undefined {
  const trimmed = relayUrl?.trim();
  if (!trimmed) return undefined;
  const parsed = URL.parse(trimmed);
  return parsed?.hostname || undefined;
}

export const desktopRelayHostname = resolveDesktopRelayHostname(
  typeof __T3CODE_BUILD_RELAY_URL__ === "undefined" ? undefined : __T3CODE_BUILD_RELAY_URL__,
);

export function isOpenConnectAuthCallbackUrl(rawUrl: string): boolean {
  const parsed = URL.parse(rawUrl);
  if (parsed === null) return false;
  return (
    (parsed.protocol === "t3code:" || parsed.protocol === "t3code-dev:") &&
    parsed.hostname === "auth" &&
    parsed.pathname === "/callback"
  );
}

const TokenAccountFallbackSchema = Schema.Struct({
  accountId: Schema.String,
  email: Schema.optional(Schema.NullOr(Schema.String)),
  displayName: Schema.optional(Schema.NullOr(Schema.String)),
});

const TokenUserProfileSchema = Schema.Struct({
  id: Schema.String,
  email: Schema.optional(Schema.NullOr(Schema.String)),
  displayName: Schema.optional(Schema.NullOr(Schema.String)),
});

const OAuthTokenResponseSchema = Schema.Struct({
  access_token: Schema.String,
  token_type: Schema.optional(Schema.String),
  expires_in: Schema.Number,
  refresh_token: Schema.optional(Schema.String),
  user: Schema.optional(TokenUserProfileSchema),
  account: Schema.optional(TokenAccountFallbackSchema),
});

const AuthMeResponseSchema = Schema.Struct({
  user: TokenUserProfileSchema,
});

const StoredAuthSessionSchema = Schema.Struct({
  version: Schema.Literal(1),
  relayUrl: Schema.String,
  accountId: Schema.String,
  email: Schema.NullOr(Schema.String),
  displayName: Schema.NullOr(Schema.String),
  accessToken: Schema.String,
  accessTokenExpiresAt: Schema.Number,
  refreshToken: Schema.NullOr(Schema.String),
});
type StoredAuthSession = typeof StoredAuthSessionSchema.Type;

const EncryptedAuthFileSchema = Schema.Struct({
  version: Schema.Literal(1),
  encryption: Schema.Literals(["safeStorage", "none"]),
  payload: Schema.String,
});

const decodeStoredAuthSessionJson = Schema.decodeEffect(
  Schema.fromJsonString(StoredAuthSessionSchema),
);
const encodeStoredAuthSessionJson = Schema.encodeEffect(
  Schema.fromJsonString(StoredAuthSessionSchema),
);
const decodeEncryptedAuthFileJson = Schema.decodeEffect(
  Schema.fromJsonString(EncryptedAuthFileSchema),
);
const encodeEncryptedAuthFileJson = Schema.encodeEffect(
  Schema.fromJsonString(EncryptedAuthFileSchema),
);

export class DesktopAuthInvalidRelayUrlError extends Schema.TaggedError<DesktopAuthInvalidRelayUrlError>()(
  "DesktopAuthInvalidRelayUrlError",
  { relayUrl: Schema.String },
) {
  override get message(): string {
    return `Invalid OpenConnect relay URL "${this.relayUrl}".`;
  }
}

export class DesktopAuthBrowserLaunchError extends Schema.TaggedError<DesktopAuthBrowserLaunchError>()(
  "DesktopAuthBrowserLaunchError",
  { url: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Failed to open system browser for OpenConnect sign-in (${this.url}).`;
  }
}

export class DesktopAuthCallbackError extends Schema.TaggedError<DesktopAuthCallbackError>()(
  "DesktopAuthCallbackError",
  { error: Schema.String, description: Schema.optional(Schema.String) },
) {
  override get message(): string {
    return this.description ? `${this.error}: ${this.description}` : this.error;
  }
}

export class DesktopAuthTokenExchangeError extends Schema.TaggedError<DesktopAuthTokenExchangeError>()(
  "DesktopAuthTokenExchangeError",
  {
    operation: Schema.Literals(["authorization_code", "refresh_token", "userinfo"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `OpenConnect ${this.operation} request failed.`;
  }
}

export class DesktopAuthStorageError extends Schema.TaggedError<DesktopAuthStorageError>()(
  "DesktopAuthStorageError",
  { operation: Schema.Literals(["write", "remove"]), path: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Failed to ${this.operation} OpenConnect auth state at ${this.path}.`;
  }
}

export class DesktopAuthCancelledError extends Schema.TaggedError<DesktopAuthCancelledError>()(
  "DesktopAuthCancelledError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

export const DesktopAuthError = Schema.Union([
  DesktopAuthInvalidRelayUrlError,
  DesktopAuthBrowserLaunchError,
  DesktopAuthCallbackError,
  DesktopAuthTokenExchangeError,
  DesktopAuthStorageError,
  DesktopAuthCancelledError,
]);
export type DesktopAuthError = typeof DesktopAuthError.Type;

interface PendingSignInFlow {
  readonly state: string;
  readonly codeVerifier: string;
  readonly redirectUri: string;
  readonly relayUrl: string;
  readonly deferred: Deferred.Deferred<DesktopOpenConnectAuthState, DesktopAuthError>;
}

function toPublicAuthState(session: StoredAuthSession | null): DesktopOpenConnectAuthState {
  if (session === null) return SIGNED_OUT_STATE;
  return {
    relayUrl: session.relayUrl,
    signedIn: true,
    accountId: session.accountId,
    email: session.email,
    displayName: session.displayName,
    accessToken: session.accessToken,
    accessTokenExpiresAt: session.accessTokenExpiresAt,
  };
}

function isPermanentTokenRejection(error: unknown): boolean {
  return (
    HttpClientError.isHttpClientError(error) &&
    error.reason._tag === "StatusCodeError" &&
    (error.reason.response.status === 400 || error.reason.response.status === 401)
  );
}

export class DesktopAuth extends Context.Service<
  DesktopAuth,
  {
    readonly getState: Effect.Effect<DesktopOpenConnectAuthState, DesktopAuthError>;
    readonly signIn: (input: {
      readonly relayUrl: string;
      readonly provider?: string | undefined;
    }) => Effect.Effect<DesktopOpenConnectAuthState, DesktopAuthError>;
    readonly getToken: Effect.Effect<string | null, DesktopAuthError>;
    readonly signOut: Effect.Effect<void, DesktopAuthError>;
    readonly handleCallbackUrl: (url: string) => Effect.Effect<boolean>;
  }
>()("@t3tools/desktop/app/DesktopAuth") {}

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const shell = yield* ElectronShell.ElectronShell;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const httpClient = yield* HttpClient.HttpClient;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;

  const authFilePath = path.join(environment.stateDir, OPENCONNECT_AUTH_FILE_NAME);
  const mutex = yield* Semaphore.make(1);
  const sessionRef = yield* Ref.make<StoredAuthSession | null>(null);
  const loadedRef = yield* Ref.make(false);
  let pendingSignIn: PendingSignInFlow | null = null;
  let warnedPlaintextFallback = false;

  const okHttpClient = httpClient.pipe(HttpClient.filterStatusOk);

  const emitState = (state: DesktopOpenConnectAuthState) =>
    electronWindow.sendAll(IpcChannels.OPENCONNECT_AUTH_STATE_CHANGE_CHANNEL, state);

  const checkEncryptionAvailable = safeStorage.isEncryptionAvailable.pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Could not check safeStorage availability; using fallback.", {
        cause,
      }).pipe(Effect.as(false)),
    ),
  );

  const readPersistedSession = Effect.gen(function* () {
    const exists = yield* fileSystem.exists(authFilePath).pipe(Effect.orElseSucceed(() => false));
    if (!exists) return null;

    const raw = yield* fileSystem.readFileString(authFilePath).pipe(Effect.option);
    if (Option.isNone(raw)) return null;

    const envelope = yield* decodeEncryptedAuthFileJson(raw.value).pipe(Effect.option);
    if (Option.isNone(envelope)) {
      yield* Effect.logWarning("Ignoring unreadable OpenConnect auth file.", { authFilePath });
      return null;
    }

    let sessionJson: string;
    if (envelope.value.encryption === "safeStorage") {
      if (!(yield* checkEncryptionAvailable)) {
        yield* Effect.logWarning(
          "Encrypted OpenConnect auth exists but safeStorage encryption is unavailable.",
          { authFilePath },
        );
        return null;
      }
      const decodedBytes = yield* Effect.fromResult(Base64.decode(envelope.value.payload)).pipe(
        Effect.option,
      );
      if (Option.isNone(decodedBytes)) {
        yield* Effect.logWarning("Corrupt base64 in OpenConnect auth file.", { authFilePath });
        return null;
      }
      const decrypted = yield* safeStorage.decryptString(decodedBytes.value).pipe(Effect.option);
      if (Option.isNone(decrypted)) {
        yield* Effect.logWarning("Failed to decrypt OpenConnect auth file; starting signed out.", {
          authFilePath,
        });
        return null;
      }
      sessionJson = decrypted.value;
    } else {
      sessionJson = envelope.value.payload;
    }

    const session = yield* decodeStoredAuthSessionJson(sessionJson).pipe(Effect.option);
    if (Option.isNone(session)) {
      yield* Effect.logWarning("Invalid OpenConnect auth session schema.", { authFilePath });
      return null;
    }
    return session.value;
  });

  const persistSession = Effect.fn("desktop.auth.persistSession")(function* (
    session: StoredAuthSession,
  ) {
    const json = yield* encodeStoredAuthSessionJson(session).pipe(
      Effect.mapError(
        (cause) => new DesktopAuthStorageError({ operation: "write", path: authFilePath, cause }),
      ),
    );
    const encryptionAvailable = yield* checkEncryptionAvailable;
    let fileDoc: typeof EncryptedAuthFileSchema.Type;
    if (encryptionAvailable) {
      const encrypted = yield* safeStorage
        .encryptString(json)
        .pipe(
          Effect.mapError(
            (cause) =>
              new DesktopAuthStorageError({ operation: "write", path: authFilePath, cause }),
          ),
        );
      fileDoc = {
        version: 1,
        encryption: "safeStorage",
        payload: Base64.encode(encrypted),
      };
    } else {
      if (!warnedPlaintextFallback) {
        warnedPlaintextFallback = true;
        yield* Effect.logWarning(
          "Electron safeStorage is unavailable; persisting OpenConnect auth with 0600 permissions.",
          { authFilePath },
        );
      }
      fileDoc = {
        version: 1,
        encryption: "none",
        payload: json,
      };
    }

    const encodedFile = yield* encodeEncryptedAuthFileJson(fileDoc).pipe(
      Effect.mapError(
        (cause) => new DesktopAuthStorageError({ operation: "write", path: authFilePath, cause }),
      ),
    );
    const suffix = (yield* random.uuidV4()).replaceAll("-", "");
    const tempPath = `${authFilePath}.tmp-${suffix}`;
    yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true }).pipe(
      Effect.andThen(fileSystem.writeFileString(tempPath, `${encodedFile}\n`, { mode: 0o600 })),
      Effect.andThen(fileSystem.chmod(tempPath, 0o600).pipe(Effect.ignore)),
      Effect.andThen(fileSystem.rename(tempPath, authFilePath)),
      Effect.onError(() => fileSystem.remove(tempPath, { force: true }).pipe(Effect.ignore)),
      Effect.mapError(
        (cause) => new DesktopAuthStorageError({ operation: "write", path: authFilePath, cause }),
      ),
    );
  });

  const deletePersistedSession = fileSystem
    .remove(authFilePath, { force: true })
    .pipe(
      Effect.mapError(
        (cause) => new DesktopAuthStorageError({ operation: "remove", path: authFilePath, cause }),
      ),
    );

  const ensureLoaded = Effect.gen(function* () {
    if (yield* Ref.get(loadedRef)) {
      return yield* Ref.get(sessionRef);
    }
    const persisted = yield* readPersistedSession;
    yield* Ref.set(sessionRef, persisted);
    yield* Ref.set(loadedRef, true);
    return persisted;
  });

  const fetchAccountFromUserInfo = (relayUrl: string, accessToken: string) =>
    HttpClientRequest.get(new URL("/v1/auth/me", relayUrl).toString()).pipe(
      HttpClientRequest.bearerToken(accessToken),
      okHttpClient.execute,
      Effect.flatMap(HttpClientResponse.schemaBodyJson(AuthMeResponseSchema)),
      Effect.timeout(OAUTH_HTTP_TIMEOUT),
      Effect.mapError(
        (cause) => new DesktopAuthTokenExchangeError({ operation: "userinfo", cause }),
      ),
      Effect.map((body) => ({
        accountId: body.user.id,
        email: body.user.email ?? null,
        displayName: body.user.displayName ?? null,
      })),
    );

  const postTokenEndpoint = (
    relayUrl: string,
    operation: "authorization_code" | "refresh_token",
    params: Record<string, string>,
  ) =>
    HttpClientRequest.post(new URL("/oauth/token", relayUrl).toString()).pipe(
      HttpClientRequest.bodyUrlParams(params),
      okHttpClient.execute,
      Effect.flatMap(HttpClientResponse.schemaBodyJson(OAuthTokenResponseSchema)),
      Effect.timeout(OAUTH_HTTP_TIMEOUT),
      Effect.mapError((cause) => new DesktopAuthTokenExchangeError({ operation, cause })),
    );

  const refreshStoredSession = Effect.fn("desktop.auth.refreshStoredSession")(function* (
    current: StoredAuthSession,
  ) {
    if (!current.refreshToken) {
      return { outcome: "no-refresh-token" as const };
    }
    const params: Record<string, string> = {
      grant_type: "refresh_token",
      refresh_token: current.refreshToken,
      client_id: OPENCONNECT_CLIENT_ID,
      user_id: current.accountId,
    };

    const result = yield* postTokenEndpoint(current.relayUrl, "refresh_token", params).pipe(
      Effect.result,
    );
    if (result._tag === "Failure") {
      if (isPermanentTokenRejection(result.failure.cause)) {
        yield* Ref.set(sessionRef, null);
        yield* Ref.set(loadedRef, true);
        yield* deletePersistedSession.pipe(Effect.ignore);
        yield* emitState(SIGNED_OUT_STATE);
        return { outcome: "revoked" as const };
      }
      yield* Effect.logWarning("OpenConnect token refresh failed transiently.", {
        cause: result.failure.cause,
      });
      return { outcome: "transient-error" as const };
    }

    const tokenBody = result.success;
    const now = yield* Clock.currentTimeMillis;
    const nextSession: StoredAuthSession = {
      version: 1,
      relayUrl: current.relayUrl,
      accountId: tokenBody.user?.id ?? tokenBody.account?.accountId ?? current.accountId,
      email:
        tokenBody.user !== undefined
          ? (tokenBody.user.email ?? null)
          : tokenBody.account !== undefined
            ? (tokenBody.account.email ?? null)
            : current.email,
      displayName:
        tokenBody.user !== undefined
          ? (tokenBody.user.displayName ?? null)
          : tokenBody.account !== undefined
            ? (tokenBody.account.displayName ?? null)
            : current.displayName,
      accessToken: tokenBody.access_token,
      accessTokenExpiresAt: now + tokenBody.expires_in * 1_000,
      refreshToken: tokenBody.refresh_token ?? current.refreshToken,
    };

    yield* persistSession(nextSession);
    yield* Ref.set(sessionRef, nextSession);
    yield* Ref.set(loadedRef, true);
    yield* emitState(toPublicAuthState(nextSession));
    return { outcome: "refreshed" as const, session: nextSession };
  });

  const clearPendingSignIn = Effect.fn("desktop.auth.clearPendingSignIn")(function* (
    reason: string,
  ) {
    const flow = pendingSignIn;
    if (flow === null) return;
    pendingSignIn = null;
    yield* Deferred.fail(flow.deferred, new DesktopAuthCancelledError({ reason })).pipe(
      Effect.ignore,
    );
  });

  return DesktopAuth.of({
    getState: mutex
      .withPermits(1)(
        Effect.gen(function* () {
          const current = yield* ensureLoaded;
          if (current === null) return SIGNED_OUT_STATE;
          const now = yield* Clock.currentTimeMillis;
          if (now < current.accessTokenExpiresAt - TOKEN_REFRESH_SKEW_MS) {
            return toPublicAuthState(current);
          }
          const refreshed = yield* refreshStoredSession(current);
          switch (refreshed.outcome) {
            case "refreshed":
              return toPublicAuthState(refreshed.session);
            case "revoked":
              return SIGNED_OUT_STATE;
            case "no-refresh-token":
            case "transient-error": {
              const state = toPublicAuthState(current);
              return now < current.accessTokenExpiresAt ? state : { ...state, accessToken: null };
            }
          }
        }),
      )
      .pipe(Effect.withSpan("desktop.auth.getState")),

    signIn: Effect.fn("desktop.auth.signIn")(function* (input) {
      const trimmedRelayUrl = input.relayUrl.trim();
      const parsedRelay = URL.parse(trimmedRelayUrl);
      if (
        parsedRelay === null ||
        (parsedRelay.protocol !== "https:" && parsedRelay.protocol !== "http:")
      ) {
        return yield* new DesktopAuthInvalidRelayUrlError({ relayUrl: input.relayUrl });
      }
      const relayOrigin = parsedRelay.origin;

      const verifierBytes = yield* random.randomBytes(32);
      const codeVerifier = Base64Url.encode(verifierBytes);
      const challengeBytes = yield* digest.digest(
        Digest.sha256,
        new TextEncoder().encode(codeVerifier),
      );
      const codeChallenge = Base64Url.encode(challengeBytes);
      const state = Base64Url.encode(yield* random.randomBytes(24));
      const redirectUri = `${ElectronProtocol.getDesktopScheme(environment.isDevelopment)}://auth/callback`;

      const authorizeUrl = new URL("/oauth/authorize", relayOrigin);
      authorizeUrl.searchParams.set("client_id", OPENCONNECT_CLIENT_ID);
      authorizeUrl.searchParams.set("redirect_uri", redirectUri);
      authorizeUrl.searchParams.set("response_type", "code");
      authorizeUrl.searchParams.set("code_challenge", codeChallenge);
      authorizeUrl.searchParams.set("code_challenge_method", "S256");
      authorizeUrl.searchParams.set("state", state);
      authorizeUrl.searchParams.set("scope", OPENCONNECT_SCOPE);
      const provider = input.provider?.trim();
      if (provider) {
        authorizeUrl.searchParams.set("provider", provider);
      }

      yield* clearPendingSignIn("Superseded by a newer sign-in request.");
      const deferred = yield* Deferred.make<DesktopOpenConnectAuthState, DesktopAuthError>();
      const flow: PendingSignInFlow = {
        state,
        codeVerifier,
        redirectUri,
        relayUrl: relayOrigin,
        deferred,
      };
      pendingSignIn = flow;

      const launched = yield* shell.openExternal(authorizeUrl.toString()).pipe(
        Effect.mapError(
          (cause) => new DesktopAuthBrowserLaunchError({ url: authorizeUrl.toString(), cause }),
        ),
        Effect.onError(() =>
          Effect.sync(() => {
            if (pendingSignIn === flow) pendingSignIn = null;
          }),
        ),
      );
      if (!launched) {
        if (pendingSignIn === flow) pendingSignIn = null;
        return yield* new DesktopAuthBrowserLaunchError({ url: authorizeUrl.toString() });
      }

      return yield* Deferred.await(deferred).pipe(
        Effect.timeoutOrElse({
          duration: SIGN_IN_CALLBACK_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new DesktopAuthCancelledError({ reason: "OpenConnect sign-in timed out." }),
            ),
        }),
        Effect.ensuring(
          Effect.sync(() => {
            if (pendingSignIn === flow) pendingSignIn = null;
          }),
        ),
      );
    }),

    getToken: mutex
      .withPermits(1)(
        Effect.gen(function* () {
          const current = yield* ensureLoaded;
          if (current === null) return null;
          const now = yield* Clock.currentTimeMillis;
          if (now < current.accessTokenExpiresAt - TOKEN_REFRESH_SKEW_MS) {
            return current.accessToken;
          }
          const refreshed = yield* refreshStoredSession(current);
          switch (refreshed.outcome) {
            case "refreshed":
              return refreshed.session.accessToken;
            case "revoked":
              return null;
            case "no-refresh-token":
              if (now < current.accessTokenExpiresAt) return current.accessToken;
              yield* Ref.set(sessionRef, null);
              yield* Ref.set(loadedRef, true);
              yield* deletePersistedSession.pipe(Effect.ignore);
              yield* emitState(SIGNED_OUT_STATE);
              return null;
            case "transient-error":
              return now < current.accessTokenExpiresAt ? current.accessToken : null;
          }
        }),
      )
      .pipe(Effect.withSpan("desktop.auth.getToken")),

    signOut: mutex
      .withPermits(1)(
        Effect.gen(function* () {
          yield* clearPendingSignIn("Sign-in cancelled because user signed out.");
          const current = yield* ensureLoaded;
          if (current !== null) {
            yield* HttpClientRequest.post(
              new URL("/v1/auth/logout", current.relayUrl).toString(),
            ).pipe(
              HttpClientRequest.bearerToken(current.accessToken),
              (request) =>
                current.refreshToken
                  ? HttpClientRequest.bodyJsonUnsafe(request, {
                      refresh_token: current.refreshToken,
                    })
                  : request,
              okHttpClient.execute,
              Effect.flatMap((response) => response.text),
              Effect.timeout(OAUTH_HTTP_TIMEOUT),
              Effect.catch(() => Effect.logWarning("Best-effort OpenConnect logout failed.")),
            );
          }
          yield* Ref.set(sessionRef, null);
          yield* Ref.set(loadedRef, true);
          yield* deletePersistedSession;
          yield* emitState(SIGNED_OUT_STATE);
        }),
      )
      .pipe(Effect.withSpan("desktop.auth.signOut")),

    handleCallbackUrl: Effect.fn("desktop.auth.handleCallbackUrl")(function* (rawUrl: string) {
      if (!isOpenConnectAuthCallbackUrl(rawUrl)) return false;

      const mainWindow = yield* electronWindow.currentMainOrFirst;
      if (Option.isSome(mainWindow)) {
        yield* electronWindow.reveal(mainWindow.value);
      }

      const parsed = URL.parse(rawUrl);
      if (parsed === null) return true;

      const state = parsed.searchParams.get("state");
      const flow = pendingSignIn;
      if (flow === null || !state || flow.state !== state) {
        yield* Effect.logWarning("Ignored OpenConnect callback with missing or mismatched state.");
        return true;
      }
      pendingSignIn = null;

      const oauthError = parsed.searchParams.get("error");
      if (oauthError) {
        const description = parsed.searchParams.get("error_description") ?? undefined;
        yield* Deferred.fail(
          flow.deferred,
          new DesktopAuthCallbackError({ error: oauthError, description }),
        ).pipe(Effect.ignore);
        return true;
      }

      const code = parsed.searchParams.get("code");
      if (!code) {
        yield* Deferred.fail(
          flow.deferred,
          new DesktopAuthCallbackError({
            error: "missing_code",
            description: "Authorization callback did not include an authorization code.",
          }),
        ).pipe(Effect.ignore);
        return true;
      }

      const completeExchange = Effect.gen(function* () {
        const tokenBody = yield* postTokenEndpoint(flow.relayUrl, "authorization_code", {
          grant_type: "authorization_code",
          code,
          code_verifier: flow.codeVerifier,
          redirect_uri: flow.redirectUri,
          client_id: OPENCONNECT_CLIENT_ID,
        });

        const account =
          tokenBody.user !== undefined
            ? {
                accountId: tokenBody.user.id,
                email: tokenBody.user.email ?? null,
                displayName: tokenBody.user.displayName ?? null,
              }
            : tokenBody.account !== undefined
              ? {
                  accountId: tokenBody.account.accountId,
                  email: tokenBody.account.email ?? null,
                  displayName: tokenBody.account.displayName ?? null,
                }
              : yield* fetchAccountFromUserInfo(flow.relayUrl, tokenBody.access_token);

        const now = yield* Clock.currentTimeMillis;
        const nextSession: StoredAuthSession = {
          version: 1,
          relayUrl: flow.relayUrl,
          accountId: account.accountId,
          email: account.email,
          displayName: account.displayName,
          accessToken: tokenBody.access_token,
          accessTokenExpiresAt: now + tokenBody.expires_in * 1_000,
          refreshToken: tokenBody.refresh_token ?? null,
        };

        return yield* mutex.withPermits(1)(
          Effect.gen(function* () {
            yield* persistSession(nextSession);
            yield* Ref.set(sessionRef, nextSession);
            yield* Ref.set(loadedRef, true);
            const publicState = toPublicAuthState(nextSession);
            yield* emitState(publicState);
            return publicState;
          }),
        );
      });

      const outcome = yield* Effect.result(completeExchange);
      if (outcome._tag === "Success") {
        yield* Deferred.succeed(flow.deferred, outcome.success).pipe(Effect.ignore);
      } else {
        yield* Deferred.fail(flow.deferred, outcome.failure).pipe(Effect.ignore);
      }
      return true;
    }),
  });
});

export const layer = Layer.effect(DesktopAuth, make);
