import { useAtomValue } from "@effect/atom-react";
import { pingActivity, pingScope, draftId } from "@t3tools/client-runtime/state/ping-sidebar";
import {
  channelTimeline,
  displayName,
  markUnreadAction,
  mergeConversation,
  messageAvatars,
  newClientOperationId,
  parseConversationKey,
  reactionToggleAction,
  readCursorAction,
  startsMessageRun,
  threadReplyCount,
  threadTimeline,
} from "@t3tools/client-runtime/state/team-relay-messaging";
import {
  formatQuoteReply,
  messageReference,
  messagingMessageLink,
  reminderTargetTimestamp,
  type ForwardDestination,
  type ReminderPreset,
} from "@t3tools/client-runtime/state/team-relay-messaging-actions";
import { personPresence } from "@t3tools/client-runtime/state/team-relay-presence";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type TeamRelayAttachment,
  type TeamRelayChatAction,
  type TeamRelayChatHistory,
  type TeamRelayChatMessage,
  type TeamRelayChatOverview,
  type TeamRelayChatSearchHit,
  type TeamRelayConversation,
} from "@t3tools/contracts/teamRelayChat";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { File, Paths } from "expo-file-system";
import { LegendList } from "@legendapp/list/react-native";
import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenEmptyState } from "../../components/ui/ScreenEmptyState";
import { Notice } from "../../components/ui/Notice";
import { Toast } from "../../components/ui/Toast";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { shareFileFromSource } from "../../lib/shareFileFromSource";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { MessagingComposer } from "./MessagingComposer";
import {
  MessagingConversationBar,
  TypingStrip,
  usePresenceClock,
} from "./MessagingConversationHeader";
import {
  ConversationSettingsSheet,
  ForwardPickerSheet,
  MessageActionSheet,
} from "./MessagingConversationSheets";
import { MessageRow } from "./MessagingMessageRow";
import {
  flipConversationMute,
  flipPinnedConversation,
  flipSavedMessage,
  remindAboutMessage,
  updateConversationNotifyLevel,
  useMessagingPrefs,
} from "./messagingPrefsStore";
import { chatFailure, teamRelayEnvironment, useTruSphereCards } from "./messagingState";
import { SharedThreadScreen } from "../sharedThread/SharedThreadScreen";
import { SwipeToThreadRow } from "./SwipeToThreadRow";

export type MessagingConversationParams = {
  readonly environmentId: string;
  readonly conversationKey: string;
  /** A thread's first message: the screen shows that thread. */
  readonly thread?: string;
};

export function MessagingConversationRouteScreen({
  route,
}: StaticScreenProps<MessagingConversationParams>) {
  const gt = useGT();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const conversation = parseConversationKey(route.params.conversationKey);
  const overview = useEnvironmentQuery(
    teamRelayEnvironment.chatOverview({ environmentId, input: {} }),
  );
  if (conversation === null) {
    return (
      <ScreenEmptyState
        title={gt`Conversation not found`}
        detail={gt`This link doesn't point to a conversation.`}
      />
    );
  }
  if (overview.data === null) {
    return overview.error === null ? null : (
      <ScreenEmptyState title={gt`Ping is unavailable`} detail={overview.error} />
    );
  }
  const sharedThread =
    conversation._tag === "group"
      ? overview.data.channels.find(
          (channel) => channel.groupId === conversation.groupId && channel.kind === "t3_thread",
        )
      : undefined;
  // Links, notifications and Ping's cards name a shared thread by its conversation too.
  if (sharedThread !== undefined) {
    return (
      <SharedThreadScreen
        key={sharedThread.groupId}
        environmentId={environmentId}
        overview={overview.data}
        channel={sharedThread}
      />
    );
  }
  return (
    <Conversation
      key={`${route.params.conversationKey}:${route.params.thread ?? ""}`}
      environmentId={environmentId}
      conversationKey={route.params.conversationKey}
      conversation={conversation}
      overview={overview.data}
      rootId={route.params.thread ?? null}
    />
  );
}

function Conversation(props: {
  readonly environmentId: EnvironmentId;
  readonly conversationKey: string;
  readonly conversation: TeamRelayConversation;
  readonly overview: TeamRelayChatOverview;
  readonly rootId: string | null;
}) {
  const { environmentId, conversation, overview, rootId } = props;
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const prefs = useMessagingPrefs();
  const activity = useAtomValue(pingActivity(pingScope(environmentId, overview.me)));
  const id = draftId(props.conversationKey, rootId);
  const historyInput = {
    conversation,
    ...(rootId !== null ? { threadRootId: rootId } : {}),
  };
  const newest = useEnvironmentQuery(
    teamRelayEnvironment.chatHistory({ environmentId, input: historyInput }),
  );
  const live = useEnvironmentQuery(
    teamRelayEnvironment.chatLive({ environmentId, input: { conversation } }),
  );
  const fetchPage = useAtomCommand(teamRelayEnvironment.chatHistoryPage, {
    label: "Messaging history",
    reportFailure: false,
  });
  const act = useAtomCommand(teamRelayEnvironment.chatAction, {
    label: "Messaging",
    reportFailure: false,
  });
  const [older, setOlder] = useState<ReadonlyArray<TeamRelayChatHistory>>([]);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [menuMessage, setMenuMessage] = useState<TeamRelayChatMessage | null>(null);
  const [forwardingMessage, setForwardingMessage] = useState<TeamRelayChatMessage | null>(null);
  const [replyingTo, setReplyingTo] = useState<TeamRelayChatMessage | null>(null);
  const [editing, setEditing] = useState<TeamRelayChatMessage | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const lastReadSent = useRef<string | null>(null);
  const lastTypedSent = useRef(0);
  const forwarding = useRef(false);
  /** One id per message and destination, so trying again can't post it twice. */
  const forwardOperations = useRef(new Map<string, string>());
  const presenceNow = usePresenceClock();
  const cards = useTruSphereCards(environmentId, overview.people);
  const avatarOf = messageAvatars(overview.people, cards);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- auto-dismisses the transient action toast after 2 seconds.
  useEffect(() => {
    if (toast === null) return;
    const timer = setTimeout(() => setToast(null), 2000);
    return () => clearTimeout(timer);
  }, [toast]);

  const channel =
    conversation._tag === "group"
      ? overview.channels.find((candidate) => candidate.groupId === conversation.groupId)
      : undefined;
  const groupId = conversation._tag === "group" ? conversation.groupId : null;
  const confidential = conversation._tag === "confidential";
  const conversationKind = confidential ? ("confidential" as const) : (channel?.kind ?? "public");
  const pages = newest.data ? [newest.data, ...older] : older;
  const items = mergeConversation(pages, live.data);
  const lastPage = older.at(-1) ?? newest.data;
  const otherDmMembers =
    channel?.kind === "dm" ? channel.members.filter((member) => member !== overview.me) : [];
  const peerPubkey = confidential
    ? conversation.peer
    : otherDmMembers.length === 1
      ? (otherDmMembers[0] ?? null)
      : null;
  const peerPresence =
    peerPubkey === null
      ? null
      : personPresence(peerPubkey, overview.people, live.data?.presence, presenceNow);
  const title = confidential
    ? displayName(conversation.peer, overview.people)
    : channel?.kind === "dm"
      ? otherDmMembers.map((member) => displayName(member, overview.people)).join(", ")
      : (channel?.name ?? "");

  const savedIds = new Set(prefs.savedMessages.map((entry) => entry.messageId));

  const run = async (input: TeamRelayChatAction, fallback: string) => {
    setFailure(null);
    setBusy(true);
    const result = await act({ environmentId, input });
    setBusy(false);
    const error = chatFailure(result, fallback);
    if (error !== null) setFailure(error);
    return result._tag === "Success" ? result.value : null;
  };

  const read = readCursorAction({ conversation, items, me: overview.me, channel });
  const readKey = read?._tag === "setReadCursor" ? (read.cursor?.eventId ?? null) : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the read cursor lives on the relay; opening a conversation moves it there.
  useEffect(() => {
    if (read === null || readKey === null || lastReadSent.current === readKey) return;
    lastReadSent.current = readKey;
    void act({ environmentId, input: read });
  }, [act, environmentId, lastReadSent, read, readKey]);

  const loadOlder = async () => {
    const oldest = items.find((item) => item.kind === "message" && item.message.id !== rootId);
    const result = await fetchPage({
      environmentId,
      input: {
        ...historyInput,
        ...(oldest?.kind === "message" ? { before: oldest.message.createdAt } : {}),
        ...(lastPage?.nextCursor ? { cursor: lastPage.nextCursor } : {}),
      },
    });
    if (result._tag === "Success") setOlder((pagesSoFar) => [...pagesSoFar, result.value]);
    else setFailure(gt`Couldn't load earlier messages.`);
  };

  const download = async (attachment: TeamRelayAttachment) => {
    const result = await run(
      { _tag: "download", sha256: attachment.sha256 },
      gt`Couldn't download the file.`,
    );
    if (result?.file === undefined) return;
    const name = attachment.name.replaceAll(/[/\\]/g, "_");
    const file = new File(Paths.cache, "messaging", attachment.sha256.slice(0, 16), name);
    file.create({ intermediates: true, overwrite: true });
    await file.write(result.file.dataBase64, { encoding: "base64" });
    await shareFileFromSource(file.uri, { mimeType: result.file.mime }, "messaging-attachment");
  };

  const openThread = (messageId: string) => {
    const item = items.find((item) => item.id === messageId);
    activity.visitThread(
      props.conversationKey,
      messageId,
      item?.kind === "message" ? item.message.content : "",
    );
    navigation.dispatch(
      StackActions.push("MessagingConversation", {
        environmentId,
        conversationKey: props.conversationKey,
        thread: messageId,
      }),
    );
  };
  const searchConversation = async (
    query: string,
  ): Promise<ReadonlyArray<TeamRelayChatSearchHit>> => {
    if (groupId === null) {
      const lower = query.toLowerCase();
      return items.flatMap((item) =>
        item.kind === "message" && item.message.content.toLowerCase().includes(lower)
          ? [{ groupId: props.conversationKey, message: item.message }]
          : [],
      );
    }
    const result = await act({
      environmentId,
      input: { _tag: "search", search: { query, groupIds: [groupId], limit: 50 } },
    });
    const error = chatFailure(result, gt`Couldn't search messages.`);
    if (error !== null) setFailure(error);
    return result._tag === "Success" ? (result.value.found ?? []) : [];
  };

  const forwardTo = async (destination: ForwardDestination) => {
    if (forwardingMessage === null || groupId === null) return;
    let targetGroupId: string | undefined;
    if (destination._tag === "conversation") {
      targetGroupId = destination.channel.groupId;
    } else {
      const started = await run(
        { _tag: "startDm", people: [destination.person.pubkey] },
        gt`Couldn't start direct message.`,
      );
      targetGroupId = started?.groupId;
    }
    if (targetGroupId === undefined) return;
    const forwardKey = `${forwardingMessage.id}:${targetGroupId}`;
    const operation = forwardOperations.current.get(forwardKey) ?? newClientOperationId();
    forwardOperations.current.set(forwardKey, operation);
    const done = await run(
      {
        _tag: "forward",
        sourceGroupId: groupId,
        eventId: forwardingMessage.id,
        groupId: targetGroupId,
        clientOperationId: operation,
      },
      gt`Couldn't forward the message.`,
    );
    if (done !== null) {
      forwardOperations.current.delete(forwardKey);
      setForwardingMessage(null);
      setToast(gt`Forwarded`);
    }
  };

  const copyMessageText = async (message: TeamRelayChatMessage) => {
    if (await tryCopyTextWithHaptic(message.content, { target: "message" })) setToast(gt`Copied`);
  };

  const copyMessageLink = async (message: TeamRelayChatMessage) => {
    const link = messagingMessageLink({
      environmentId,
      conversationKey: props.conversationKey,
      messageId: message.id,
      rootId,
    });
    if (await tryCopyTextWithHaptic(link, { target: "message link" })) setToast(gt`Link copied`);
  };

  const referenceTo = (message: TeamRelayChatMessage) =>
    messageReference({ message, conversationKey: props.conversationKey, overview });

  const toggleSave = (message: TeamRelayChatMessage) => {
    const saved = flipSavedMessage({ ...referenceTo(message), savedAt: Date.now() });
    setToast(saved ? gt`Saved` : gt`Removed from saved`);
  };

  const setReminder = async (message: TeamRelayChatMessage, preset: ReminderPreset) => {
    const reference = referenceTo(message);
    const nowMs = Date.now();
    const scheduled = await remindAboutMessage({
      environmentId,
      nowMs,
      reminder: { ...reference, remindAt: reminderTargetTimestamp(preset, nowMs) },
      title: gt`Reminder: ${{ name: reference.author }}`,
      body: reference.excerpt || gt`Open the message`,
    });
    if (scheduled) setToast(gt`Reminder set`);
    else setFailure(gt`Turn on notifications for The Hub to get reminders.`);
  };

  const confirmDelete = (message: TeamRelayChatMessage) => {
    if (groupId === null) return;
    Dialog.alert(
      gt`Delete for everyone?`,
      gt`People in this conversation won't see it any more. Your organization keeps the original for its records.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt`Delete`,
          style: "destructive",
          onPress: () => {
            void run(
              {
                _tag: "delete",
                groupId,
                eventId: message.id,
                clientOperationId: newClientOperationId(),
              },
              gt`Couldn't delete the message.`,
            );
          },
        },
      ],
    );
  };

  const shown =
    rootId === null
      ? channelTimeline(items).filter((item) => item.kind === "message")
      : threadTimeline(items, rootId).map((message) => ({
          kind: "message" as const,
          id: message.id,
          message,
        }));
  const readOnly = channel?.archived === true;
  const mustJoin = channel !== undefined && !channel.member;
  const onTyping =
    groupId !== null && !readOnly && !mustJoin
      ? () => {
          const now = Date.now();
          if (now - lastTypedSent.current < 3000) return;
          lastTypedSent.current = now;
          void act({ environmentId, input: { _tag: "typing", groupId } });
        }
      : undefined;

  return (
    // The bottom inset is the home indicator's, which the keyboard covers.
    <KeyboardAvoidingView
      behavior="padding"
      keyboardVerticalOffset={-insets.bottom}
      style={{ flex: 1 }}
    >
      <View className="flex-1 bg-background">
        <MessagingConversationBar
          title={title}
          presence={peerPresence}
          picture={peerPubkey === null ? undefined : avatarOf(peerPubkey).picture}
          inThread={rootId !== null}
          onOpenSettings={() => setSettingsOpen(true)}
        />
        {shown.length === 0 && newest.data === null ? (
          <View className="flex-1" />
        ) : (
          <LegendList
            data={shown}
            extraData={{ overview, prefs, items }}
            keyExtractor={(item) => item.id}
            estimatedItemSize={72}
            style={{ flex: 1 }}
            contentInsetAdjustmentBehavior="automatic"
            contentContainerStyle={{ paddingBottom: 16 }}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="interactive"
            renderScrollComponent={NativeScrollView}
            recycleItems={false}
            initialScrollAtEnd
            maintainScrollAtEnd
            maintainVisibleContentPosition
            ListHeaderComponent={
              <>
                {lastPage?.hasMore ? (
                  <View className="items-center py-3">
                    <Button
                      label={gt`Load earlier`}
                      tone="text"
                      size="compact"
                      onPress={() => void loadOlder()}
                    />
                  </View>
                ) : null}
                {confidential ? (
                  <Text className="px-5 py-2 text-xs text-foreground-muted">
                    {gt`End-to-end encrypted. Only you and this person can read it.`}
                  </Text>
                ) : null}
              </>
            }
            ListEmptyComponent={
              <Text className="px-5 py-6 text-center text-sm text-foreground-muted">
                {gt`No messages yet.`}
              </Text>
            }
            renderItem={({ item, index }) => (
              <SwipeToThreadRow
                enabled={groupId !== null && rootId === null && !readOnly}
                onSwipeToThread={() => openThread(item.message.id)}
              >
                <MessageRow
                  message={item.message}
                  overview={overview}
                  avatar={avatarOf(item.message.author)}
                  startsRun={startsMessageRun(
                    shown[index - 1]?.message,
                    item.message,
                    overview.people,
                  )}
                  replies={
                    rootId === null && groupId !== null ? threadReplyCount(items, item.message) : 0
                  }
                  saved={savedIds.has(item.message.id)}
                  onLongPress={() => {
                    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(
                      () => undefined,
                    );
                    setMenuMessage(item.message);
                  }}
                  onOpenThread={() => openThread(item.message.id)}
                  onDownload={(attachment) => void download(attachment)}
                  onAnswer={(decision) => {
                    const approval = item.message.approval;
                    if (approval === undefined) return;
                    void run(
                      {
                        _tag: "threadAction",
                        groupId: approval.groupId,
                        action: "answer_approval",
                        requestId: approval.requestId,
                        decision,
                      },
                      gt`Couldn't send your answer.`,
                    );
                  }}
                />
              </SwipeToThreadRow>
            )}
          />
        )}
        {failure === null ? null : (
          <Notice
            tone="danger"
            message={failure}
            onDismiss={() => setFailure(null)}
            dismissLabel={gt`Dismiss`}
          />
        )}
        {toast === null ? null : (
          <View pointerEvents="none" className="absolute inset-x-0 bottom-24 items-center px-5">
            <Toast message={toast} />
          </View>
        )}
        <View style={{ paddingBottom: insets.bottom }} className="border-t border-border-subtle">
          {/* Pinned directly above the composer so it never floats mid-stream under the last message. */}
          <TypingStrip live={live.data} overview={overview} />
          {readOnly ? (
            <Text className="px-5 py-3 text-sm text-foreground-muted">
              {gt`This channel is archived. Its messages are kept, but no one can post.`}
            </Text>
          ) : mustJoin && groupId !== null ? (
            <View className="px-5 py-3">
              <Button
                label={gt`Join channel`}
                loading={busy}
                onPress={() => void run({ _tag: "join", groupId }, gt`Couldn't join the channel.`)}
              />
            </View>
          ) : (
            <MessagingComposer
              key={editing?.id ?? "new"}
              overview={overview}
              draft={activity.drafts.get(id)?.text ?? ""}
              onDraft={(text) => activity.setText(id, text)}
              confidential={confidential}
              inThread={rootId !== null}
              directMessage={channel?.kind === "dm"}
              editing={editing}
              replyingTo={replyingTo}
              busy={busy}
              onTyping={onTyping}
              onCancelEdit={() => setEditing(null)}
              onCancelReply={() => setReplyingTo(null)}
              onUpload={async (file) =>
                groupId === null
                  ? null
                  : ((
                      await run({ _tag: "upload", groupId, ...file }, gt`Couldn't attach the file.`)
                    )?.attachment ?? null)
              }
              onSend={async ({
                content,
                attachments,
                mentions,
                alsoToChannel,
                clientOperationId,
              }) => {
                const payload =
                  replyingTo !== null && editing === null
                    ? formatQuoteReply(
                        displayName(replyingTo.author, overview.people),
                        replyingTo.content,
                        content,
                      )
                    : content;
                if (editing !== null && groupId !== null) {
                  const done = await run(
                    { _tag: "edit", groupId, eventId: editing.id, content, clientOperationId },
                    gt`Couldn't save the edit.`,
                  );
                  if (done !== null) setEditing(null);
                  return done !== null;
                }
                if (conversation._tag === "confidential") {
                  const sent =
                    (await run(
                      {
                        _tag: "sendConfidential",
                        peer: conversation.peer,
                        content: payload,
                        clientOperationId,
                      },
                      gt`Couldn't send the message.`,
                    )) !== null;
                  if (sent) {
                    activity.sent({ key: props.conversationKey });
                    setReplyingTo(null);
                  }
                  return sent;
                }
                const sent =
                  (await run(
                    {
                      _tag: "post",
                      groupId: conversation.groupId,
                      content: payload,
                      clientOperationId,
                      ...(attachments.length > 0 ? { attachments } : {}),
                      ...(mentions.length > 0 ? { mentions } : {}),
                      ...(rootId === null
                        ? {}
                        : {
                            rootId,
                            alsoToChannel,
                            ...(replyingTo !== null && replyingTo.id !== rootId
                              ? { replyTo: replyingTo.id }
                              : {}),
                          }),
                    },
                    gt`Couldn't send the message.`,
                  )) !== null;
                if (sent) {
                  activity.sent({
                    key: props.conversationKey,
                    ...(rootId ? { rootId } : {}),
                    excerpt: content.slice(0, 120),
                  });
                  setReplyingTo(null);
                }
                return sent;
              }}
            />
          )}
        </View>

        <ConversationSettingsSheet
          open={settingsOpen}
          onClose={() => setSettingsOpen(false)}
          title={title}
          conversationKey={props.conversationKey}
          kind={conversationKind}
          channel={channel}
          overview={overview}
          live={live.data}
          presenceNow={presenceNow}
          prefs={prefs}
          onToggleMute={() =>
            flipConversationMute({
              key: props.conversationKey,
              kind: conversationKind,
              global: "dms-and-mentions",
            })
          }
          onTogglePin={() => flipPinnedConversation(props.conversationKey)}
          onChooseNotify={(level) =>
            updateConversationNotifyLevel({
              key: props.conversationKey,
              kind: conversationKind,
              global: "dms-and-mentions",
              level,
            })
          }
          onSearch={searchConversation}
        />

        <MessageActionSheet
          message={menuMessage}
          onClose={() => setMenuMessage(null)}
          overview={overview}
          canReact={groupId !== null}
          canThread={groupId !== null && rootId === null}
          canForward={groupId !== null}
          isSaved={menuMessage !== null && savedIds.has(menuMessage.id)}
          readOnly={readOnly}
          onReact={(emoji) => {
            if (groupId === null || menuMessage === null) return;
            void run(
              reactionToggleAction({
                groupId,
                message: menuMessage,
                emoji,
                clientOperationId: newClientOperationId(),
              }),
              gt`Couldn't react.`,
            );
          }}
          onQuoteReply={() => {
            if (menuMessage === null) return;
            setEditing(null);
            setReplyingTo(menuMessage);
          }}
          onReplyInThread={() => {
            if (menuMessage === null) return;
            openThread(menuMessage.id);
          }}
          onForward={() => {
            if (menuMessage === null) return;
            setForwardingMessage(menuMessage);
          }}
          onCopyText={() => {
            if (menuMessage !== null) void copyMessageText(menuMessage);
          }}
          onCopyLink={() => {
            if (menuMessage !== null) void copyMessageLink(menuMessage);
          }}
          onToggleSave={() => {
            if (menuMessage !== null) toggleSave(menuMessage);
          }}
          onRemind={(preset) => {
            if (menuMessage !== null) void setReminder(menuMessage, preset);
          }}
          onMarkUnread={() => {
            if (menuMessage === null) return;
            void run(
              markUnreadAction({ conversation, items, messageId: menuMessage.id }),
              gt`Couldn't mark it unread.`,
            );
          }}
          onEdit={() => {
            if (menuMessage === null) return;
            setReplyingTo(null);
            setEditing(menuMessage);
          }}
          onDelete={() => {
            if (menuMessage !== null) confirmDelete(menuMessage);
          }}
        />

        <ForwardPickerSheet
          message={forwardingMessage}
          overview={overview}
          busy={busy}
          onClose={() => setForwardingMessage(null)}
          onSelect={(destination) => {
            if (forwarding.current) return;
            forwarding.current = true;
            void forwardTo(destination).finally(() => {
              forwarding.current = false;
            });
          }}
        />
      </View>
    </KeyboardAvoidingView>
  );
}
