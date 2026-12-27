import { useCabriCodeAuth } from "../../cloud/cabricodeAuth";

export function useClerkLoadFailed() {
  return useCabriCodeAuth().status === "error";
}

export function retryClerkLoad() {
  // The session is read again when the network returns; for any other failure this is the retry.
  window.location.reload();
}
