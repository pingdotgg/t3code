/**
 * Linear sign-in for the tasks panel: OAuth with PKCE, no client secret, all in the client.
 * Linear redirects the browser to a small relay that holds the code under the random `state`;
 * this window polls the relay, then trades the code and its PKCE verifier for tokens.
 * Tokens stay in this device's storage, so each device signs in once.
 */
import * as Schema from "effect/Schema";

export const LINEAR_CLIENT_ID = "8fc5f016948e1ccea845a017a75784b2";
export const RELAY_ORIGIN = "https://linear-oauth-relay.oddofrancesco000.workers.dev";
const REDIRECT_URI = `${RELAY_ORIGIN}/callback`;
// Linear's API goes through the relay: the desktop app strips the Origin header, so Linear
// answers without the CORS header the app needs to read the response.
const TOKEN_URL = `${RELAY_ORIGIN}/linear/token`;
const STORAGE_KEY = "t3code:linear-tasks:session:v1";
const POLL_INTERVAL_MS = 1500;
const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1000;
/** Refresh this long before Linear says the token expires. */
const EXPIRY_MARGIN_MS = 60 * 1000;

export interface LinearSession {
  readonly accessToken: string;
  readonly refreshToken: string | null;
  /** Epoch ms; null when Linear gave no expiry. */
  readonly expiresAt: number | null;
}

interface TokenResponse {
  readonly access_token: string;
  readonly refresh_token?: string;
  readonly expires_in?: number;
}

export class LinearAuthError extends Schema.TaggedError<LinearAuthError>()("LinearAuthError", {
  detail: Schema.String,
  reason: Schema.Literals(["cancelled", "denied", "timeout", "exchange-failed", "signed-out"]),
}) {
  override get message(): string {
    return this.detail;
  }
}

export const isLinearAuthError = Schema.is(LinearAuthError);

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function randomToken(byteLength: number): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

async function codeChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}

export function readStoredSession(): LinearSession | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LinearSession>;
    return typeof parsed.accessToken === "string"
      ? {
          accessToken: parsed.accessToken,
          refreshToken: parsed.refreshToken ?? null,
          expiresAt: parsed.expiresAt ?? null,
        }
      : null;
  } catch {
    return null;
  }
}

function storeSession(session: LinearSession | null) {
  if (session) localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
  else localStorage.removeItem(STORAGE_KEY);
}

async function requestTokens(body: Record<string, string>): Promise<LinearSession> {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: LINEAR_CLIENT_ID, ...body }),
  });
  if (!response.ok) {
    throw new LinearAuthError({
      detail: "Linear didn't accept the sign-in.",
      reason: "exchange-failed",
    });
  }
  const tokens = (await response.json()) as TokenResponse;
  const session: LinearSession = {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token ?? null,
    expiresAt: tokens.expires_in ? Date.now() + tokens.expires_in * 1000 : null,
  };
  storeSession(session);
  return session;
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new LinearAuthError({ detail: "Sign-in cancelled.", reason: "cancelled" }));
      },
      { once: true },
    );
  });

/**
 * Opens Linear's consent page with `openUrl` and resolves once the user approves it.
 * Aborting `signal` stops waiting.
 */
export async function signInWithLinear(
  openUrl: (url: string) => Promise<void>,
  signal: AbortSignal,
): Promise<LinearSession> {
  const verifier = randomToken(48);
  const state = randomToken(32);
  const authorizeUrl = new URL("https://linear.app/oauth/authorize");
  authorizeUrl.search = new URLSearchParams({
    client_id: LINEAR_CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    response_type: "code",
    scope: "read,write",
    state,
    code_challenge: await codeChallenge(verifier),
    code_challenge_method: "S256",
  }).toString();
  await openUrl(authorizeUrl.toString());

  const deadline = Date.now() + SIGN_IN_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(POLL_INTERVAL_MS, signal);
    const response = await fetch(`${RELAY_ORIGIN}/result?state=${state}`, {
      signal,
      cache: "no-store",
    }).catch(() => null);
    if (!response || response.status !== 200) continue;
    const outcome = (await response.json()) as { code?: string; error?: string };
    if (!outcome.code)
      throw new LinearAuthError({ detail: "Linear sign-in was declined.", reason: "denied" });
    return requestTokens({
      grant_type: "authorization_code",
      code: outcome.code,
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
    });
  }
  throw new LinearAuthError({ detail: "Linear sign-in timed out.", reason: "timeout" });
}

let refreshing: Promise<LinearSession> | null = null;

/** A usable access token, refreshed first when it is about to expire. */
export async function currentSession(options?: { forceRefresh?: boolean }): Promise<LinearSession> {
  const session = readStoredSession();
  if (!session) throw new LinearAuthError({ detail: "Sign in to Linear.", reason: "signed-out" });
  const expiring = session.expiresAt !== null && session.expiresAt - EXPIRY_MARGIN_MS < Date.now();
  if (!options?.forceRefresh && !expiring) return session;
  if (!session.refreshToken) {
    if (!expiring) return session;
    storeSession(null);
    throw new LinearAuthError({ detail: "Sign in to Linear again.", reason: "signed-out" });
  }
  const refreshToken = session.refreshToken;
  refreshing ??= requestTokens({ grant_type: "refresh_token", refresh_token: refreshToken })
    .catch((error: unknown) => {
      storeSession(null);
      throw isLinearAuthError(error)
        ? new LinearAuthError({ detail: "Sign in to Linear again.", reason: "signed-out" })
        : error;
    })
    .finally(() => {
      refreshing = null;
    });
  return refreshing;
}

export async function signOutOfLinear() {
  const session = readStoredSession();
  storeSession(null);
  if (!session) return;
  await fetch(`${RELAY_ORIGIN}/linear/revoke`, {
    method: "POST",
    headers: { authorization: `Bearer ${session.accessToken}` },
  }).catch(() => undefined);
}
