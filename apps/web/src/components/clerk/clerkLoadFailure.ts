import { useClerk } from "@clerk/react";

type ClerkLike = ReturnType<typeof useClerk>;

type RecoverableClerk = {
  readonly loaded?: boolean;
  readonly status?: ClerkLike["status"];
  readonly getEntryChunks?: () => Promise<void>;
};

const recoveriesInFlight = new WeakMap<RecoverableClerk, Promise<boolean>>();

export function useClerkLoadFailed() {
  return useClerk().status === "error";
}

/**
 * Retries a failed Clerk startup load in place (e.g. after macOS Keychain unlocks following a
 * self-signed Nightly update) without reloading the renderer window.
 */
export async function recoverClerkLoadInPlace(clerk: RecoverableClerk): Promise<boolean> {
  if (clerk.loaded) return true;
  if (clerk.status !== "error") return false;
  if (typeof clerk.getEntryChunks !== "function") return false;
  const existing = recoveriesInFlight.get(clerk);
  if (existing !== undefined) return existing;
  const run = Promise.resolve()
    .then(() => clerk.getEntryChunks?.())
    .then(() => clerk.loaded === true)
    .catch(() => false)
    .finally(() => {
      if (recoveriesInFlight.get(clerk) === run) {
        recoveriesInFlight.delete(clerk);
      }
    });
  recoveriesInFlight.set(clerk, run);
  return run;
}

export function subscribeClerkSafeStorageRecovery(
  clerk: RecoverableClerk,
  onSafeStorageAvailable: ((listener: () => void) => () => void) | undefined,
): (() => void) | undefined {
  if (!onSafeStorageAvailable) return undefined;
  return onSafeStorageAvailable(() => {
    if (clerk.status !== "error") return;
    void recoverClerkLoadInPlace(clerk);
  });
}

export function retryClerkLoad() {
  // Clerk caches its failed script load for the life of the page and never
  // retries, so a reload is the only recovery.
  window.location.reload();
}
