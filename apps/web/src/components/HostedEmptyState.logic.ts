import type { SandboxEnsureResult } from "@t3tools/contracts/sandbox";

export const SANDBOX_SETUP_POLL_INTERVAL_MS = 4_000;
export const SANDBOX_SETUP_RETRY_INTERVAL_MS = 2_000;
/** How many times the first ensure is tried before setup gives up without showing anything. */
const SANDBOX_SETUP_MAX_INITIAL_ATTEMPTS = 3;

/** The device code the signed-in account approves to link its new cloud workspace. */
export interface SandboxApproval {
  readonly verificationUri: string;
  readonly userCode: string;
}

/** The card on the home screen. `approval` is null while the workspace starts without a code. */
export interface SandboxSetupCard {
  readonly approval: SandboxApproval | null;
}

export interface SandboxSetupState {
  readonly card: SandboxSetupCard | null;
  /** Calls that failed in a row before any card was shown. */
  readonly initialFailures: number;
}

export const INITIAL_SANDBOX_SETUP_STATE: SandboxSetupState = { card: null, initialFailures: 0 };

const STARTING_CARD: SandboxSetupCard = { approval: null };

/**
 * What the home screen shows after one ensure call, and how long to wait before asking again
 * (`null`: stop). `result` is null when the call failed. A relay that runs no sandboxes and a
 * ready sandbox show nothing. A failed call is tried again: a few times before any card is
 * shown, and for as long as a card is.
 */
export function nextSandboxSetupStep(
  previous: SandboxSetupState,
  result: SandboxEnsureResult | null,
): { readonly state: SandboxSetupState; readonly askAgainInMs: number | null } {
  if (result === null) {
    if (previous.card !== null) {
      return { state: previous, askAgainInMs: SANDBOX_SETUP_POLL_INTERVAL_MS };
    }
    const initialFailures = previous.initialFailures + 1;
    return {
      state: { card: null, initialFailures },
      askAgainInMs:
        initialFailures < SANDBOX_SETUP_MAX_INITIAL_ATTEMPTS
          ? SANDBOX_SETUP_RETRY_INTERVAL_MS
          : null,
    };
  }
  if (result.status === "starting") {
    return {
      state: { card: STARTING_CARD, initialFailures: 0 },
      askAgainInMs: SANDBOX_SETUP_POLL_INTERVAL_MS,
    };
  }
  // The link opens in a new tab, so only a web address is shown.
  if (result.status !== "needs_approval" || !result.verificationUri.startsWith("https://")) {
    return { state: INITIAL_SANDBOX_SETUP_STATE, askAgainInMs: null };
  }
  const shown = previous.card?.approval;
  const unchanged =
    shown?.verificationUri === result.verificationUri && shown.userCode === result.userCode;
  return {
    state: unchanged
      ? previous
      : {
          card: {
            approval: { verificationUri: result.verificationUri, userCode: result.userCode },
          },
          initialFailures: 0,
        },
    askAgainInMs: SANDBOX_SETUP_POLL_INTERVAL_MS,
  };
}
