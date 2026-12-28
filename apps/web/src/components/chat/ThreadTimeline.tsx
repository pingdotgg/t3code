import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  type RunState,
  rowsEndBehindShell,
} from "@t3tools/client-runtime/state/thread-activity-announcement";
import { type ComponentProps, useLayoutEffect, useState } from "react";
import { useIncrementalTimelineEntries } from "../../hooks/useIncrementalTimelineEntries";
import type { TimelineEntriesInput, TimelineEntry } from "../../session-logic";
import {
  useThreadCatchingUp,
  useThreadNodes,
  useTimelineVisibleTurnItems,
} from "../../state/entities";
import { useEnvironmentConnected } from "../../state/environments";
import {
  peekRememberedThreadTimeline,
  peekRememberedThreadTimelineEndRun,
  rememberReadyThreadTimeline,
  resolveThreadSwitchTimeline,
  timelineHasEphemeralPreviewUrls,
} from "../ChatView.logic";
import { FileLinkOpenerContext } from "../files/fileLinkOpener";
import { openFileLinkFromChat } from "../files/FilePreviewDialog";
import { MessagesTimeline } from "./MessagesTimeline";

/**
 * The timeline with the streamed text. ChatView reads the thread through its quiet
 * atoms, which hold through text deltas; this reads the live turn items, so a
 * reasoning delta re-renders the timeline without re-rendering ChatView. Streamed
 * assistant text reaches only its own row, through useAssistantMessageText.
 */
export function ThreadTimeline({
  threadDetailRef,
  entriesInput,
  draftEntries,
  activeThreadKey,
  syncing,
  detailLoading,
  detailRun,
  shellRun,
  ...timelineProps
}: Omit<ComponentProps<typeof MessagesTimeline>, "timelineEntries" | "oldEndHeld"> & {
  /** Null until the thread's detail may load; see resolveThreadDetailRef. */
  threadDetailRef: ScopedThreadRef | null;
  /** Without the nodes: every tool call replaces them, so the timeline reads them itself. */
  entriesInput: Omit<TimelineEntriesInput, "visibleTurnItems" | "nodes">;
  /** A local draft's optimistic rows; null for a server thread. */
  draftEntries: ReadonlyArray<TimelineEntry> | null;
  activeThreadKey: string | null;
  syncing: boolean;
  detailLoading: boolean;
  /** The latest run of the loaded detail and of the thread shell; see rowsEndBehindShell. */
  detailRun: RunState | null;
  shellRun: RunState | null;
}) {
  const visibleTurnItems = useTimelineVisibleTurnItems(threadDetailRef);
  const nodes = useThreadNodes(threadDetailRef);
  const remembered = peekRememberedThreadTimeline<ReadonlyArray<TimelineEntry>>(activeThreadKey);
  const serverEntries = useIncrementalTimelineEntries(
    activeThreadKey,
    {
      ...entriesInput,
      nodes,
      visibleTurnItems,
    },
    remembered,
  );
  const entries = draftEntries ?? serverEntries;
  const displayedEntries = resolveThreadSwitchTimeline({
    loading: entries.length === 0 && syncing,
    activeThreadKey,
    nextEntries: entries,
    rememberedForActive: remembered,
  });
  // Rows kept from the last visit can end before the thread does. While the stream that brings
  // the rest is on its way they stay out of sight, or the old end paints and then jumps. Once an
  // opening has shown rows it never hides them again: a live shell can lead its detail.
  const catchingUp = useThreadCatchingUp(threadDetailRef);
  const connected = useEnvironmentConnected(threadDetailRef?.environmentId ?? null);
  const rowsRun =
    displayedEntries.length === 0 || draftEntries !== null
      ? null
      : entries.length > 0
        ? detailRun
        : peekRememberedThreadTimelineEndRun(activeThreadKey);
  const oldEndHeld = catchingUp && connected && rowsEndBehindShell(rowsRun, shellRun);
  const [shownThreadKey, setShownThreadKey] = useState<string | null>(null);
  if (displayedEntries.length > 0 && !oldEndHeld && shownThreadKey !== activeThreadKey) {
    setShownThreadKey(activeThreadKey);
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stores the committed ready timeline in the module-level cache used during thread switches
  useLayoutEffect(() => {
    if (detailLoading || entries.length === 0 || timelineHasEphemeralPreviewUrls(entries)) {
      return;
    }
    rememberReadyThreadTimeline({ threadKey: activeThreadKey, entries, endRun: detailRun });
  }, [activeThreadKey, detailLoading, entries, detailRun]);
  return (
    <FileLinkOpenerContext value={openFileLinkFromChat}>
      <MessagesTimeline
        {...timelineProps}
        syncing={syncing}
        timelineEntries={displayedEntries}
        oldEndHeld={oldEndHeld && shownThreadKey !== activeThreadKey}
      />
    </FileLinkOpenerContext>
  );
}
