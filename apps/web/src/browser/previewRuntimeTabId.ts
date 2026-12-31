import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import type { ThreadPreviewState } from "~/previewStateStore";

/** Desktop ids must distinguish environments and server restarts; server tab ids are process-local. */
export function previewRuntimeTabId(
  threadRef: ScopedThreadRef,
  state: Pick<ThreadPreviewState, "serverEpoch" | "adoptedByTabId">,
  tabId: string,
): string {
  return (
    state.adoptedByTabId[tabId]?.runtimeTabId ??
    JSON.stringify([threadRef.environmentId, threadRef.threadId, state.serverEpoch, tabId])
  );
}
