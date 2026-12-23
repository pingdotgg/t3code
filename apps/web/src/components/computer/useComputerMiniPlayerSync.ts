import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ComputerControlState } from "@t3tools/contracts/computer";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useEffect } from "react";

import { getClientSettings } from "~/hooks/useSettings";
import { COMPUTER_MINI_PLAYER_SOURCE, usePreviewMiniPlayerStore } from "~/previewMiniPlayerStore";
import { useComputerThreadSummary } from "~/state/computer";

/**
 * The agent holds the computer for this thread. `computer_snapshot` and `computer_app` alone do
 * not claim control, and their `activeThreadId` outlives the turn, so only an agent lease counts.
 */
function isAgentDrivingComputer(control: ComputerControlState | null, threadId: ThreadId): boolean {
  return (
    control !== null &&
    control.controller === "agent" &&
    control.activeThreadId === threadId &&
    !control.pausedByHandoff
  );
}

/** Per thread: the run the floating computer last appeared for, so a dismissal lasts that run. */
const shownForRun = new Map<string, string>();

/**
 * Floats the computer over the thread's chat once per run while its agent drives, and closes
 * that float when the agent lets go. A browser or device already floating keeps its place.
 */
export function useComputerMiniPlayerSync(options: {
  readonly threadRef: ScopedThreadRef | null;
  readonly runId: string | null;
  readonly sheetLayout: boolean;
}): void {
  const { threadRef, runId, sheetLayout } = options;
  const { control } = useComputerThreadSummary(threadRef?.environmentId ?? null);
  const driving = threadRef !== null && isAgentDrivingComputer(control, threadRef.threadId);
  const runKey = runId ?? "";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Follows the server's computer control lease into the floating player store.
  useEffect(() => {
    if (!threadRef) return;
    const threadKey = scopedThreadKey(threadRef);
    const store = usePreviewMiniPlayerStore.getState();
    const floating = store.byThreadKey[threadKey]?.source;
    if (!driving) {
      if (!shownForRun.has(threadKey)) return;
      shownForRun.delete(threadKey);
      if (floating?.kind === "computer") store.close(threadRef);
      return;
    }
    if (sheetLayout || shownForRun.get(threadKey) === runKey) return;
    shownForRun.set(threadKey, runKey);
    if (!getClientSettings().browserAutoShowFloatingPreview) return;
    if (floating && floating.kind !== "computer") return;
    store.open(threadRef, COMPUTER_MINI_PLAYER_SOURCE);
  }, [driving, runKey, sheetLayout, threadRef]);
}
