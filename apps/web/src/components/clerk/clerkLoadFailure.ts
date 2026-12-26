import { useClerk } from "@clerk/react";

export function useClerkLoadFailed() {
  return useClerk().status === "error";
}

export function retryClerkLoad() {
  // Clerk never retries a failed script load. managedAuth starts it over when the
  // network returns; for any other failure a cache-bypassing reload is the only recovery.
  const reloadIgnoringCache = window.desktopBridge?.reloadIgnoringCache;
  if (reloadIgnoringCache) {
    void reloadIgnoringCache()
      .then((reloaded) => {
        if (!reloaded) window.location.reload();
      })
      .catch(() => {
        window.location.reload();
      });
    return;
  }
  window.location.reload();
}
