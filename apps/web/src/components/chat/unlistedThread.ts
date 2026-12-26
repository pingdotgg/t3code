import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { createContext, use } from "react";

import { useQuietThreadShell, useThreadIssueLinks } from "../../state/entities";

/**
 * The chat's thread, built from its loaded conversation, when the lists leave it out, as they do an
 * archived one. Null for a listed thread and for a draft.
 */
export const UnlistedThreadContext = createContext<EnvironmentThreadShell | null>(null);

function useUnlistedThread(ref: ScopedThreadRef): EnvironmentThreadShell | null {
  const thread = use(UnlistedThreadContext);
  return thread?.id === ref.threadId && thread.environmentId === ref.environmentId ? thread : null;
}

/** The thread's shell row, or the chat's own copy when the lists leave the thread out. */
export function useChatThreadShell(ref: ScopedThreadRef): EnvironmentThreadShell | null {
  const shell = useQuietThreadShell(ref);
  const unlisted = useUnlistedThread(ref);
  return shell ?? unlisted;
}

/** The thread's linked issues, read as `useChatThreadShell` reads the thread. */
export function useChatThreadIssueLinks(ref: ScopedThreadRef) {
  const links = useThreadIssueLinks(ref);
  return useUnlistedThread(ref)?.issues ?? links;
}
