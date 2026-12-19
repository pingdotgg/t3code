import type { EnvironmentId } from "@t3tools/contracts";

export type FillSecret = (value: string) => boolean;

const pendingRequests = new Map<string, Set<FillSecret>>();

export function registerPendingSecretRequest(
  environmentId: EnvironmentId,
  threadId: string,
  fill: FillSecret,
): () => void {
  const requestKey = `${environmentId}\u0000${threadId}`;
  const requests = pendingRequests.get(requestKey) ?? new Set<FillSecret>();
  pendingRequests.set(requestKey, requests.add(fill));
  return () => {
    requests.delete(fill);
    if (!requests.size) pendingRequests.delete(requestKey);
  };
}

export function fillPendingSecretRequest(
  environmentId: EnvironmentId,
  threadId: string,
  value: string,
): boolean {
  const requests = pendingRequests.get(`${environmentId}\u0000${threadId}`);
  return requests ? [...requests].reverse().some((fill) => fill(value)) : false;
}
