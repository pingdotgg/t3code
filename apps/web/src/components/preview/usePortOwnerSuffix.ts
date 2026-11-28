import type { ScopedThreadRef } from "@t3tools/contracts";

import { useThreadShell } from "~/state/entities";

import { portOwnerLabel } from "./portOwnerLabel";
import type { PreviewableServer } from "./useDiscoveredLocalServers";

/** ` · <owner thread>` when another thread's terminal started the server, else "". */
export function usePortOwnerSuffix(threadRef: ScopedThreadRef, server: PreviewableServer): string {
  const ownerRef =
    server.terminal && server.terminal.threadId !== threadRef.threadId
      ? { environmentId: threadRef.environmentId, threadId: server.terminal.threadId }
      : null;
  const ownerShell = useThreadShell(ownerRef);
  const ownerLabel = portOwnerLabel({
    terminal: server.terminal,
    currentThreadId: threadRef.threadId,
    ownerTitle: ownerShell?.title ?? null,
  });
  return ownerLabel ? ` · ${ownerLabel}` : "";
}
