import type { SandboxEnsureResult } from "@t3tools/contracts/sandbox";

export const SANDBOX_SETUP_POLL_INTERVAL_MS = 4_000;
export const SANDBOX_SETUP_RETRY_INTERVAL_MS = 2_000;
/** How many times the first ensure is tried before setup gives up without showing anything. */
const SANDBOX_SETUP_MAX_INITIAL_ATTEMPTS = 3;

export interface SandboxSetupState {
  /** Whether the "waking your workspace" card shows. */
  readonly starting: boolean;
  /** Calls that failed in a row before the card was shown. */
  readonly initialFailures: number;
}

export const INITIAL_SANDBOX_SETUP_STATE: SandboxSetupState = {
  starting: false,
  initialFailures: 0,
};

const STARTING_STATE: SandboxSetupState = { starting: true, initialFailures: 0 };

/**
 * What the home screen shows after one ensure call, and how long to wait before asking again
 * (`null`: stop). `result` is null when the call failed. A relay that runs no sandboxes and a
 * ready sandbox show nothing. A failed call is tried again: a few times before the card is
 * shown, and for as long as it is.
 */
export function nextSandboxSetupStep(
  previous: SandboxSetupState,
  result: SandboxEnsureResult | null,
): { readonly state: SandboxSetupState; readonly askAgainInMs: number | null } {
  if (result === null) {
    if (previous.starting) {
      return { state: previous, askAgainInMs: SANDBOX_SETUP_POLL_INTERVAL_MS };
    }
    const initialFailures = previous.initialFailures + 1;
    return {
      state: { starting: false, initialFailures },
      askAgainInMs:
        initialFailures < SANDBOX_SETUP_MAX_INITIAL_ATTEMPTS
          ? SANDBOX_SETUP_RETRY_INTERVAL_MS
          : null,
    };
  }
  if (result.status === "starting") {
    return { state: STARTING_STATE, askAgainInMs: SANDBOX_SETUP_POLL_INTERVAL_MS };
  }
  return { state: INITIAL_SANDBOX_SETUP_STATE, askAgainInMs: null };
}
