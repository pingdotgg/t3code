import { useAtomValue } from "@effect/atom-react";
import {
  compareSlackTs,
  maxSlackTs,
  slackConversationKey,
  type EnvironmentId,
  type SlackConversationRef,
  type SlackErrorReason,
  type SlackMessage,
  type SlackTs,
} from "@t3tools/contracts";
import { useEffect, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { useEnvironmentQuery } from "~/state/query";
import { slackEnvironment } from "~/state/slack";
import { useAtomCommand } from "~/state/use-atom-command";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";

import {
  canMarkSlackUnseen,
  mergeSlackMessages,
  newestSlackTs,
  shouldMarkSlackSeen,
  slackConversationRefreshes,
  slackReadMarker,
} from "./slackPresentation.logic";
import { useSlackActivity } from "./useSlackActivity";
import { useSlackLoadDeadline } from "./useSlackLoadDeadline";

const SLACK_CONVERSATION_PAGE_SIZE = 50;
const SLACK_CONVERSATION_REFRESH_MS = 30_000;
const SLACK_NEWER_MAX_PAGES = 5;

export interface SlackConversationFailure {
  readonly reason: SlackErrorReason;
  readonly retryAfterSeconds: number | undefined;
}

function slackFailure(failure: unknown): SlackConversationFailure {
  if (typeof failure === "object" && failure !== null && "_tag" in failure) {
    const error = failure as {
      readonly _tag: unknown;
      readonly reason?: SlackErrorReason;
      readonly retryAfterSeconds?: number;
    };
    if (error._tag === "SlackError" && error.reason !== undefined) {
      return { reason: error.reason, retryAfterSeconds: error.retryAfterSeconds };
    }
  }
  return { reason: "failed", retryAfterSeconds: undefined };
}

function windowIsActive(): boolean {
  return document.visibilityState === "visible" && document.hasFocus();
}

export function useSlackConversation(
  environmentId: EnvironmentId,
  conversationRef: SlackConversationRef,
) {
  const query = useEnvironmentQuery(
    slackEnvironment.conversation({
      environmentId,
      input: { ...conversationRef, limit: SLACK_CONVERSATION_PAGE_SIZE },
    }),
  );
  const activity = useSlackActivity(environmentId);
  const canMarkSeen = useAtomValue(slackEnvironment.markSeen.permissionAtom(environmentId));
  const canMarkUnseenGrant = useAtomValue(
    slackEnvironment.markUnseen.permissionAtom(environmentId),
  );
  const runRead = useAtomQueryRunner(slackEnvironment.conversation, {
    reportFailure: false,
    refresh: true,
  });
  const markSeen = useAtomCommand(slackEnvironment.markSeen, { reportFailure: false });
  const markUnseen = useAtomCommand(slackEnvironment.markUnseen, { reportFailure: false });

  const [loaded, setLoaded] = useState<{
    readonly messages: ReadonlyArray<SlackMessage>;
    readonly cursor: string | undefined | null;
  }>({ messages: [], cursor: null });
  const [loadingMore, setLoadingMore] = useState(false);
  const [earlierFailed, setEarlierFailed] = useState(false);
  const [newerFailed, setNewerFailed] = useState(false);
  // The New divider keeps the read marker from the first load, so marking seen does not move it.
  const [openingMarker, setOpeningMarker] = useState<{ readonly ts: SlackTs | undefined } | null>(
    null,
  );

  const conversation = query.data;
  const deadline = useSlackLoadDeadline({
    waiting: conversation === null && query.isPending,
    refresh: query.refresh,
  });
  if (conversation !== null && openingMarker === null) {
    setOpeningMarker({ ts: slackReadMarker(conversation) });
  }

  const messages = mergeSlackMessages(conversation?.messages ?? [], loaded.messages);
  const newestTs = newestSlackTs(messages);
  const nextCursor = loaded.cursor === null ? conversation?.nextCursor : loaded.cursor;
  const openingTs = openingMarker?.ts;
  const status = activity.state?.status;
  const viewerId =
    status !== undefined && status._tag !== "not-connected" ? status.userId : undefined;
  const firstUnreadTs =
    openingMarker === null
      ? undefined
      : messages.find(
          (message) =>
            (viewerId === undefined || message.author?.id !== viewerId) &&
            (openingTs === undefined || compareSlackTs(message.ts, openingTs) > 0),
        )?.ts;
  const refreshes =
    conversation !== null && slackConversationRefreshes(conversation.conversation, conversationRef);
  const key = slackConversationKey(conversationRef);
  // The stream's per-conversation version and an Activity row both say Slack has newer messages.
  const liveTs = maxSlackTs(
    activity.state?.rows.find((row) => slackConversationKey(row.ref) === key)?.ts,
    activity.state?.conversationVersions?.[key],
  );

  const readingNewer = useRef(false);
  const handledLiveTs = useRef<SlackTs | null>(null);
  const wantedLiveTs = useRef<SlackTs | null>(null);
  // Pages arrive newest first: a failed read must resume at its own `after`, not the merged newest.
  const pendingRead = useRef<{
    readonly after: SlackTs;
    readonly cursor: string | undefined;
  } | null>(null);
  const fetchNewer = useStableCallback(async () => {
    if (readingNewer.current || conversation === null) return;
    if (newestTs === undefined) {
      query.refresh();
      return;
    }
    readingNewer.current = true;
    const readLoop = async () => {
      const resume = pendingRead.current;
      let after = resume?.after ?? newestTs;
      let known = messages;
      let target = wantedLiveTs.current;
      let cursor = resume?.cursor;
      for (;;) {
        let pages = 0;
        do {
          pendingRead.current = { after, cursor };
          const result = await runRead({
            environmentId,
            input: {
              ...conversationRef,
              limit: SLACK_CONVERSATION_PAGE_SIZE,
              after,
              ...(cursor === undefined ? {} : { cursor }),
            },
          });
          if (result._tag !== "Success") {
            setNewerFailed(true);
            return;
          }
          setNewerFailed(false);
          const incoming = result.value.messages;
          setLoaded((current) => ({
            ...current,
            messages: mergeSlackMessages(current.messages, incoming),
          }));
          known = mergeSlackMessages(known, incoming);
          // A server that repeats its cursor would otherwise keep this loop running forever.
          cursor = result.value.nextCursor === cursor ? undefined : result.value.nextCursor;
          pages += 1;
        } while (cursor !== undefined && pages < SLACK_NEWER_MAX_PAGES);
        if (cursor !== undefined) continue;
        pendingRead.current = null;
        if (target !== null) {
          handledLiveTs.current = target;
          if (wantedLiveTs.current === target) wantedLiveTs.current = null;
        }
        if (wantedLiveTs.current === null) return;
        after = newestSlackTs(known) ?? after;
        target = wantedLiveTs.current;
      }
    };
    await readLoop().finally(() => {
      readingNewer.current = false;
    });
  });

  const loadMore = async () => {
    if (loadingMore || nextCursor === undefined) return;
    setLoadingMore(true);
    const result = await runRead({
      environmentId,
      input: { ...conversationRef, limit: SLACK_CONVERSATION_PAGE_SIZE, cursor: nextCursor },
    });
    setLoadingMore(false);
    setEarlierFailed(result._tag === "Failure");
    if (result._tag === "Failure") return;
    setLoaded((current) => ({
      messages: mergeSlackMessages(current.messages, result.value.messages),
      cursor: result.value.nextCursor,
    }));
  };

  const markingTs = useRef<SlackTs | null>(null);
  const markedTs = useRef<SlackTs | null>(null);
  const markSeenOnce = useStableCallback(async (ts: SlackTs) => {
    if (markedTs.current === ts || markingTs.current === ts) return;
    markingTs.current = ts;
    const result = await markSeen({ environmentId, input: { ...conversationRef, ts } });
    if (markingTs.current === ts) markingTs.current = null;
    if (result._tag === "Success") markedTs.current = ts;
  });
  const seenTs = conversation?.seenTs;
  const shouldMark =
    canMarkSeen && conversation !== null && shouldMarkSlackSeen({ newestTs, seenTs });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the server the user saw these messages
  useEffect(() => {
    if (shouldMark && newestTs !== undefined) void markSeenOnce(newestTs);
  }, [shouldMark, newestTs, markSeenOnce]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls Slack only while the window is visible and focused
  useEffect(() => {
    if (!refreshes) return;
    let interval: ReturnType<typeof setInterval> | undefined;
    const sync = () => {
      if (windowIsActive() && interval === undefined) {
        interval = setInterval(() => void fetchNewer(), SLACK_CONVERSATION_REFRESH_MS);
      } else if (!windowIsActive() && interval !== undefined) {
        clearInterval(interval);
        interval = undefined;
      }
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("focus", sync);
    window.addEventListener("blur", sync);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("focus", sync);
      window.removeEventListener("blur", sync);
    };
  }, [refreshes, fetchNewer]);

  const fetchForLiveRow = useStableCallback((ts: SlackTs) => {
    if (handledLiveTs.current === ts) return;
    wantedLiveTs.current = ts;
    void fetchNewer();
  });
  const liveIsNewer =
    conversation !== null &&
    liveTs !== undefined &&
    (newestTs === undefined || compareSlackTs(liveTs, newestTs) > 0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an Activity row from the server stream says Slack has newer messages here
  useEffect(() => {
    if (liveIsNewer && liveTs !== undefined) fetchForLiveRow(liveTs);
  }, [liveIsNewer, liveTs, fetchForLiveRow]);

  const retryPending = useStableCallback(() => {
    if (!windowIsActive()) return;
    if (wantedLiveTs.current !== null) void fetchNewer();
    if (shouldMark && newestTs !== undefined) void markSeenOnce(newestTs);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retries a failed read or seen write once the window is visible and focused again
  useEffect(() => {
    document.addEventListener("visibilitychange", retryPending);
    window.addEventListener("focus", retryPending);
    return () => {
      document.removeEventListener("visibilitychange", retryPending);
      window.removeEventListener("focus", retryPending);
    };
  }, [retryPending]);

  return {
    conversation,
    messages,
    firstUnreadTs,
    nextCursor,
    loadingMore,
    loadMore,
    earlierFailed,
    newerFailed,
    retryNewer: () => void fetchNewer(),
    isPending: query.isPending,
    failure: conversation === null && query.error !== null ? slackFailure(query.failure) : null,
    slow: deadline.expired,
    retry: deadline.retry,
    activity,
    canMarkUnseen:
      canMarkUnseenGrant &&
      conversation !== null &&
      canMarkSlackUnseen({ newestTs, slackLastReadTs: conversation.slackLastReadTs }),
    markUnseen: () => markUnseen({ environmentId, input: conversationRef }),
  };
}
