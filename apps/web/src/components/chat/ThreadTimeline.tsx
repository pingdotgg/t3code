import { useAtomValue } from "@effect/atom-react";
import {
  type CaptainCounts,
  captainCountsBesideRequests,
  captainStatus,
  isCaptainsOwn,
  selectCaptainConversation,
} from "@t3tools/client-runtime/state/captain";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadCaptain } from "@t3tools/contracts/orchestrationV2";
import * as Atom from "effect/reactivity/Atom";
import { useGT, useMessages } from "gt-react";
import { type ComponentProps, useLayoutEffect } from "react";
import { useIncrementalTimelineEntries } from "../../hooks/useIncrementalTimelineEntries";
import type { TimelineEntriesInput, TimelineEntry } from "../../session-logic";
import {
  useThreadCatchingUp,
  useThreadNodes,
  useTimelineVisibleTurnItems,
} from "../../state/entities";
import { shownCaptainRequestAtom } from "../../state/threads";
import {
  peekRememberedThreadTimeline,
  rememberReadyThreadTimeline,
  resolveThreadSwitchTimeline,
  timelineHasEphemeralPreviewUrls,
} from "../ChatView.logic";
import { CaptainStatusLine } from "./CaptainStatusLine";
import { FileLinkOpenerContext } from "../files/fileLinkOpener";
import { openFileLinkFromChat } from "../files/FilePreviewDialog";
import { MessagesTimeline } from "./MessagesTimeline";
import { CaptainTimelineContext } from "./TimelineRowParts";

const NO_CAPTAIN_REQUEST_ATOM = Atom.make({ index: 0, request: undefined, folded: false });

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
  captain,
  captainWorking,
  captainCounts,
  onShowCaptainActivity,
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
  /** Set while the thread is a captain whose work stays hidden. */
  captain: ThreadCaptain | null;
  captainWorking: boolean;
  captainCounts: CaptainCounts;
  onShowCaptainActivity: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const allTurnItems = useTimelineVisibleTurnItems(threadDetailRef);
  const visibleTurnItems = selectCaptainConversation(allTurnItems, captain);
  const { request } = useAtomValue(
    captain === null || threadDetailRef === null
      ? NO_CAPTAIN_REQUEST_ATOM
      : shownCaptainRequestAtom(threadDetailRef),
  );
  const requestTitle =
    request === undefined || threadDetailRef === null
      ? null
      : isCaptainsOwn(request, threadDetailRef)
        ? gt`Captain`
        : request.thread.title;
  const status =
    captain === null || detailLoading
      ? null
      : captainStatus(
          {
            rows: allTurnItems,
            shown: visibleTurnItems,
            sending: entriesInput.optimisticMessages.length > 0 && captainWorking,
            working: captainWorking,
            counts: captainCountsBesideRequests(captainCounts, request !== undefined),
          },
          m,
        );
  const nodes = useThreadNodes(threadDetailRef);
  // A thread reopened from memory reads "live" until its sync answers, so `syncing` misses it.
  // Only a working thread follows its end smoothly, so only that one listens.
  const awaitingSync = useThreadCatchingUp(timelineProps.isWorking ? threadDetailRef : null);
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
      <CaptainTimelineContext value={captain !== null}>
        {captain === null ? null : (
          // The card above the composer shows this; here a screen reader hears each one come in.
          <span role="status" className="sr-only">
            {requestTitle === null ? null : (
              // Another thread with the same title is heard too.
              <span key={request?.thread.id}>{gt`${{ title: requestTitle }} needs you`}</span>
            )}
          </span>
        )}
        <MessagesTimeline
          {...timelineProps}
          {...(status !== null
            ? {
                footer: (
                  <>
                    <CaptainStatusLine status={status} onShowActivity={onShowCaptainActivity} />
                    {timelineProps.footer}
                  </>
                ),
              }
            : {})}
          {...(captain !== null
            ? {
                announcedWorking: captainWorking,
                announcedStep: status?.kind === "working" ? status.step : null,
              }
            : {})}
          syncing={syncing}
          awaitingSync={awaitingSync}
          timelineEntries={displayedEntries}
        />
      </CaptainTimelineContext>
    </FileLinkOpenerContext>
  );
}
