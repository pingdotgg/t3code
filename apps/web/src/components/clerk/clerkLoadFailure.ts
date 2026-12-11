import { useClerkInstance } from "./clerkBridge";
import { retryFailedElectronClerkShell, useElectronClerkShellFailed } from "./DeferredElectronAuth";

export function useClerkLoadFailed() {
  const shellFailed = useElectronClerkShellFailed();
  const clerkStatus = useClerkInstance()?.status;
  return shellFailed || clerkStatus === "error";
}

export function retryClerkLoad() {
  if (retryFailedElectronClerkShell()) return;
  // Clerk caches its failed script load for the life of the page and never
  // retries, so a reload is the only recovery.
  window.location.reload();
}
