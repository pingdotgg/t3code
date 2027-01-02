import {
  markedTextEnglish,
  type MarkedText,
  thrownErrorMessage,
} from "@t3tools/client-runtime/errors";
import type { AuthBrowserSessionResult, AuthSessionState } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  EnvironmentHttpCommonError,
  type EnvironmentHttpCommonError as EnvironmentHttpCommonErrorType,
} from "@t3tools/contracts/environmentHttp";
import { PRIMARY_LOCAL_ENVIRONMENT_ID } from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpClientError from "effect/http/HttpClientError";

import {
  getPairingTokenFromUrl,
  stripPairingTokenFromUrl as stripPairingTokenUrl,
} from "@t3tools/shared/remote";

import { PrimaryEnvironmentHttpClient } from "./httpClient";
import { readDesktopPrimaryBearerToken } from "./desktopAuth";
import { runPrimaryHttp } from "../../lib/runtime";
import { getMessages, msg } from "gt-react";

const PrimaryEnvironmentRequestOperation = Schema.Literals([
  "fetch-session-state",
  "exchange-bootstrap-credential",
  "fetch-environment-descriptor",
  "create-pairing-credential",
  "list-pairing-links",
  "revoke-pairing-link",
  "list-client-sessions",
  "revoke-client-session",
  "revoke-other-client-sessions",
]);
type PrimaryEnvironmentRequestOperation = typeof PrimaryEnvironmentRequestOperation.Type;

export class PrimaryEnvironmentRequestError extends Schema.TaggedError<PrimaryEnvironmentRequestError>()(
  "PrimaryEnvironmentRequestError",
  {
    operation: PrimaryEnvironmentRequestOperation,
    status: Schema.Number,
    pairingLinkId: Schema.optional(Schema.String),
    sessionId: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  static fromCause(input: {
    readonly operation: PrimaryEnvironmentRequestOperation;
    readonly cause: unknown;
    readonly pairingLinkId?: string;
    readonly sessionId?: string;
  }): PrimaryEnvironmentRequestError {
    const status = readHttpApiStatus(input.cause) ?? 500;
    return new PrimaryEnvironmentRequestError({
      operation: input.operation,
      status,
      ...(input.pairingLinkId !== undefined ? { pairingLinkId: input.pairingLinkId } : {}),
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      cause: input.cause,
    });
  }

  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg`Primary environment request failed during ${{ operation: this.operation }} (HTTP ${{ status: this.status }}).`,
    ];
  }
}

const isPrimaryEnvironmentRequestError = Schema.is(PrimaryEnvironmentRequestError);

export class PrimaryEnvironmentPairingCredentialRejectedError extends Schema.TaggedError<PrimaryEnvironmentPairingCredentialRejectedError>()(
  "PrimaryEnvironmentPairingCredentialRejectedError",
  {
    providedLength: Schema.Number,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg("Invalid pairing token. Check the token and try again.")];
  }
}

export class PrimaryEnvironmentAuthSessionTimeoutError extends Schema.TaggedError<PrimaryEnvironmentAuthSessionTimeoutError>()(
  "PrimaryEnvironmentAuthSessionTimeoutError",
  {
    timeoutMs: Schema.Number,
    elapsedMs: Schema.Number,
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg("Timed out waiting for authenticated session after bootstrap.")];
  }
}

export class PrimaryEnvironmentPairingCredentialRequiredError extends Schema.TaggedError<PrimaryEnvironmentPairingCredentialRequiredError>()(
  "PrimaryEnvironmentPairingCredentialRequiredError",
  {
    providedLength: Schema.Number,
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg("Enter a pairing token to continue.")];
  }
}

const isEnvironmentHttpCommonError = Schema.is(EnvironmentHttpCommonError);

type ServerAuthGateState =
  | { status: "authenticated" }
  | {
      status: "requires-auth";
      auth: AuthSessionState["auth"];
      errorMessage?: string;
    };

let bootstrapPromise: Promise<ServerAuthGateState> | null = null;
let resolvedAuthenticatedGateState: ServerAuthGateState | null = null;
let linkGate: {
  credential: string | null;
  readonly result: Promise<ServerAuthGateState>;
} | null = null;
const AUTH_SESSION_ESTABLISH_TIMEOUT_MS = 2_000;
const AUTH_SESSION_ESTABLISH_STEP_MS = 100;

const EARLY_START_ABANDONED_KEY = "t3code:early-start-abandoned";
const noEarlyStart = () => ({
  /** The local server, registered before it answered. */
  environmentId: null as EnvironmentId | null,
  /** The app is on screen ahead of the auth check. */
  opened: false,
  /** Settles once the auth check passes. The early connection waits for it. */
  accepted: Promise.withResolvers<void>(),
});

/** What the connection layer and the auth gate share when the desktop app opens early. */
export let earlyStart = noEarlyStart();

export function peekPairingTokenFromUrl(): string | null {
  return getPairingTokenFromUrl(new URL(window.location.href));
}

export function stripPairingTokenFromUrl() {
  const url = new URL(window.location.href);
  const next = stripPairingTokenUrl(url);
  if (next.toString() === url.toString()) {
    return;
  }
  window.history.replaceState(window.history.state, document.title, next.toString());
}

export function takePairingTokenFromUrl(): string | null {
  const token = peekPairingTokenFromUrl();
  if (!token) {
    return null;
  }
  stripPairingTokenFromUrl();
  return token;
}

function getDesktopBootstrapCredential(): string | null {
  // DesktopBackendConfiguration gives primary and WSL the same bootstrap token.
  const bootstraps = window.desktopBridge?.getLocalEnvironmentBootstraps() ?? [];
  const primary = bootstraps.find((entry) => entry.id === PRIMARY_LOCAL_ENVIRONMENT_ID);
  return typeof primary?.bootstrapToken === "string" && primary.bootstrapToken.length > 0
    ? primary.bootstrapToken
    : null;
}

/** Asks once. Another device can revoke the desktop app's session; then the app signs in again. */
export const requestSessionStateEffect = Effect.gen(function* () {
  const client = yield* PrimaryEnvironmentHttpClient;
  const request = client.auth.session({ headers: {} });
  // Read first, so a token another caller has since replaced is not dropped too. The requests
  // read it themselves and report why it can't be loaded.
  const token = yield* Effect.promise(() => readDesktopPrimaryBearerToken().catch(() => null));
  const session = yield* request;
  if (session.authenticated || !token) return session;
  yield* Effect.promise(
    () =>
      window.desktopBridge?.getLocalEnvironmentBearerToken(token).catch(() => null) ??
      Promise.resolve(null),
  );
  return yield* request;
});

async function requestSessionState(): Promise<AuthSessionState> {
  return runPrimaryHttp(requestSessionStateEffect);
}

export async function fetchSessionState(): Promise<AuthSessionState> {
  return retryTransientBootstrap(async () => {
    try {
      return await requestSessionState();
    } catch (error) {
      throw PrimaryEnvironmentRequestError.fromCause({
        operation: "fetch-session-state",
        cause: error,
      });
    }
  });
}

function readHttpApiStatus(error: unknown): number | null {
  if (isEnvironmentHttpCommonError(error)) {
    return readEnvironmentHttpErrorStatus(error);
  }
  return HttpClientError.isHttpClientError(error) && error.response !== undefined
    ? error.response.status
    : null;
}

function readEnvironmentHttpErrorStatus(error: EnvironmentHttpCommonErrorType): number {
  switch (error._tag) {
    case "EnvironmentRequestInvalidError":
      return 400;
    case "EnvironmentAuthInvalidError":
      return 401;
    case "EnvironmentScopeRequiredError":
    case "EnvironmentOperationForbiddenError":
    case "EnvironmentConnectApprovalPendingError":
      return 403;
    case "EnvironmentResourceNotFoundError":
      return 404;
    case "EnvironmentInternalError":
      return 500;
  }
}

async function exchangeBootstrapCredential(credential: string): Promise<AuthBrowserSessionResult> {
  return retryTransientBootstrap(async () => {
    try {
      return await runPrimaryHttp(
        PrimaryEnvironmentHttpClient.pipe(
          Effect.flatMap((client) => client.auth.browserSession({ payload: { credential } })),
        ),
      );
    } catch (error) {
      if (
        isEnvironmentHttpCommonError(error) &&
        error._tag === "EnvironmentAuthInvalidError" &&
        error.reason === "invalid_credential"
      ) {
        throw new PrimaryEnvironmentPairingCredentialRejectedError({
          providedLength: credential.length,
          cause: error,
        });
      }
      throw PrimaryEnvironmentRequestError.fromCause({
        operation: "exchange-bootstrap-credential",
        cause: error,
      });
    }
  });
}

async function waitForAuthenticatedSessionAfterBootstrap(): Promise<AuthSessionState> {
  const startedAt = Date.now();

  while (true) {
    const session = await fetchSessionState();
    if (session.authenticated) {
      return session;
    }

    const elapsedMs = Date.now() - startedAt;
    if (elapsedMs >= AUTH_SESSION_ESTABLISH_TIMEOUT_MS) {
      throw new PrimaryEnvironmentAuthSessionTimeoutError({
        timeoutMs: AUTH_SESSION_ESTABLISH_TIMEOUT_MS,
        elapsedMs,
      });
    }

    await waitForBootstrapRetry(AUTH_SESSION_ESTABLISH_STEP_MS);
  }
}

const TRANSIENT_BOOTSTRAP_STATUS_CODES = new Set([502, 503, 504]);
const BOOTSTRAP_RETRY_TIMEOUT_MS = 15_000;
const BOOTSTRAP_RETRY_STEP_MS = 500;

async function retryTransientBootstrap<T>(operation: () => Promise<T>): Promise<T> {
  const startedAt = Date.now();
  while (true) {
    try {
      return await operation();
    } catch (error) {
      if (!isTransientBootstrapError(error)) {
        throw error;
      }

      if (Date.now() - startedAt >= BOOTSTRAP_RETRY_TIMEOUT_MS) {
        throw error;
      }

      await waitForBootstrapRetry(BOOTSTRAP_RETRY_STEP_MS);
    }
  }
}

function waitForBootstrapRetry(delayMs: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, delayMs);
  });
}

function isTransientBootstrapError(error: unknown): boolean {
  if (isPrimaryEnvironmentRequestError(error)) {
    return TRANSIENT_BOOTSTRAP_STATUS_CODES.has(error.status) || isTransportError(error.cause);
  }

  if (error instanceof TypeError) {
    return true;
  }

  return error instanceof DOMException && error.name === "AbortError";
}

function isTransportError(error: unknown): boolean {
  return HttpClientError.isHttpClientError(error) && error.reason._tag === "TransportError";
}

async function bootstrapServerAuth(urlCredential: string | null): Promise<ServerAuthGateState> {
  const currentSession = await fetchSessionState();
  if (currentSession.authenticated && !urlCredential) {
    return { status: "authenticated" };
  }

  const bootstrapCredential = urlCredential ?? getDesktopBootstrapCredential();
  if (!bootstrapCredential) {
    return {
      status: "requires-auth",
      auth: currentSession.auth,
    };
  }

  try {
    await exchangeBootstrapCredential(bootstrapCredential);
    await waitForAuthenticatedSessionAfterBootstrap();
    return { status: "authenticated" };
  } catch (error) {
    return authenticationFailure(currentSession.auth, error);
  }
}

async function authenticationFailure(
  auth: AuthSessionState["auth"],
  error: unknown,
): Promise<ServerAuthGateState> {
  const m = await getMessages();
  return {
    status: "requires-auth",
    auth,
    errorMessage: thrownErrorMessage(error, m) ?? m(msg("Authentication failed.")),
  };
}

export async function submitServerAuthCredential(credential: string): Promise<void> {
  const trimmedCredential = credential.trim();
  if (!trimmedCredential) {
    throw new PrimaryEnvironmentPairingCredentialRequiredError({
      providedLength: credential.length,
    });
  }

  resolvedAuthenticatedGateState = null;
  await exchangeBootstrapCredential(trimmedCredential).finally(() => {
    if (peekPairingTokenFromUrl() === trimmedCredential) stripPairingTokenFromUrl();
  });
  await waitForAuthenticatedSessionAfterBootstrap();
  resolvedAuthenticatedGateState = { status: "authenticated" };
  earlyStart.accepted.resolve();
  bootstrapPromise = null;
  linkGate = null;
}

async function resolvePairingGate(credential: string): Promise<ServerAuthGateState> {
  const { authenticated, auth } = await fetchSessionState();
  // An existing connection must reload with its replacement cookie through the pairing page.
  if (authenticated) return { status: "requires-auth", auth };

  try {
    await submitServerAuthCredential(credential);
    return { status: "authenticated" };
  } catch (error) {
    return authenticationFailure(auth, error);
  }
}

async function resolveLinkGate(credential: string): Promise<ServerAuthGateState> {
  if (linkGate?.credential === credential) return linkGate.result;
  const result = resolvePairingGate(credential);
  linkGate = { credential, result };
  try {
    return await result;
  } catch (error) {
    if (linkGate?.result === result) linkGate = null;
    throw error;
  }
}

export async function resolveInitialServerAuthGateState(): Promise<ServerAuthGateState> {
  if (window.location.pathname.replace(/\/+$/, "") !== "/pair") {
    linkGate = null;
  } else {
    const credential = peekPairingTokenFromUrl();
    if (credential) return resolveLinkGate(credential);
    // Removing the token synchronously reloads the gate. That load needs the same result,
    // including a verification error after the server has consumed the code.
    if (linkGate) {
      linkGate.credential = null;
      return linkGate.result;
    }
  }

  const urlCredential = takePairingTokenFromUrl();
  const previousPromise = bootstrapPromise;
  if (urlCredential) {
    resolvedAuthenticatedGateState = null;
  } else {
    if (previousPromise) {
      return previousPromise;
    }

    if (resolvedAuthenticatedGateState?.status === "authenticated") {
      return resolvedAuthenticatedGateState;
    }
  }

  const nextPromise = previousPromise
    ? previousPromise
        .catch(() => undefined)
        .then(() => {
          resolvedAuthenticatedGateState = null;
          return bootstrapServerAuth(urlCredential);
        })
    : bootstrapServerAuth(urlCredential);
  bootstrapPromise = nextPromise;
  return nextPromise
    .then((result) => {
      if (bootstrapPromise === nextPromise && result.status === "authenticated") {
        resolvedAuthenticatedGateState = result;
      }
      if (result.status === "authenticated") earlyStart.accepted.resolve();
      return result;
    })
    .finally(() => {
      if (bootstrapPromise === nextPromise) {
        bootstrapPromise = null;
      }
    });
}

/** Only a fresh desktop window may open early: it starts on the home page with no address. */
export function mayStartEarly(): boolean {
  return (
    typeof window !== "undefined" &&
    window.desktopBridge?.getHostEnvironmentId !== undefined &&
    window.location.hash === "" &&
    window.location.search === "" &&
    window.sessionStorage.getItem(EARLY_START_ABANDONED_KEY) === null
  );
}

/** Discards all this page holds in memory and starts again the usual way. */
export function abandonEarlyStart(): void {
  window.sessionStorage.setItem(EARLY_START_ABANDONED_KEY, "1");
  window.location.reload();
}

/**
 * The root route's auth gate. On an early start it answers "authenticated" once
 * `savedWorkspaceReady` resolves true. The check goes on behind it and releases the connection,
 * or abandons the page when it does not authenticate.
 */
export async function resolveServerAuthGateState(
  savedWorkspaceReady: () => Promise<boolean>,
): Promise<ServerAuthGateState> {
  if (earlyStart.opened) return { status: "authenticated" };
  const check = resolveInitialServerAuthGateState();
  if (!mayStartEarly()) return check;
  const answered = check.then(
    () => false,
    () => false,
  );
  if (!(await Promise.race([answered, savedWorkspaceReady().catch(() => false)]))) {
    return check;
  }
  earlyStart.opened = true;
  check.then((state) => {
    if (state.status !== "authenticated") abandonEarlyStart();
  }, abandonEarlyStart);
  return { status: "authenticated" };
}

export function __resetServerAuthBootstrapForTests() {
  linkGate = null;
  earlyStart = noEarlyStart();
  bootstrapPromise = null;
  resolvedAuthenticatedGateState = null;
}
