import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { createContext, use } from "react";

import { useQuietThreadShell, useThreadIssueLinks } from "../../state/entities";

/**
 * The chat's archived thread, built from its loaded conversation: the lists leave an archived
 * thread out for good. Null for any other thread, so nothing re-renders its readers while it runs.
 */
export const ArchivedThreadContext = createContext<EnvironmentThreadShell | null>(null);

function useArchivedThread(ref: ScopedThreadRef): EnvironmentThreadShell | null {
  const thread = use(ArchivedThreadContext);
  return thread?.id === ref.threadId && thread.environmentId === ref.environmentId ? thread : null;
}

/** The thread's shell row, or the chat's own copy of an archived thread. */
export function useChatThreadShell(ref: ScopedThreadRef): EnvironmentThreadShell | null {
  const shell = useQuietThreadShell(ref);
  const archived = useArchivedThread(ref);
  return shell ?? archived;
}

/** The thread's linked issues, read as `useChatThreadShell` reads the thread. */
export function useChatThreadIssueLinks(ref: ScopedThreadRef) {
  const links = useThreadIssueLinks(ref);
  return useArchivedThread(ref)?.issues ?? links;
}
