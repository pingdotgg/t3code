import { useClerkInstance } from "./clerkBridge";

export function useClerkLoadFailed() {
  return useClerkInstance()?.status === "error";
}

export function retryClerkLoad() {
  // Clerk caches its failed script load for the life of the page and never
  // retries, so a reload is the only recovery.
  window.location.reload();
}
