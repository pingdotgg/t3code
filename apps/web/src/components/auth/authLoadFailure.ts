import { useCloudAuth } from "../../cloud/openConnectAuth";

export function useAuthLoadFailed(): boolean {
  return useCloudAuth().status === "error";
}

export function useRetryAuthLoad(): () => void {
  return useCloudAuth().retryLoad;
}
