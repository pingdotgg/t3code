import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { clearStoredProjectFileDrafts } from "@t3tools/client-runtime/state/project-file-drafts";

const clearListeners = new Set<(environmentId: EnvironmentId) => void>();

/** Lets the page that holds drafts drop them too. This module cannot import it: the connection layer imports this one. */
export function onEnvironmentFileDraftsCleared(
  listener: (environmentId: EnvironmentId) => void,
): void {
  clearListeners.add(listener);
}

/** Forgets the unsaved text of an environment that was removed. */
export function clearEnvironmentFileDrafts(environmentId: EnvironmentId, storage: Storage): void {
  for (const listener of clearListeners) listener(environmentId);
  clearStoredProjectFileDrafts(storage, environmentId);
}
