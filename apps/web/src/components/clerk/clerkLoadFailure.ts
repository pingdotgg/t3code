import { useClerk } from "@clerk/react";

export { retryClerkLoad } from "./retryClerkLoad";

export function useClerkLoadFailed() {
  return useClerk().status === "error";
}
