import type { CabriCodeSsoProviderSummary } from "@t3tools/contracts/cabricodeCloud";

import { authClient, authProblem } from "./auth";

/**
 * What this tab needs once the provider sends it back. The verifier never leaves the browser before
 * then, so whoever else sees the code in the address cannot use it.
 */
const STARTED_KEY = "cabricode:admin:sso-sign-in";

const toBase64Url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

/** Leaves for the provider by way of `authOrigin`, the only address it returns people to. */
export const startSso = async (
  authOrigin: string,
  { providerId, protocol }: Pick<CabriCodeSsoProviderSummary, "providerId" | "protocol">,
): Promise<void> => {
  const codeVerifier = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codeVerifier));
  window.sessionStorage.setItem(
    STARTED_KEY,
    JSON.stringify({ codeVerifier, page: window.location.href }),
  );
  const returnOrigin = window.location.origin;
  const codeChallenge = toBase64Url(new Uint8Array(digest));
  const [path, query] =
    protocol === "saml"
      ? [`/v1/auth/saml/${providerId}/login`, { adminReturnOrigin: returnOrigin, codeChallenge }]
      : ["/api/auth/admin-sso/start", { providerId, returnOrigin, codeChallenge }];
  const start = new URL(path, authOrigin);
  start.search = new URLSearchParams(query).toString();
  window.location.assign(start);
};

// The cloud's own codes are in `checkSsoUser` (apps/cloud/src/auth/sso.ts), the others are Better Auth's.
const REFUSALS = new Map([
  ["access_denied", "Sign-in was canceled at the provider."],
  ["account_disabled", "Your account on this server is disabled. Ask your administrator."],
  [
    "account_not_linked",
    "An account with this email address already exists and is not connected to that provider. Ask your administrator to connect it.",
  ],
  [
    "email_domain_not_allowed",
    "Your email address may not use this provider. Try another account, or ask your administrator.",
  ],
  [
    "email_not_found",
    "The provider did not share your email address. Ask your administrator to allow it, then try again.",
  ],
  [
    "email_not_verified",
    "The provider has not verified your email address. Verify it there, then try again.",
  ],
  [
    "invitation_required",
    "You have no account on this server yet. Ask your administrator to invite you.",
  ],
  [
    "oauth_provider_not_found",
    "This provider is not available right now. Try again later, or ask your administrator.",
  ],
  ["state_mismatch", "The sign-in took too long. Try again."],
]);
const REFUSED = "The provider's sign-in did not work. Try again, or ask your administrator.";
const NOT_STARTED = "This sign-in was not started in this tab. Try again.";

const exchange = (code: string, codeVerifier: string | undefined) =>
  codeVerifier === undefined
    ? NOT_STARTED
    : authProblem(
        authClient.$fetch("/admin-sso/exchange", { method: "POST", body: { code, codeVerifier } }),
      );

let problem: string | undefined;
/** Why the provider's sign-in that this page came back from did not work. */
export const ssoProblem = () => problem;
export const forgetSsoProblem = () => {
  problem = undefined;
};

/**
 * Ends a sign-in that the provider sent back here, if there is one. Runs before anything reads the
 * address or the session, and once, because the code works once.
 */
export const finishSso = async (): Promise<void> => {
  const returned = new URL(window.location.href).searchParams;
  const code = returned.get("sso_code");
  const refused = returned.get("sso_error");
  if (code === null && refused === null) return;
  const stored = window.sessionStorage.getItem(STARTED_KEY);
  window.sessionStorage.removeItem(STARTED_KEY);
  const started = stored
    ? (JSON.parse(stored) as { readonly codeVerifier: string; readonly page: string })
    : undefined;
  window.history.replaceState(null, "", started?.page ?? "/");
  problem =
    code === null
      ? // Anyone can write this address, so nothing in it is ever shown.
        (REFUSALS.get(returned.get("error") ?? "") ?? REFUSED)
      : await exchange(code, started?.codeVerifier);
};
