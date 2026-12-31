import {
  type LeadCounts,
  leadStatus,
  selectLeadConversation,
} from "@t3tools/client-runtime/state/lead";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadLead } from "@t3tools/contracts/orchestrationV2";
import { useMessages } from "gt-react";
import { type ComponentProps, useLayoutEffect } from "react";
import { useIncrementalTimelineEntries } from "../../hooks/useIncrementalTimelineEntries";
import type { TimelineEntriesInput, TimelineEntry } from "../../session-logic";
import { useThreadNodes, useTimelineVisibleTurnItems } from "../../state/entities";
import {
  peekRememberedThreadTimeline,
  rememberReadyThreadTimeline,
  resolveThreadSwitchTimeline,
  timelineHasEphemeralPreviewUrls,
} from "../ChatView.logic";
import { LeadStatusLine } from "./LeadStatusLine";
import { FileLinkOpenerContext } from "../files/fileLinkOpener";
import { openFileLinkFromChat } from "../files/FilePreviewDialog";
import { MessagesTimeline } from "./MessagesTimeline";
import { LeadTimelineContext } from "./TimelineRowParts";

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
  lead,
  leadWorking,
  leadCounts,
  onShowLeadActivity,
  ...timelineProps
}: Omit<ComponentProps<typeof MessagesTimeline>, "timelineEntries"> & {
  /** Null until the thread's detail may load; see resolveThreadDetailRef. */
  threadDetailRef: ScopedThreadRef | null;
  /** Without the nodes: every tool call replaces them, so the timeline reads them itself. */
  entriesInput: Omit<TimelineEntriesInput, "visibleTurnItems" | "nodes">;
  /** A local draft's optimistic rows; null for a server thread. */
  draftEntries: ReadonlyArray<TimelineEntry> | null;
  activeThreadKey: string | null;
  syncing: boolean;
  detailLoading: boolean;
  /** Set while the thread is a lead whose work stays hidden. */
  lead: ThreadLead | null;
  leadWorking: boolean;
  leadCounts: LeadCounts;
  onShowLeadActivity: () => void;
}) {
  const m = useMessages();
  const allTurnItems = useTimelineVisibleTurnItems(threadDetailRef);
  const visibleTurnItems = selectLeadConversation(allTurnItems, lead);
  const status =
    lead === null || detailLoading
      ? null
      : leadStatus(
          {
            rows: allTurnItems,
            shown: visibleTurnItems,
            sending: entriesInput.optimisticMessages.length > 0 && leadWorking,
            working: leadWorking,
            counts: leadCounts,
          },
          m,
        );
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stores the committed ready timeline in the module-level cache used during thread switches
  useLayoutEffect(() => {
    if (detailLoading || entries.length === 0 || timelineHasEphemeralPreviewUrls(entries)) {
      return;
    }
    rememberReadyThreadTimeline({ threadKey: activeThreadKey, entries });
  }, [activeThreadKey, detailLoading, entries]);
  return (
    <FileLinkOpenerContext value={openFileLinkFromChat}>
      <LeadTimelineContext value={lead !== null}>
        <MessagesTimeline
          {...timelineProps}
          {...(status !== null
            ? {
                footer: (
                  <>
                    <LeadStatusLine status={status} onShowActivity={onShowLeadActivity} />
                    {timelineProps.footer}
                  </>
                ),
              }
            : {})}
          syncing={syncing}
          timelineEntries={displayedEntries}
        />
      </LeadTimelineContext>
    </FileLinkOpenerContext>
  );
}
