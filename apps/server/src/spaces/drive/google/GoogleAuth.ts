// oxlint-disable effecttsgo/node-builtin-import -- OAuth loopback listener uses Node APIs.
// Signs Google accounts in and keeps the app credentials and refresh tokens in the secret store.
// Account rows and links are the caller's; nothing here is logged or returned but access tokens.
import * as NodeHttp from "node:http";
import {
  SPACE_DRIVE_LIMITS,
  SpaceDriveAccountId,
  SpaceDriveAttemptId,
  SpaceDriveError,
  SpaceDriveFileId,
} from "@t2code/contracts/spaces";
import { oauthCallbackUrl } from "@t2code/shared/oauthCallback";
import * as KeyedLock from "@t2code/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as ServerSecretStore from "../../../auth/ServerSecretStore.ts";
import { GoogleDriveClient, type GoogleApiError, type GoogleAppCredentials } from "../types.ts";

const AUTHORIZATION_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";
/** The file types the picker offers. */
const PICKER_MIME_TYPES = [
  "application/vnd.google-apps.document",
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "video/mp4",
  "video/webm",
] as const;
const ATTEMPT_TTL = Duration.minutes(10);
const MAX_ATTEMPTS = 10;
const REFRESH_MARGIN_MS = 60_000;
const APP_SECRET = "spaces-google-drive-app";

const StoredApp = Schema.fromJsonString(
  Schema.Struct({ clientId: Schema.String, clientSecret: Schema.String }),
);
const StoredGrant = Schema.fromJsonString(
  Schema.Struct({ clientId: Schema.String, refreshToken: Schema.String }),
);
const decodeApp = Schema.decodeUnknownOption(StoredApp);
const decodeGrant = Schema.decodeUnknownOption(StoredGrant);
const encodeApp = Schema.encodeSync(StoredApp);
const encodeGrant = Schema.encodeSync(StoredGrant);

export interface GoogleSignIn {
  readonly accountId: SpaceDriveAccountId;
  readonly label: string;
  /** What the picker returned; empty for a reconnect. */
  readonly fileIds: ReadonlyArray<SpaceDriveFileId>;
}

export interface GoogleSignInAttempt {
  readonly attemptId: SpaceDriveAttemptId;
  readonly authorizationUrl: string;
  readonly expiresAt: string;
  /** Waits for the redirect or pasted address, then saves the account's refresh token. */
  readonly result: Effect.Effect<GoogleSignIn, SpaceDriveError>;
}

export class GoogleAuth extends Context.Service<
  GoogleAuth,
  {
    readonly appConfigured: Effect.Effect<boolean, SpaceDriveError>;
    readonly configureApp: (app: GoogleAppCredentials) => Effect.Effect<void, SpaceDriveError>;
    readonly clearApp: Effect.Effect<void, SpaceDriveError>;
    /** The attempt and its loopback listener live as long as the scope. */
    readonly begin: (input: {
      readonly caller: string;
      /** Sign this account in again without picking files. */
      readonly reconnectAccountId?: SpaceDriveAccountId | undefined;
      /** Records the account as its grant is saved, so no grant is left unlisted. */
      readonly record?: (signIn: GoogleSignIn) => Effect.Effect<void, SpaceDriveError>;
    }) => Effect.Effect<GoogleSignInAttempt, SpaceDriveError, Scope.Scope>;
    readonly submitCallback: (input: {
      readonly caller: string;
      readonly attemptId: SpaceDriveAttemptId;
      readonly callbackUrl: string;
    }) => Effect.Effect<void, SpaceDriveError>;
    /**
     * `reconnect_required` means the account must sign in again. Pass a token Google refused as
     * `refused` to force a refresh.
     */
    readonly accessToken: (
      accountId: SpaceDriveAccountId,
      refused?: Redacted.Redacted<string>,
    ) => Effect.Effect<Redacted.Redacted<string>, SpaceDriveError>;
    /** Revokes and forgets the grant. Revoking is best effort. */
    readonly disconnect: (accountId: SpaceDriveAccountId) => Effect.Effect<void, SpaceDriveError>;
  }
>()("t2/spaces/drive/google/GoogleAuth") {}

interface Attempt {
  readonly caller: string;
  readonly state: string;
  readonly redirectUri: string;
  readonly expiresAtMs: number;
  readonly callback: Deferred.Deferred<URL>;
}

const fail = (reason: SpaceDriveError["reason"]) => new SpaceDriveError({ reason });

const apiFailure = (fallback: "authorization_failed" | "unavailable") => (error: GoogleApiError) =>
  fail(
    error.reason === "invalid_client"
      ? "invalid_app"
      : error.reason === "rate_limited" || error.reason === "api_disabled"
        ? error.reason
        : error.reason === "unavailable"
          ? "unavailable"
          : fallback,
  );

const page = (message: string) =>
  `<!doctype html><meta charset="utf-8"><title>T2 Code</title><p>${message}</p>`;

const listen = (onRequest: (url: string) => boolean) =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        new Promise<NodeHttp.Server>((resolve, reject) => {
          const server = NodeHttp.createServer((request, response) => {
            const accepted = request.method === "GET" && onRequest(request.url ?? "/");
            response.writeHead(accepted ? 200 : 400, {
              "content-type": "text/html; charset=utf-8",
              "cache-control": "no-store",
              "referrer-policy": "no-referrer",
              connection: "close",
            });
            response.end(
              page(
                accepted
                  ? "You can close this tab and return to T2 Code."
                  : "This response does not belong to the current sign-in.",
              ),
            );
          });
          server.once("error", reject);
          server.listen(0, "127.0.0.1", () => resolve(server));
        }),
      catch: () => fail("authorization_failed"),
    }),
    (server) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          }),
      ),
  );

const make = Effect.gen(function* () {
  const store = yield* ServerSecretStore.ServerSecretStore;
  const google = yield* GoogleDriveClient;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const attempts = new Map<SpaceDriveAttemptId, Attempt>();
  const accessTokens = new Map<
    SpaceDriveAccountId,
    { readonly token: Redacted.Redacted<string>; readonly expiresAtMs: number }
  >();
  const accountLock = yield* KeyedLock.make<SpaceDriveAccountId>();

  const storage = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(Effect.mapError(() => fail("storage")));
  const randomText = (bytes: number) =>
    random.randomBytes(bytes).pipe(Effect.map(Base64Url.encode), Effect.orDie);
  const sha256 = (value: string) =>
    digest.digest(Digest.sha256, new TextEncoder().encode(value)).pipe(Effect.orDie);

  const readSecret = <A>(name: string, decode: (text: string) => Option.Option<A>) =>
    storage(store.get(name)).pipe(
      Effect.map(Option.flatMap((bytes) => decode(new TextDecoder().decode(bytes)))),
    );
  const writeSecret = (name: string, value: string) =>
    storage(store.set(name, new TextEncoder().encode(value)));
  const grantName = (accountId: SpaceDriveAccountId) =>
    digest.digestHex(Digest.sha256, new TextEncoder().encode(accountId)).pipe(
      Effect.orDie,
      Effect.map((hex) => `spaces-google-drive-account-${hex.slice(0, 32)}`),
    );

  const readApp = readSecret(APP_SECRET, decodeApp);
  const requireApp = readApp.pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(fail("not_configured")),
        onSome: (app) =>
          Effect.succeed({
            clientId: app.clientId,
            clientSecret: Redacted.make(app.clientSecret),
          }),
      }),
    ),
  );

  const configureApp = Effect.fn("GoogleAuth.configureApp")(function* (app: GoogleAppCredentials) {
    yield* writeSecret(
      APP_SECRET,
      encodeApp({ clientId: app.clientId, clientSecret: Redacted.value(app.clientSecret) }),
    );
    accessTokens.clear();
  });

  const clearApp = storage(store.remove(APP_SECRET)).pipe(
    Effect.tap(() => Effect.sync(() => accessTokens.clear())),
  );

  const begin = Effect.fn("GoogleAuth.begin")(function* (
    input: Parameters<GoogleAuth["Service"]["begin"]>[0],
  ) {
    const app = yield* requireApp;
    const attemptId = SpaceDriveAttemptId.make(yield* randomText(16));
    const state = yield* randomText(32);
    const verifier = yield* randomText(48);
    const callback = yield* Deferred.make<URL>();
    let redirectUri = "";
    const accept = (value: string) => {
      try {
        const url = oauthCallbackUrl(value, redirectUri, state);
        Deferred.doneUnsafe(callback, Effect.succeed(url));
        return true;
      } catch {
        return false;
      }
    };
    // A stray request is refused without ending the sign-in, so the real redirect still lands.
    const server = yield* listen((path) => accept(`${new URL(redirectUri).origin}${path}`));
    const address = server.address();
    if (address === null || typeof address === "string") return yield* fail("authorization_failed");
    redirectUri = `http://127.0.0.1:${address.port}/callback`;
    const expiresAtMs = (yield* Clock.currentTimeMillis) + Duration.toMillis(ATTEMPT_TTL);
    yield* Effect.acquireRelease(
      Effect.suspend(() => {
        if (attempts.size >= MAX_ATTEMPTS) return Effect.fail(fail("rate_limited"));
        attempts.set(attemptId, {
          caller: input.caller,
          state,
          redirectUri,
          expiresAtMs,
          callback,
        });
        return Effect.void;
      }),
      () => Effect.sync(() => attempts.delete(attemptId)),
    );

    const authorization = new URL(AUTHORIZATION_URL);
    authorization.search = new URLSearchParams({
      client_id: app.clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: DRIVE_FILE_SCOPE,
      state,
      code_challenge: Base64Url.encode(yield* sha256(verifier)),
      code_challenge_method: "S256",
      access_type: "offline",
      prompt: "consent",
      ...(input.reconnectAccountId === undefined
        ? {
            trigger_onepick: "true",
            allow_multiple: "true",
            mimetypes: PICKER_MIME_TYPES.join(","),
          }
        : {}),
    }).toString();

    const finish = Effect.gen(function* () {
      const returned = yield* Deferred.await(callback);
      const code = returned.searchParams.get("code");
      if (code === null)
        return yield* fail(
          returned.searchParams.get("error") === "access_denied"
            ? "authorization_denied"
            : "authorization_failed",
        );
      const picked = (returned.searchParams.get("picked_file_ids") ?? "")
        .split(/[,\s]+/)
        .filter((id) => /^[\w-]{1,256}$/.test(id));
      const token = yield* google
        .exchangeCode({
          ...app,
          code: Redacted.make(code),
          codeVerifier: Redacted.make(verifier),
          redirectUri,
        })
        .pipe(Effect.mapError(apiFailure("authorization_failed")));
      // Consent lets the user untick a scope.
      if (!token.scope.split(" ").includes(DRIVE_FILE_SCOPE))
        return yield* fail("authorization_denied");
      const account = yield* google
        .about(token.accessToken)
        .pipe(Effect.mapError(apiFailure("authorization_failed")));
      if (input.reconnectAccountId !== undefined && account.accountId !== input.reconnectAccountId)
        return yield* fail("wrong_account");
      const name = yield* grantName(account.accountId);
      const now = yield* Clock.currentTimeMillis;
      const signIn = {
        accountId: account.accountId,
        label: account.label,
        fileIds: [...new Set(picked)]
          .slice(0, SPACE_DRIVE_LIMITS.maxPickedFiles)
          .map((id) => SpaceDriveFileId.make(id)),
      } satisfies GoogleSignIn;
      const save = accountLock.withLock(
        account.accountId,
        writeSecret(
          name,
          encodeGrant({
            clientId: app.clientId,
            refreshToken: Redacted.value(token.refreshToken),
          }),
        ).pipe(
          Effect.tap(() =>
            Effect.sync(() =>
              accessTokens.set(account.accountId, {
                token: token.accessToken,
                expiresAtMs: now + token.expiresInSeconds * 1000,
              }),
            ),
          ),
        ),
      );
      yield* save.pipe(
        Effect.andThen(input.record?.(signIn) ?? Effect.void),
        Effect.uninterruptible,
      );
      return signIn;
    });

    return {
      attemptId,
      authorizationUrl: authorization.toString(),
      expiresAt: DateTime.formatIso(DateTime.makeUnsafe(expiresAtMs)),
      // The time limit covers waiting for the user; an exchange has its own timeouts.
      result: Deferred.await(callback).pipe(
        Effect.timeoutOrElse({
          duration: ATTEMPT_TTL,
          orElse: () => Effect.fail(fail("attempt_expired")),
        }),
        Effect.andThen(finish),
      ),
    } satisfies GoogleSignInAttempt;
  });

  const submitCallback = Effect.fn("GoogleAuth.submitCallback")(function* (input: {
    readonly caller: string;
    readonly attemptId: SpaceDriveAttemptId;
    readonly callbackUrl: string;
  }) {
    const attempt = attempts.get(input.attemptId);
    if (attempt === undefined || attempt.caller !== input.caller)
      return yield* fail("attempt_not_found");
    if ((yield* Clock.currentTimeMillis) >= attempt.expiresAtMs)
      return yield* fail("attempt_expired");
    const url = yield* Effect.try({
      try: () => oauthCallbackUrl(input.callbackUrl, attempt.redirectUri, attempt.state),
      catch: () => fail("invalid_callback"),
    });
    yield* Deferred.succeed(attempt.callback, url);
  });

  const accessToken = Effect.fn("GoogleAuth.accessToken")(function* (
    accountId: SpaceDriveAccountId,
    refused?: Redacted.Redacted<string>,
  ) {
    const name = yield* grantName(accountId);
    return yield* accountLock.withLock(
      accountId,
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const cached = accessTokens.get(accountId);
        if (
          cached !== undefined &&
          cached.expiresAtMs - now > REFRESH_MARGIN_MS &&
          (refused === undefined || Redacted.value(refused) !== Redacted.value(cached.token))
        )
          return cached.token;
        accessTokens.delete(accountId);
        const app = yield* requireApp;
        const grant = yield* readSecret(name, decodeGrant);
        if (Option.isNone(grant) || grant.value.clientId !== app.clientId)
          return yield* fail("reconnect_required");
        const fresh = yield* google
          .refresh({ ...app, refreshToken: Redacted.make(grant.value.refreshToken) })
          .pipe(
            Effect.catch((error) =>
              error.reason === "invalid_grant"
                ? storage(store.remove(name)).pipe(
                    Effect.andThen(Effect.fail(fail("reconnect_required"))),
                  )
                : Effect.fail(apiFailure("unavailable")(error)),
            ),
          );
        accessTokens.set(accountId, {
          token: fresh.accessToken,
          expiresAtMs: now + fresh.expiresInSeconds * 1000,
        });
        return fresh.accessToken;
      }),
    );
  });

  const disconnect = Effect.fn("GoogleAuth.disconnect")(function* (accountId: SpaceDriveAccountId) {
    const name = yield* grantName(accountId);
    yield* accountLock.withLock(
      accountId,
      Effect.gen(function* () {
        const grant = yield* readSecret(name, decodeGrant);
        accessTokens.delete(accountId);
        yield* storage(store.remove(name));
        if (Option.isSome(grant))
          yield* google.revoke(Redacted.make(grant.value.refreshToken)).pipe(Effect.ignore);
      }),
    );
  });

  return GoogleAuth.of({
    appConfigured: readApp.pipe(Effect.map(Option.isSome)),
    configureApp,
    clearApp,
    begin,
    submitCallback,
    accessToken,
    disconnect,
  });
});

export const layer = Layer.effect(GoogleAuth, make);
