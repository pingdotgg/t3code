import type { EnvironmentId } from "@t3tools/contracts";

export type FillSecret = (value: string) => boolean;

export const pendingSecretRequests = new Map<string, Set<FillSecret>>();

export function fillPendingSecretRequest(
  environmentId: EnvironmentId,
  threadId: string,
  value: string,
) {
  const requests = pendingSecretRequests.get(`${environmentId}\u0000${threadId}`);
  return requests ? [...requests].reverse().some((fill) => fill(value)) : false;
}
