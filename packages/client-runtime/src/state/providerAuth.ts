import type { ProviderAuthState } from "@t3tools/contracts";

export function isProviderAuthActive(
  auth: ProviderAuthState | null,
): auth is ProviderAuthState & { readonly phase: "starting" | "waiting" | "verifying" } {
  return auth?.phase === "starting" || auth?.phase === "waiting" || auth?.phase === "verifying";
}

export interface ProviderAuthError {
  readonly message: string;
  readonly signedIn: boolean;
  /** The sign-in state the failed request was made from, or that it was a sign-out. */
  readonly from: ProviderAuthState | "signOut" | null;
}

/**
 * Whether an error still belongs to the sign-in on screen. A client that did not start the sign-in
 * gets no flow id, so its error lasts only until the state changes.
 */
export function providerAuthErrorApplies(
  error: ProviderAuthError,
  auth: ProviderAuthState | null,
  signedIn: boolean,
): boolean {
  if (error.signedIn !== signedIn) return false;
  if (error.from === "signOut") return !isProviderAuthActive(auth);
  if (error.from === auth) return true;
  return isProviderAuthActive(auth) && auth.flowId !== null && auth.flowId === error.from?.flowId;
}
