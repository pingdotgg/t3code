import type { ProviderAuthState } from "@t3tools/contracts/providerSetup";

export function isProviderAuthActive(
  auth: ProviderAuthState | null,
): auth is ProviderAuthState & { readonly phase: "starting" | "waiting" | "verifying" } {
  return auth?.phase === "starting" || auth?.phase === "waiting" || auth?.phase === "verifying";
}

export interface ProviderAuthError {
  readonly message: string;
  readonly signedIn: boolean;
  /** The sign-in state the failed request was made from. */
  readonly from: ProviderAuthState | null;
}

/**
 * Whether an error still belongs to the sign-in on screen. A client that did not start the sign-in
 * gets no flow id, so its error lasts only until the state changes. A failed sign-out changes the
 * state too, and that state carries its own message.
 */
export function providerAuthErrorApplies(
  error: ProviderAuthError,
  auth: ProviderAuthState | null,
  signedIn: boolean,
): boolean {
  if (error.signedIn !== signedIn) return false;
  if (error.from === auth) return true;
  return isProviderAuthActive(auth) && auth.flowId !== null && auth.flowId === error.from?.flowId;
}
