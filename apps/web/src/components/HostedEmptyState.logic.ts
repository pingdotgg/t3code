import type { SandboxEnsureResult } from "@t3tools/contracts/sandbox";

export const SANDBOX_SETUP_POLL_INTERVAL_MS = 4_000;

/** The device code the signed-in account approves to link its new cloud workspace. */
export interface SandboxApproval {
  readonly verificationUri: string;
  readonly userCode: string;
}

/**
 * What the home screen shows after one ensure call, and whether to ask again. `result` is null
 * when the call failed. A relay that runs no sandboxes, a failed first call and a ready sandbox
 * all show nothing; a failed poll keeps the card it already shows.
 */
export function nextSandboxSetupStep(
  previous: SandboxApproval | null,
  result: SandboxEnsureResult | null,
): { readonly approval: SandboxApproval | null; readonly pollAgain: boolean } {
  if (result === null) {
    return { approval: previous, pollAgain: previous !== null };
  }
  // The link opens in a new tab, so only a web address is shown.
  if (result.status !== "needs_approval" || !result.verificationUri.startsWith("https://")) {
    return { approval: null, pollAgain: false };
  }
  const unchanged =
    previous?.verificationUri === result.verificationUri && previous.userCode === result.userCode;
  return {
    approval: unchanged
      ? previous
      : { verificationUri: result.verificationUri, userCode: result.userCode },
    pollAgain: true,
  };
}
