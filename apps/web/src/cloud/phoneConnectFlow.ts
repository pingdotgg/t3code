import { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "../rpc/atomRegistry";

export type ConnectPhoneDialogState =
  | null
  | {
      readonly kind: "open";
      readonly requestedEnvironmentId: EnvironmentId | null;
      readonly explicitSelection: boolean;
    }
  | {
      readonly kind: "awaiting-sign-in";
      readonly requestedEnvironmentId: EnvironmentId | null;
      readonly explicitSelection: boolean;
      readonly previousAccountId: string | null;
    };

const PHONE_SIGN_IN_RETURN_STORAGE_KEY = "t3code:phone-connect-return:v1";
const PHONE_SIGN_IN_RETURN_TTL_MS = 15 * 60_000;

interface StoredPhoneSignInReturn {
  readonly requestedEnvironmentId: string | null;
  readonly explicitSelection: boolean;
  readonly previousAccountId: string | null;
  readonly expiresAt: number;
}

function readStoredReturn(): Extract<
  ConnectPhoneDialogState,
  { readonly kind: "awaiting-sign-in" }
> | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(PHONE_SIGN_IN_RETURN_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredPhoneSignInReturn> | null;
    if (
      !parsed ||
      typeof parsed.expiresAt !== "number" ||
      Date.now() > parsed.expiresAt ||
      typeof parsed.explicitSelection !== "boolean"
    ) {
      window.sessionStorage.removeItem(PHONE_SIGN_IN_RETURN_STORAGE_KEY);
      return null;
    }
    return {
      kind: "awaiting-sign-in",
      requestedEnvironmentId:
        typeof parsed.requestedEnvironmentId === "string"
          ? EnvironmentId.make(parsed.requestedEnvironmentId)
          : null,
      explicitSelection: parsed.explicitSelection,
      previousAccountId:
        typeof parsed.previousAccountId === "string" ? parsed.previousAccountId : null,
    };
  } catch {
    return null;
  }
}

function writeStoredReturn(
  state: Extract<ConnectPhoneDialogState, { readonly kind: "awaiting-sign-in" }> | null,
): void {
  if (typeof window === "undefined") return;
  try {
    if (state === null) {
      window.sessionStorage.removeItem(PHONE_SIGN_IN_RETURN_STORAGE_KEY);
      return;
    }
    const payload: StoredPhoneSignInReturn = {
      requestedEnvironmentId: state.requestedEnvironmentId,
      explicitSelection: state.explicitSelection,
      previousAccountId: state.previousAccountId,
      expiresAt: Date.now() + PHONE_SIGN_IN_RETURN_TTL_MS,
    };
    window.sessionStorage.setItem(PHONE_SIGN_IN_RETURN_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Storage can be unavailable in restricted contexts; in-memory state still tracks SPA sign-in.
  }
}

export const connectPhoneDialogAtom = Atom.make<ConnectPhoneDialogState>(readStoredReturn()).pipe(
  Atom.keepAlive,
  Atom.withLabel("phone:connect-dialog"),
);

// Tracks a sign-in attempt owned by phone setup so the general T3 Connect wizard skips it once.
let suppressGeneralOnboardingForSignIn = readStoredReturn() !== null;

/** Opens the unified Connect your phone dialog from Cmd+K, Settings, Welcome, or About. */
export function openConnectPhone(environmentId: EnvironmentId | null = null): void {
  suppressGeneralOnboardingForSignIn = false;
  writeStoredReturn(null);
  appAtomRegistry.set(connectPhoneDialogAtom, {
    kind: "open",
    requestedEnvironmentId: environmentId,
    explicitSelection: environmentId !== null,
  });
}

export function closeConnectPhone(): void {
  suppressGeneralOnboardingForSignIn = false;
  writeStoredReturn(null);
  appAtomRegistry.set(connectPhoneDialogAtom, null);
}

/**
 * Pauses the dialog while Clerk handles sign-in and records an explicit return destination
 * so completing sign-in resumes with the same machine selected instead of opening the general wizard.
 */
export function pauseConnectPhoneForSignIn(input: {
  readonly requestedEnvironmentId: EnvironmentId | null;
  readonly explicitSelection: boolean;
  readonly previousAccountId: string | null;
}): void {
  const next: Extract<ConnectPhoneDialogState, { readonly kind: "awaiting-sign-in" }> = {
    kind: "awaiting-sign-in",
    requestedEnvironmentId: input.requestedEnvironmentId,
    explicitSelection: input.explicitSelection,
    previousAccountId: input.previousAccountId,
  };
  suppressGeneralOnboardingForSignIn = true;
  writeStoredReturn(next);
  appAtomRegistry.set(connectPhoneDialogAtom, next);
}

export function resumeConnectPhoneAfterSignIn(
  pending: Extract<ConnectPhoneDialogState, { readonly kind: "awaiting-sign-in" }>,
): void {
  writeStoredReturn(null);
  appAtomRegistry.set(connectPhoneDialogAtom, {
    kind: "open",
    requestedEnvironmentId: pending.requestedEnvironmentId,
    explicitSelection: pending.explicitSelection,
  });
}

/** Clears a pending phone-setup return when an unrelated sign-in or cancellation happens. */
export function clearPendingPhoneSignInReturn(): void {
  suppressGeneralOnboardingForSignIn = false;
  writeStoredReturn(null);
  const current = appAtomRegistry.get(connectPhoneDialogAtom);
  if (current?.kind === "awaiting-sign-in") {
    appAtomRegistry.set(connectPhoneDialogAtom, null);
  }
}

/**
 * Called when Clerk's sign-in modal closes without signing in (or without switching accounts).
 * Clears the pending return intent and restores setup on the selected computer.
 */
export function cancelPausedConnectPhoneSignIn(currentUserId: string | null): void {
  const current = appAtomRegistry.get(connectPhoneDialogAtom);
  if (current?.kind !== "awaiting-sign-in") {
    return;
  }
  if (currentUserId !== null && currentUserId !== current.previousAccountId) {
    return;
  }
  suppressGeneralOnboardingForSignIn = false;
  writeStoredReturn(null);
  appAtomRegistry.set(connectPhoneDialogAtom, {
    kind: "open",
    requestedEnvironmentId: current.requestedEnvironmentId,
    explicitSelection: current.explicitSelection,
  });
}

/**
 * Called by the general ConnectOnboardingDialog on a fresh sign-in. Returns true once when
 * phone setup owns that sign-in attempt so the general wizard does not open over it.
 */
export function consumePhoneSignInForOnboarding(): boolean {
  const current = appAtomRegistry.get(connectPhoneDialogAtom);
  if (suppressGeneralOnboardingForSignIn || current?.kind === "awaiting-sign-in") {
    suppressGeneralOnboardingForSignIn = false;
    return true;
  }
  return false;
}
