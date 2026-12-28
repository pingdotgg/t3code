import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  type RunState,
  rowsEndBehindShell,
} from "@t3tools/client-runtime/state/thread-activity-announcement";
import { deriveRowsEnd } from "@t3tools/client-runtime/state/thread-execution";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { type ComponentProps, useLayoutEffect } from "react";
import { useIncrementalTimelineEntries } from "../../hooks/useIncrementalTimelineEntries";
import type { TimelineEntriesInput, TimelineEntry } from "../../session-logic";
import {
  useThreadCatchingUp,
  useThreadNodes,
  useThreadStructureValue,
  useTimelineVisibleTurnItems,
} from "../../state/entities";
import { useEnvironmentConnected } from "../../state/environments";
import {
  peekRememberedThreadTimeline,
  peekRememberedThreadTimelineEnd,
  rememberReadyThreadTimeline,
  resolveThreadSwitchTimeline,
  timelineHasEphemeralPreviewUrls,
} from "../ChatView.logic";
import { FileLinkOpenerContext } from "../files/fileLinkOpener";
import { openFileLinkFromChat } from "../files/FilePreviewDialog";
import { MessagesTimeline } from "./MessagesTimeline";

const selectRowsEnd = (structure: ThreadStructure | null) =>
  structure === null ? null : deriveRowsEnd(structure);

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
  shellRun,
  shellWorking,
  ...timelineProps
}: Omit<ComponentProps<typeof MessagesTimeline>, "timelineEntries" | "rowsBehindShell"> & {
  /** Null until the thread's detail may load; see resolveThreadDetailRef. */
  threadDetailRef: ScopedThreadRef | null;
  /** Without the nodes: every tool call replaces them, so the timeline reads them itself. */
  entriesInput: Omit<TimelineEntriesInput, "visibleTurnItems" | "nodes">;
  /** A local draft's optimistic rows; null for a server thread. */
  draftEntries: ReadonlyArray<TimelineEntry> | null;
  activeThreadKey: string | null;
  syncing: boolean;
  detailLoading: boolean;
  /** The thread shell's latest run, and whether a run of it is working; see RowsEnd. */
  shellRun: RunState | null;
  shellWorking: boolean;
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
  // the rest is on its way, MessagesTimeline keeps them out of sight: painting them shows the
  // old end, then jumps. The structure is read only while that is being judged.
  const catchingUp = useThreadCatchingUp(threadDetailRef);
  const connected = useEnvironmentConnected(threadDetailRef?.environmentId ?? null);
  const judging = catchingUp && connected && draftEntries === null && displayedEntries.length > 0;
  const fromDetail = entries.length > 0;
  const detailEnd = useThreadStructureValue(
    judging && fromDetail ? threadDetailRef : null,
    selectRowsEnd,
  );
  const rememberedEnd = peekRememberedThreadTimelineEnd(activeThreadKey);
  const rowsBehindShell =
    judging &&
    (fromDetail
      ? detailEnd !== null && rowsEndBehindShell(detailEnd, shellRun)
      : rememberedEnd !== undefined && rowsEndBehindShell(rememberedEnd, shellRun));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stores the committed ready timeline in the module-level cache used during thread switches
  useLayoutEffect(() => {
    if (detailLoading || entries.length === 0 || timelineHasEphemeralPreviewUrls(entries)) {
      return;
    }
    rememberReadyThreadTimeline({
      threadKey: activeThreadKey,
      entries,
      end: catchingUp ? undefined : { run: shellRun, working: shellWorking },
    });
  }, [activeThreadKey, detailLoading, entries, catchingUp, shellRun, shellWorking]);
  return (
    <FileLinkOpenerContext value={openFileLinkFromChat}>
      <MessagesTimeline
        {...timelineProps}
        syncing={syncing}
        timelineEntries={displayedEntries}
        rowsBehindShell={rowsBehindShell}
      />
    </FileLinkOpenerContext>
  );
}
