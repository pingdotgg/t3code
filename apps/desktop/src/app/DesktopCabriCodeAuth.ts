// oxlint-disable effecttsgo/node-builtin-import -- `node:crypto` makes the PKCE pair for the browser sign-in.
import * as NodeCrypto from "node:crypto";

import type { DesktopBridge } from "@t3tools/contracts/ipc";
import { configureHostedAppUrl } from "@t3tools/shared/connectAuth";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { msg } from "gt-i18n";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronProtocol from "../electron/ElectronProtocol.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { m } from "../i18n/messages.ts";
import { CLOUD_AUTH_SESSION_CHANGED_CHANNEL } from "../ipc/channels.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

declare const __T3CODE_BUILD_CONNECT_CONFIG__: DesktopBridge["connectConfig"];
declare const __T3CODE_BUILD_HOSTED_APP_URL__: string;

const KEYCHAIN_SERVICE = "CabriCode Cloud";
const REQUEST_TIMEOUT = "15 seconds";

export const DesktopCloudSession = Schema.Struct({
  user: Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    email: Schema.String,
    image: Schema.NullOr(Schema.String),
  }),
});
export type DesktopCloudSession = typeof DesktopCloudSession.Type;

const SessionResponse = Schema.NullOr(
  Schema.Struct({
    user: Schema.Struct({
      ...DesktopCloudSession.fields.user.fields,
      image: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  }),
);
const JwtResponse = Schema.Struct({ token: Schema.NonEmptyString });
const CallbackToken = Schema.fromJsonString(
  Schema.Struct({ identifier: Schema.NonEmptyString, state: Schema.NonEmptyString }),
);
const decodeCallbackToken = Schema.decodeUnknownOption(CallbackToken);

export class DesktopCloudAuthError extends Schema.TaggedError<DesktopCloudAuthError>()(
  "DesktopCloudAuthError",
  {
    operation: Schema.Literals([
      "read-keychain",
      "get-session",
      "get-jwt",
      "open-browser",
      "exchange-code",
      "not-configured",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `CabriCode Cloud sign-in failed (${this.operation}).`;
  }
}

const isDesktopCloudAuthError = Schema.is(DesktopCloudAuthError);

/** Handles `cabricode://` links. Runs before Electron is ready, so it must not yield. */
export const registerProtocolClient = Effect.fn("desktop.cloudAuth.registerProtocolClient")(
  function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const electronApp = yield* ElectronApp.ElectronApp;
    yield* electronApp.setAsDefaultProtocolClient(
      ElectronProtocol.getDesktopScheme(environment.isDevelopment),
    );
  },
);

/** The one-time code from `cabricode://auth/callback#token=…`, or null for any other link. */
export function readAuthCallback(
  value: string | undefined,
  isDevelopment: boolean,
): { readonly token: string } | null {
  const url = URL.parse(value ?? "");
  if (
    url?.protocol !== `${ElectronProtocol.getDesktopScheme(isDevelopment)}:` ||
    url.host !== "auth" ||
    url.pathname !== "/callback"
  ) {
    return null;
  }
  return { token: new URLSearchParams(url.hash.slice(1)).get("token") ?? "" };
}

export class DesktopCabriCodeAuth extends Context.Service<
  DesktopCabriCodeAuth,
  {
    /** Null only when there is no session; fails when the cloud could not answer. */
    readonly getSession: Effect.Effect<DesktopCloudSession | null, DesktopCloudAuthError>;
    readonly getJwt: Effect.Effect<string | null, DesktopCloudAuthError>;
    readonly signIn: Effect.Effect<void, DesktopCloudAuthError>;
    readonly signOut: Effect.Effect<void>;
    readonly receiveCallback: (callback: { readonly token: string }) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/app/DesktopCabriCodeAuth") {}

interface CloudAuthConfig {
  readonly relayUrl: string;
  /** The web app that serves `/sign-in`. */
  readonly appUrl: string;
}

type KeychainEntry = Pick<
  import("@napi-rs/keyring").AsyncEntry,
  "getPassword" | "setPassword" | "deleteCredential"
>;

// Loading the native binding at startup can prevent the app from opening.
const openSystemKeychain = async (account: string): Promise<KeychainEntry> =>
  new (await import("@napi-rs/keyring")).AsyncEntry(KEYCHAIN_SERVICE, account);

interface PendingSignIn {
  readonly state: string;
  readonly verifier: string;
}

/** @public */
export const make = Effect.fn("DesktopCabriCodeAuth.make")(function* (
  config: CloudAuthConfig | null,
  openKeychain = openSystemKeychain,
) {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronDialog = yield* ElectronDialog.ElectronDialog;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const shell = yield* ElectronShell.ElectronShell;
  const httpClient = yield* HttpClient.HttpClient;

  const scheme = ElectronProtocol.getDesktopScheme(environment.isDevelopment);
  // None until the keychain has been read once.
  const sessionToken = yield* Ref.make(Option.none<string | null>());
  const pendingSignIn = yield* Ref.make<PendingSignIn | null>(null);
  const keychainLock = yield* Semaphore.make(1);

  const keychain = <A>(
    use: (entry: KeychainEntry) => Promise<A>,
  ): Effect.Effect<A, DesktopCloudAuthError> =>
    Effect.tryPromise({
      try: async () => await use(await openKeychain(`${scheme}:${config?.relayUrl ?? ""}`)),
      catch: (cause) => new DesktopCloudAuthError({ operation: "read-keychain", cause }),
    });

  const readToken = keychainLock.withPermits(1)(
    Effect.gen(function* () {
      const known = yield* Ref.get(sessionToken);
      if (Option.isSome(known)) return known.value;
      const stored = yield* keychain((entry) => entry.getPassword()).pipe(
        Effect.map((token) => token ?? null),
        Effect.catch((error) =>
          // Linux may have no Secret Service at all, and then nothing was ever saved. Elsewhere a
          // failed read is not a sign-out, which would drop the account's saved environments.
          environment.platform === "linux"
            ? Effect.logWarning("No system keychain; cloud sign-in lasts until quit", error).pipe(
                Effect.as(null),
              )
            : Effect.fail(error),
        ),
      );
      yield* Ref.set(sessionToken, Option.some(stored));
      return stored;
    }),
  );

  const saveToken = (token: string | null) =>
    keychainLock.withPermits(1)(
      Effect.gen(function* () {
        yield* Ref.set(sessionToken, Option.some(token));
        yield* keychain((entry): Promise<unknown> =>
          token === null ? entry.deleteCredential() : entry.setPassword(token),
        ).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not update the cloud sign-in in the system keychain", error),
          ),
        );
      }),
    );

  const notifySessionChanged = electronWindow.sendAll(CLOUD_AUTH_SESSION_CHANGED_CHANNEL);

  const send = (request: HttpClientRequest.HttpClientRequest) =>
    httpClient
      .execute(request.pipe(HttpClientRequest.acceptJson))
      .pipe(Effect.timeout(REQUEST_TIMEOUT));

  /** An authenticated read: null without a session or when the cloud refuses the stored one. */
  const read = Effect.fn("DesktopCabriCodeAuth.read")(
    function* <A, I>(
      _operation: "get-session" | "get-jwt",
      path: string,
      schema: Schema.Codec<A, I>,
    ) {
      if (config === null) return null;
      const token = yield* readToken;
      if (token === null) return null;
      const response = yield* send(
        HttpClientRequest.get(new URL(`/api/auth${path}`, config.relayUrl)).pipe(
          HttpClientRequest.bearerToken(token),
        ),
      );
      if (response.status === 401) return null;
      return yield* HttpClientResponse.filterStatusOk(response).pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
      );
    },
    (effect, operation) =>
      Effect.mapError(effect, (cause) =>
        isDesktopCloudAuthError(cause) ? cause : new DesktopCloudAuthError({ operation, cause }),
      ),
  );

  const exchange = Effect.fn("DesktopCabriCodeAuth.exchange")(function* (callback: {
    readonly token: string;
  }) {
    const code = decodeCallbackToken(Buffer.from(callback.token, "base64url").toString("utf8"));
    const pending = yield* Ref.get(pendingSignIn);
    if (
      config === null ||
      Option.isNone(code) ||
      pending === null ||
      pending.state !== code.value.state
    ) {
      return yield* new DesktopCloudAuthError({ operation: "exchange-code" });
    }
    yield* Ref.set(pendingSignIn, null);
    const response = yield* send(
      HttpClientRequest.post(new URL("/api/auth/electron/token", config.relayUrl)).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          token: code.value.identifier,
          state: pending.state,
          code_verifier: pending.verifier,
        }),
      ),
    ).pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
    const body = yield* HttpClientResponse.schemaBodyJson(JwtResponse)(response);
    // The bearer plugin's signed form of the same token, accepted under `requireSignature` too.
    yield* saveToken(response.headers["set-auth-token"] ?? body.token);
  });

  return DesktopCabriCodeAuth.of({
    getSession: read("get-session", "/get-session", SessionResponse).pipe(
      Effect.map((session) =>
        session === null
          ? null
          : {
              user: {
                id: session.user.id,
                name: session.user.name,
                email: session.user.email,
                image: session.user.image ?? null,
              },
            },
      ),
      Effect.withSpan("DesktopCabriCodeAuth.getSession"),
    ),
    getJwt: read("get-jwt", "/token", JwtResponse).pipe(
      Effect.map((body) => body?.token ?? null),
      Effect.withSpan("DesktopCabriCodeAuth.getJwt"),
    ),
    signIn: Effect.gen(function* () {
      if (config === null) {
        return yield* new DesktopCloudAuthError({ operation: "not-configured" });
      }
      // A second click opens another tab for the same attempt, so either tab can finish it.
      const pending: PendingSignIn = (yield* Ref.get(pendingSignIn)) ?? {
        state: NodeCrypto.randomBytes(16).toString("base64url"),
        verifier: NodeCrypto.randomBytes(32).toString("base64url"),
      };
      yield* Ref.set(pendingSignIn, pending);
      const url = new URL("/sign-in", config.appUrl);
      url.search = new URLSearchParams({
        client_id: "electron",
        scheme,
        state: pending.state,
        code_challenge: NodeCrypto.createHash("sha256")
          .update(pending.verifier)
          .digest("base64url"),
        code_challenge_method: "S256",
      }).toString();
      if (!(yield* shell.openExternal(url.href))) {
        return yield* new DesktopCloudAuthError({ operation: "open-browser" });
      }
    }).pipe(Effect.withSpan("DesktopCabriCodeAuth.signIn")),
    signOut: Effect.gen(function* () {
      const token = yield* readToken.pipe(Effect.orElseSucceed(() => null));
      yield* saveToken(null);
      yield* notifySessionChanged;
      if (token === null || config === null) return;
      yield* send(
        HttpClientRequest.post(new URL("/api/auth/sign-out", config.relayUrl)).pipe(
          HttpClientRequest.bearerToken(token),
          HttpClientRequest.bodyJsonUnsafe({}),
        ),
      ).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.catch((error) => Effect.logWarning("Could not end the cloud session", error)),
      );
    }).pipe(Effect.withSpan("DesktopCabriCodeAuth.signOut")),
    receiveCallback: Effect.fn("DesktopCabriCodeAuth.receiveCallback")(function* (callback) {
      yield* electronApp.whenReady.pipe(Effect.ignore);
      yield* exchange(callback).pipe(
        Effect.andThen(notifySessionChanged),
        Effect.catch((error) =>
          Effect.logWarning("Could not complete the cloud sign-in", error).pipe(
            Effect.andThen(
              electronDialog.showErrorBox(
                m(msg("Couldn't sign in to CabriCode")),
                m(msg("The sign-in expired or the server didn't answer. Start again in the app.")),
              ),
            ),
          ),
        ),
      );
      const mainWindow = yield* electronWindow.currentMainOrFirst;
      if (Option.isSome(mainWindow)) yield* electronWindow.reveal(mainWindow.value);
    }),
  });
});

export const layer = Layer.effect(
  DesktopCabriCodeAuth,
  Effect.suspend(() => {
    const relayUrl =
      typeof __T3CODE_BUILD_CONNECT_CONFIG__ === "undefined"
        ? undefined
        : __T3CODE_BUILD_CONNECT_CONFIG__?.relayUrl;
    if (!relayUrl) return make(null);
    const appUrl = __T3CODE_BUILD_HOSTED_APP_URL__ || relayUrl;
    // DesktopClerk reads incoming prompt and thread links against it.
    configureHostedAppUrl(appUrl);
    return make({ relayUrl, appUrl });
  }),
);
