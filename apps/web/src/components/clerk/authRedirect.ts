import { buildNativeSignInCallbackUrl } from "@t3tools/client-runtime/state/cabricodeAccount";
import { readHashParams } from "@t3tools/shared/remote";

const SIGN_IN_PATH = "/sign-in";
const RETURN_PARAM = "return";

/** The page to come back to travels in the hash: it can carry a one-time code of its own. */
export function signInPageHref(returnTo: string): string {
  return `${SIGN_IN_PATH}#${new URLSearchParams({ [RETURN_PARAM]: returnTo }).toString()}`;
}

/** Where to go after signing in. Anything but another page of this app goes home. */
export function readSignInReturnHref(page: URL): string {
  const target = URL.parse(readHashParams(page).get(RETURN_PARAM) ?? "", page);
  return target?.origin === page.origin && target.pathname !== SIGN_IN_PATH ? target.href : "/";
}

/** This page as it was opened, without what a provider's round trip adds. An OAuth request signs the rest. */
export function withoutProviderParams(page: URL): URL {
  const url = new URL(page);
  for (const name of ["provider", "error", "error_description"]) url.searchParams.delete(name);
  // Never sent to the cloud: the return page in it can carry a one-time code.
  url.hash = "";
  return url;
}

export interface DesktopSignInRequest {
  /** What the cloud binds its one-time code to. */
  readonly query: {
    readonly client_id: "electron";
    readonly state: string;
    readonly code_challenge: string;
  };
  readonly scheme: string;
}

// Only the desktop and mobile apps' own schemes, so the code cannot be sent to another app.
const NATIVE_SCHEMES = new Set(["cabricode", "cabricode-dev", "cabricode-preview"]);

/** The desktop or mobile app's request when it opened this sign-in page, or null. */
export function readDesktopSignInRequest(page: URL): DesktopSignInRequest | null {
  const params = page.searchParams;
  const state = params.get("state");
  const challenge = params.get("code_challenge");
  const scheme = params.get("scheme") ?? "";
  if (
    params.get("client_id") !== "electron" ||
    !state ||
    !challenge ||
    !NATIVE_SCHEMES.has(scheme)
  ) {
    return null;
  }
  return { query: { client_id: "electron", state, code_challenge: challenge }, scheme };
}

export const desktopSignInCallbackUrl = (request: DesktopSignInRequest, code: string): string =>
  buildNativeSignInCallbackUrl({ scheme: request.scheme, code, state: request.query.state });

/** The cloud's sign-in with a SAML provider, which sends the browser back to `page` of this app. */
export function samlSignInUrl(relayUrl: string, providerId: string, page: URL): string {
  const url = new URL(`/v1/auth/saml/${encodeURIComponent(providerId)}/login`, relayUrl);
  url.search = new URLSearchParams({
    returnTo: page.searchParams.has("sig") ? resumeOAuthUrl(relayUrl, page) : page.href,
    errorReturnTo: page.href,
  }).toString();
  return url.href;
}

/** The OAuth request that opened this page, asked again now that there is a session. */
function resumeOAuthUrl(relayUrl: string, page: URL): string {
  const url = new URL("/api/auth/oauth2/authorize", relayUrl);
  for (const [name, value] of page.searchParams) {
    // What the cloud signed it with. It checks the request itself once more.
    if (name === "sig" || name === "exp" || name.startsWith("ba_")) continue;
    // Asking for a sign-in again would come back here forever.
    const kept = name === "prompt" ? value.replace(/\blogin\b/, "").trim() : value;
    if (kept || name !== "prompt") url.searchParams.append(name, kept);
  }
  return url.href;
}
