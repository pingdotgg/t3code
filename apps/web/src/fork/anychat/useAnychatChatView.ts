import type { ScopedThreadRef } from "@t3tools/contracts";
import { NORMAL_DISPLAY_MODE } from "@t3tools/shared/displayModes";
import { useEffect } from "react";

import type { AssistantCitationRequest } from "../../components/chat/AssistantCitationSource";
import { type CitedHistory, useCitedHistory } from "../../components/chat/citationProcedure";
import type { MessagesTimelineHistoryControls } from "../../components/chat/MessagesTimeline";
import { closeModeSurfacesOutside } from "../displayMode/useThreadDisplayMode";
import type { AnychatFindSource } from "./anychatFind";
import {
  type AnychatSource,
  useAnychatBusyBeforeT3,
  useAnychatCitedHistory,
  useAnychatSource,
} from "./anychatSource";

/** Supplies the message source, working fallback, citations, history error state, and local Find source for an anychat thread inside `ChatView`. */
export function useAnychatChatView(input: {
  readonly thread: ScopedThreadRef | null;
  readonly citationRequest: AssistantCitationRequest | null;
  readonly working: boolean;
  readonly runId: string | null;
  readonly awaitingUser: boolean;
  readonly cwd: string | undefined;
  readonly historyControls: MessagesTimelineHistoryControls | undefined;
}): {
  readonly source: AnychatSource | null;
  readonly citationHistory: CitedHistory;
  readonly working: boolean;
  readonly syncing: boolean;
  readonly hideEmptyPlaceholder: boolean;
  readonly historyControls: MessagesTimelineHistoryControls | undefined;
  readonly find: AnychatFindSource | null;
} {
  const { thread } = input;
  const anychat = thread !== null;
  const source = useAnychatSource(thread);
  const nativeCitationHistory = useCitedHistory(anychat ? null : input.citationRequest);
  const anychatCitationHistory = useAnychatCitedHistory(
    anychat ? input.citationRequest : null,
    source,
  );
  // anychat can report its agent busy before T3 has the run; T3's state wins once it has one.
  const busyBeforeT3 = useAnychatBusyBeforeT3({
    busy: source.busy,
    t3Working: input.working,
    t3RunId: input.runId,
    awaitingUser: input.awaitingUser,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a Replies tab restored for an anychat thread has nothing to show, so it closes
  useEffect(() => {
    if (thread !== null) closeModeSurfacesOutside(thread, NORMAL_DISPLAY_MODE);
  }, [thread]);
  if (!anychat) {
    return {
      source: null,
      citationHistory: nativeCitationHistory,
      working: input.working,
      syncing: false,
      hideEmptyPlaceholder: false,
      historyControls: input.historyControls,
      find: null,
    };
  }
  return {
    source,
    citationHistory: anychatCitationHistory,
    working: input.working || busyBeforeT3,
    syncing: source.status === "pending" || source.status === "loading",
    hideEmptyPlaceholder: source.status !== "ready",
    // The thread's history is anychat's page; only its load error shows in the history row.
    historyControls:
      source.status === "error"
        ? { hasMoreHistory: false, loading: false, error: source.error, onLoadEarlier: () => {} }
        : undefined,
    find: {
      status: source.status,
      entries: source.entries,
      error: source.error,
      refresh: source.refresh,
      cwd: input.cwd,
    },
  };
}
