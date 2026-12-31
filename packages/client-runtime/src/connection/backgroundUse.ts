import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

const environmentsByWork = new Map<string | symbol, ReadonlySet<EnvironmentId>>();
const listeners = new Set<() => void>();

/**
 * The environments that `work` needs while it runs, even after the user leaves a phone app, such as
 * the one that speaks a reply. Their lost connections come back as if the app were open.
 */
export function setBackgroundUse(
  work: "read-aloud" | "uploads" | "messages" | "issue-links" | symbol,
  environmentIds: ReadonlyArray<EnvironmentId>,
): void {
  if (environmentIds.length > 0) environmentsByWork.set(work, new Set(environmentIds));
  else if (!environmentsByWork.delete(work)) return;
  for (const listener of Array.from(listeners)) listener();
}

export function isUsedInBackground(environmentId: EnvironmentId): boolean {
  return Array.from(environmentsByWork.values()).some((ids) => ids.has(environmentId));
}

export function onBackgroundUseChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
