import { useAtomValue } from "@effect/atom-react";
import {
  buildThreadFeed,
  createThreadFeedCache,
} from "@t3tools/client-runtime/work-log/thread-feed";
import { useLocale, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom } from "effect/reactivity";

import {
  appendAcceptedThreadMessages,
  selectPendingAcknowledgedMessages,
} from "../features/threads/pending-thread-feed";
import { scopedThreadKey } from "../lib/scopedEntities";
import {
  acknowledgedThreadMessagesAtom,
  pruneCaughtUpAcknowledgedThreadMessages,
} from "./acknowledged-thread-messages";
import { pendingThreadCreationMessage } from "./pending-thread-creation";
import { mobilePreferencesAtom } from "./preferences";
import { environmentThreadDetails } from "./threads";
import {
  useQuietThreadStructure,
  useQuietThreadVisibleTurnItems,
  useSelectedThreadFeedTurnItems,
} from "./use-thread-detail";
import { useThreadOutboxMessages } from "./use-thread-outbox";
import { useThreadSelection } from "./use-thread-selection";

const EMPTY_THREAD_SEQUENCE_ATOM = Atom.make(0);

/**
 * The open thread's feed. A streaming reply's message keeps the text it had when the feed last
 * changed; its row reads the live text with useAssistantMessageText.
 */
export function useSelectedThreadFeed() {
  const { selectedThread, selectedThreadCreation, selectedThreadDetailRef } = useThreadSelection();
  const resolve = useMessages();
  const locale = useLocale();
  const structure = useQuietThreadStructure(selectedThreadDetailRef)?.projection;
  const preferences = useAtomValue(mobilePreferencesAtom);
  // Zen previews the streaming reply in the working row, which the feed itself derives.
  const visibleTurnItems = useSelectedThreadFeedTurnItems(
    AsyncResult.isSuccess(preferences) && preferences.value.toolCallVisibility === "zen",
  );
  const acknowledgedMessages = useAtomValue(acknowledgedThreadMessagesAtom);
  const queuedMessagesByThreadKey = useThreadOutboxMessages();
  const threadKey = selectedThread
    ? scopedThreadKey(selectedThread.environmentId, selectedThread.id)
    : null;
  const awaitingAcknowledged = acknowledgedMessages.some(
    (message) => scopedThreadKey(message.environmentId, message.threadId) === threadKey,
  );
  // Every streamed update moves the sequence, so it is read only while a sent message waits on it.
  const sequence = useAtomValue(
    selectedThreadDetailRef === null || !awaitingAcknowledged
      ? EMPTY_THREAD_SEQUENCE_ATOM
      : environmentThreadDetails.sequenceAtom(selectedThreadDetailRef),
  );
  const [feedCache] = useState(createThreadFeedCache);
  const messages = structure?.messages;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- prunes the app-wide acknowledged atom when the mounted thread catches up
  useEffect(() => {
    if (threadKey === null || !awaitingAcknowledged) return;
    pruneCaughtUpAcknowledgedThreadMessages(threadKey, { sequence, messages });
  }, [awaitingAcknowledged, threadKey, sequence, messages]);

  const queuedMessages =
    threadKey === null
      ? []
      : (queuedMessagesByThreadKey[threadKey] ?? []).filter(
          (message) => message.creation === undefined,
        );
  // A thread whose creation has not delivered its turn yet: the prompt only exists in the outbox,
  // so it is appended to whatever the server has. The detail is usually present but empty during
  // a worktree checkout, so this cannot be an either/or with the loaded messages.
  const pendingCreationMessage = selectedThreadCreation?.message ?? null;
  const pendingCreation =
    pendingCreationMessage !== null &&
    !messages?.some((message) => message.id === pendingCreationMessage.messageId)
      ? [pendingThreadCreationMessage(pendingCreationMessage)]
      : [];
  const feed = buildThreadFeed(visibleTurnItems, {
    anchoredMessages: pendingCreation,
    attempts: structure?.attempts,
    nodes: structure?.nodes,
    cache: feedCache,
    resolve,
    locale,
  });
  const pendingAcknowledgments = selectPendingAcknowledgedMessages(acknowledgedMessages, {
    threadKey,
    queuedMessages,
    sequence,
    projectedMessages: messages,
  });
  return appendAcceptedThreadMessages(
    feed,
    pendingAcknowledgments,
    pendingCreation.length > 0 ? pendingCreationMessage : null,
  );
}

/**
 * The user messages the feed shows or is about to, read without streamed text.
 * Projected rows win over the optimistic copies of the same message.
 */
export function useSelectedThreadSentUserMessages(): ReadonlyArray<{
  readonly id: string;
  readonly createdAt: string;
}> {
  const { selectedThread, selectedThreadCreation, selectedThreadDetailRef } = useThreadSelection();
  const rows = useQuietThreadVisibleTurnItems(selectedThreadDetailRef);
  const acknowledgedMessages = useAtomValue(acknowledgedThreadMessagesAtom);
  const threadKey = selectedThread
    ? scopedThreadKey(selectedThread.environmentId, selectedThread.id)
    : null;
  const sent = new Map<string, string>();
  for (const { item } of rows) {
    if (item.type === "user_message") {
      sent.set(item.messageId, DateTime.formatIso(item.startedAt ?? item.updatedAt));
    }
  }
  const optimistic = [
    ...acknowledgedMessages.filter(
      (message) => scopedThreadKey(message.environmentId, message.threadId) === threadKey,
    ),
    ...(selectedThreadCreation === null ? [] : [selectedThreadCreation.message]),
  ];
  for (const message of optimistic) {
    if (!sent.has(message.messageId)) sent.set(message.messageId, message.createdAt);
  }
  return [...sent].map(([id, createdAt]) => ({ id, createdAt }));
}
