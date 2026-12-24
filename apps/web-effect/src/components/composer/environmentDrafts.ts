import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { clearDraftsOfEnvironment } from "./composerDraftFile.ts";

/**
 * apps/web's clearComposerDraftsEnvironment: a removed machine's thread drafts, its new-thread
 * draft sessions with their drafts, and what they keep beside them go too. Answers which
 * composer keys held them.
 */
export const clearComposerDraftsEnvironment = (
  environmentId: EnvironmentId,
): ((draftKey: string) => boolean) => {
  // A thread's composer key is its `threadKey`, `${environmentId}\u0000${threadId}`.
  const threadPrefix = `${environmentId}\u0000`;
  const sessions = clearDraftsOfEnvironment(environmentId);
  // Pasted keys never reach storage, so a draft holding only them is matched by its key.
  return (draftKey) => draftKey.startsWith(threadPrefix) || sessions.has(draftKey);
};
