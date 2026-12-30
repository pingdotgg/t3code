import { pingActivity, pingScope, draftId } from "@t3tools/client-runtime/state/ping-sidebar";
import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import {
  channelTimeline,
  completeMention,
  displayName,
  draftMentions,
  markUnreadAction,
  mentionQuery,
  mergeConversation,
  messageAvatars,
  messagingConversationLevel,
  newClientOperationId,
  otherPeople,
  parseConversationKey,
  reactionToggleAction,
  readCursorAction,
  threadReplyCount,
  threadTimeline,
  type MessagingTimelineItem,
  startsMessageRun,
} from "@t3tools/client-runtime/state/team-relay-messaging";
import {
  formatQuoteReply,
  messageReference,
  messagingMessageLink,
  parseQuotedReply,
  quoteExcerpt,
  type ForwardDestination,
} from "@t3tools/client-runtime/state/team-relay-messaging-actions";
import {
  applyMessagingFormat,
  insertMentionTrigger,
  messageMarkdown,
  type MessagingFormatAction,
} from "@t3tools/client-runtime/state/team-relay-messaging-formatting";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  TeamRelayChatAction,
  TeamRelayChatHistory,
  TeamRelayChatMessage,
  TeamRelayChatOverview,
  TeamRelayChatSearchHit,
  TeamRelayConversation,
} from "@t3tools/contracts/teamRelayChat";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, part, plural } from "gt-i18n";
import { useEffect, useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, TextInput, type TextInputRef, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { openUrl } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { Button } from "../../ui/Button.tsx";
import { ContextMenu, type MenuEntry } from "../../ui/ContextMenu.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmAlert, copyText, showToast } from "../../ui/uikit.ts";
import { Markdown } from "../markdown/Markdown.tsx";
import { SharedThreadScreen } from "../sharedThread/SharedThreadScreen.tsx";
import { FormatRow, TypingStrip } from "./MessagingComposerParts.tsx";
import { ConversationSettingsPanel, ForwardPickerPanel } from "./MessagingConversationPanels.tsx";
import {
  flipConversationMute,
  flipPinnedConversation,
  flipSavedMessage,
  updateConversationNotifyLevel,
  useMessagingPrefs,
} from "./messagingPrefsStore.ts";
import { teamRelayEnvironment, useTruSphereCards } from "./messagingState.ts";
import { PingAvatar, type PingAvatarFace } from "./PingAvatar.tsx";

/** Other people write these links, so only web, mail and phone ones open. */
function openMessageLink(url: string) {
  if (/^(?:https?|mailto|tel):/i.test(url)) openUrl(url);
}

const QUICK_REACTIONS = ["👍", "❤️", "😂", "🎉", "👀", "✅"] as const;

/** apps/mobile's MessagingConversation: a channel, DM or confidential DM, or one thread in it. */
export function MessagingConversationScreen() {
  const m = useMessages();
  const params = useRoute().params as DetailRoutes["MessagingConversation"];
  const conversation = parseConversationKey(params.conversationKey);
  const overviewResult = useAtomValue(
    teamRelayEnvironment.chatOverview({ environmentId: params.environmentId, input: {} }),
  );
  const overview = AsyncResult.getOrElse(overviewResult, () => null);
  if (conversation === null || overview === null) {
    return (
      <View layout={{ flex: 1 }}>
        <NavigationBar title={{ text: m(msg("Conversation")) }} />
      </View>
    );
  }
  const sharedThread =
    conversation._tag === "group"
      ? overview.channels.find(
          (channel) => channel.groupId === conversation.groupId && channel.kind === "t3_thread",
        )
      : undefined;
  // Links, notifications and Ping's cards name a shared thread by its conversation too.
  if (sharedThread !== undefined) {
    return (
      <SharedThreadScreen
        key={sharedThread.groupId}
        environmentId={params.environmentId}
        overview={overview}
        channel={sharedThread}
      />
    );
  }
  return (
    <Conversation
      key={`${params.conversationKey}:${params.thread ?? ""}`}
      environmentId={params.environmentId}
      conversationKey={params.conversationKey}
      conversation={conversation}
      overview={overview}
      rootId={params.thread ?? null}
    />
  );
}

function focusOnMount(input: TextInputRef | null) {
  input?.focus();
}

function Conversation(props: {
  readonly environmentId: EnvironmentId;
  readonly conversationKey: string;
  readonly conversation: TeamRelayConversation;
  readonly overview: TeamRelayChatOverview;
  readonly rootId: string | null;
}) {
  const { environmentId, conversation, overview, rootId } = props;
  const { focusComposer } = useRoute().params as DetailRoutes["MessagingConversation"];
  const m = useMessages();
  const theme = useTheme();
  const bottomInset = useBottomInset();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const prefs = useMessagingPrefs();
  const activity = useAtomValue(pingActivity(pingScope(environmentId, overview.me)));
  const id = draftId(props.conversationKey, rootId);
  const cards = useTruSphereCards(environmentId, overview.people);
  const avatarOf = messageAvatars(overview.people, cards);
  const historyInput = {
    conversation,
    ...(rootId !== null ? { threadRootId: rootId } : {}),
  };
  const newest = AsyncResult.getOrElse(
    useAtomValue(
      teamRelayEnvironment.chatHistory({
        environmentId,
        input: historyInput,
      }),
    ),
    () => null,
  );
  const live = AsyncResult.getOrElse(
    useAtomValue(teamRelayEnvironment.chatLive({ environmentId, input: { conversation } })),
    () => null,
  );
  const [failure, setFailure] = useState<string | null>(null);
  const [draft, changeDraft] = useState(() => activity.drafts.get(id)?.text ?? "");
  const [composerKey, setComposerKey] = useState(0);
  const [alsoToChannel, setAlsoToChannel] = useState(false);
  const [operationId, setOperationId] = useState(newClientOperationId);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [forwardingMessage, setForwardingMessage] = useState<TeamRelayChatMessage | null>(null);
  const [replyingTo, setReplyingTo] = useState<TeamRelayChatMessage | null>(null);
  const [editing, setEditing] = useState<TeamRelayChatMessage | null>(null);
  const setDraft = (value: string) => {
    changeDraft(value);
    if (!editing) activity.setText(id, value);
  };
  const lastReadSent = useRef<string | null>(null);
  const lastTypedSent = useRef(0);
  const forwarding = useRef(false);
  /** One id per message and destination, so trying again can't post it twice. */
  const forwardOperations = useRef(new Map<string, string>());
  const [older, setOlder] = useState<ReadonlyArray<TeamRelayChatHistory>>([]);
  const [presenceNow, setPresenceNow] = useState(() => Date.now());

  // Presence statuses lapse on this device's clock.
  useEffect(() => {
    const timer = setInterval(() => setPresenceNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const channel =
    conversation._tag === "group"
      ? overview.channels.find((candidate) => candidate.groupId === conversation.groupId)
      : undefined;
  const groupId = conversation._tag === "group" ? conversation.groupId : null;
  const confidential = conversation._tag === "confidential";
  const conversationKind = confidential ? ("confidential" as const) : (channel?.kind ?? "public");
  const items = mergeConversation(newest === null ? older : [newest, ...older], live);
  const lastPage = older.at(-1) ?? newest;
  const shown: ReadonlyArray<MessagingTimelineItem> =
    rootId === null
      ? channelTimeline(items)
      : threadTimeline(items, rootId).map((message) => ({
          kind: "message" as const,
          id: message.id,
          message,
        }));
  const title = confidential
    ? displayName(conversation.peer, overview.people)
    : channel?.kind === "dm"
      ? channel.members
          .filter((member) => member !== overview.me)
          .map((member) => displayName(member, overview.people))
          .join(", ")
      : (channel?.name ?? "");

  const savedIds = new Set(prefs.savedMessages.map((entry) => entry.messageId));
  const isMuted =
    messagingConversationLevel({
      key: props.conversationKey,
      kind: conversationKind,
      global: "dms-and-mentions",
      overrides: prefs.notifyOverrides,
    }) === "nothing";
  const isPinned = prefs.pinnedConversations.includes(props.conversationKey);

  const briefToast = (message: string) => {
    const dismiss = showToast({
      message,
      actionTitle: "",
      onAction: () => undefined,
      onDismiss: () => undefined,
    });
    setTimeout(dismiss, 2000);
  };

  const run = async (input: TeamRelayChatAction, fallback: string) => {
    setFailure(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      teamRelayEnvironment.chatAction,
      { environmentId, input },
      { reportFailure: false },
    );
    if (result._tag === "Failure") {
      setFailure(teamRelayFailure(Cause.squash(result.cause)) ?? fallback);
      return null;
    }
    return result.value;
  };

  const read = readCursorAction({ conversation, items, me: overview.me, channel });
  const readKey = read?._tag === "setReadCursor" ? (read.cursor?.eventId ?? null) : null;
  // Moves the remote read cursor once per new newest message.
  useEffect(() => {
    if (read === null || readKey === null || lastReadSent.current === readKey) return;
    lastReadSent.current = readKey;
    void runAtomCommand(
      appAtomRegistry,
      teamRelayEnvironment.chatAction,
      { environmentId, input: read },
      { reportFailure: false },
    );
  }, [environmentId, lastReadSent, read, readKey]);

  const loadOlder = async () => {
    const oldest = items.find((item) => item.kind === "message" && item.message.id !== rootId);
    const result = await runAtomCommand(
      appAtomRegistry,
      teamRelayEnvironment.chatHistoryPage,
      {
        environmentId,
        input: {
          ...historyInput,
          ...(oldest?.kind === "message" ? { before: oldest.message.createdAt } : {}),
          ...(lastPage?.nextCursor ? { cursor: lastPage.nextCursor } : {}),
        },
      },
      { reportFailure: false },
    );
    if (result._tag === "Success") setOlder((pages) => [...pages, result.value]);
    else setFailure(m(msg("Couldn't load earlier messages.")));
  };

  const openThread = (messageId: string) => {
    const item = items.find((item) => item.id === messageId);
    activity.visitThread(
      props.conversationKey,
      messageId,
      item?.kind === "message" ? item.message.content : "",
    );
    navigation.push("MessagingConversation", {
      environmentId,
      conversationKey: props.conversationKey,
      thread: messageId,
    });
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
    const result = await run(
      { _tag: "search", search: { query, groupIds: [groupId], limit: 50 } },
      m(msg("Couldn't search messages.")),
    );
    return result?.found ?? [];
  };

  const forwardTo = async (destination: ForwardDestination) => {
    if (forwardingMessage === null || groupId === null) return;
    let targetGroupId: string | undefined;
    if (destination._tag === "conversation") {
      targetGroupId = destination.channel.groupId;
    } else {
      const started = await run(
        { _tag: "startDm", people: [destination.person.pubkey] },
        m(msg("Couldn't start direct message.")),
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
      m(msg("Couldn't forward the message.")),
    );
    if (done !== null) {
      forwardOperations.current.delete(forwardKey);
      setForwardingMessage(null);
      briefToast(m(msg("Forwarded")));
    }
  };

  const confirmDelete = async (message: TeamRelayChatMessage) => {
    if (groupId === null) return;
    const confirmed = await confirmAlert({
      title: m(msg("Delete for everyone?")),
      message: m(
        msg(
          "People in this conversation won't see it any more. Your organization keeps the original for its records.",
        ),
      ),
      confirmTitle: m(msg("Delete")),
      destructive: true,
    });
    if (!confirmed) return;
    await run(
      {
        _tag: "delete",
        groupId,
        eventId: message.id,
        clientOperationId: newClientOperationId(),
      },
      m(msg("Couldn't delete the message.")),
    );
  };

  const send = async () => {
    const content = draft.trim();
    if (content.length === 0) return;
    if (editing !== null && groupId !== null) {
      const done = await run(
        { _tag: "edit", groupId, eventId: editing.id, content, clientOperationId: operationId },
        m(msg("Couldn't save the edit.")),
      );
      if (done === null) return;
      setEditing(null);
      changeDraft(activity.drafts.get(id)?.text ?? "");
      setComposerKey((key) => key + 1);
      setOperationId(newClientOperationId());
      return;
    }
    const payload =
      replyingTo !== null
        ? formatQuoteReply(
            displayName(replyingTo.author, overview.people),
            replyingTo.content,
            content,
          )
        : content;
    const sent =
      conversation._tag === "confidential"
        ? await run(
            {
              _tag: "sendConfidential",
              peer: conversation.peer,
              content: payload,
              clientOperationId: operationId,
            },
            m(msg("Couldn't send the message.")),
          )
        : await run(
            {
              _tag: "post",
              groupId: conversation.groupId,
              content: payload,
              clientOperationId: operationId,
              ...(() => {
                const mentions = draftMentions(content, overview);
                return mentions.length > 0 ? { mentions } : {};
              })(),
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
            m(msg("Couldn't send the message.")),
          );
    if (sent === null) return;
    activity.sent({
      key: props.conversationKey,
      ...(rootId ? { rootId } : {}),
      excerpt: confidential ? "" : content.slice(0, 120),
    });
    setReplyingTo(null);
    setDraft("");
    setComposerKey((key) => key + 1);
    setOperationId(newClientOperationId());
  };

  const readOnly = channel?.archived === true;
  const mustJoin = channel !== undefined && !channel.member;
  const query = mentionQuery(draft);
  const suggestions =
    query === null || confidential
      ? []
      : otherPeople(overview)
          .filter((person) => person.displayName.toLowerCase().startsWith(query.toLowerCase()))
          .slice(0, 5);

  const notifyTyping = () => {
    if (groupId === null || readOnly || mustJoin) return;
    const now = Date.now();
    if (now - lastTypedSent.current < 3000) return;
    lastTypedSent.current = now;
    void runAtomCommand(
      appAtomRegistry,
      teamRelayEnvironment.chatAction,
      { environmentId, input: { _tag: "typing", groupId } },
      { reportFailure: false },
    );
  };

  const applyFormat = (action: MessagingFormatAction) => {
    const end = draft.length;
    const formatted = applyMessagingFormat(draft, { start: end, end }, action);
    setDraft(formatted.text);
    setComposerKey((key) => key + 1);
    notifyTyping();
  };

  const triggerMention = () => {
    const end = draft.length;
    const formatted = insertMentionTrigger(draft, { start: end, end });
    setDraft(formatted.text);
    setComposerKey((key) => key + 1);
  };

  if (settingsOpen) {
    return (
      <ConversationSettingsPanel
        title={title}
        conversationKey={props.conversationKey}
        kind={conversationKind}
        channel={channel}
        overview={overview}
        live={live}
        presenceNow={presenceNow}
        prefs={prefs}
        onClose={() => setSettingsOpen(false)}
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
    );
  }

  if (forwardingMessage !== null) {
    return (
      <ForwardPickerPanel
        overview={overview}
        onClose={() => setForwardingMessage(null)}
        onSelect={(destination) => {
          if (forwarding.current) return;
          forwarding.current = true;
          void forwardTo(destination).finally(() => {
            forwarding.current = false;
          });
        }}
      />
    );
  }

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      {/* Single title with no duplicate "Online" text; `actions` stays open for a future Huddle button. */}
      <NavigationBar
        title={{ text: rootId === null ? title : m(msg({ context: "screen title" })`Thread`) }}
        menu={
          rootId === null
            ? {
                title: m(msg("Conversation settings")),
                items: [
                  {
                    id: "settings",
                    icon: "magnifyingglass",
                    title: m(msg("Conversation settings & search")),
                    onPress: () => setSettingsOpen(true),
                  },
                  {
                    id: "mute",
                    icon: isMuted ? "bell" : "bell.slash",
                    title: isMuted ? m(msg("Unmute")) : m(msg("Mute")),
                    onPress: () =>
                      flipConversationMute({
                        key: props.conversationKey,
                        kind: conversationKind,
                        global: "dms-and-mentions",
                      }),
                  },
                  {
                    id: "pin",
                    icon: isPinned ? "pin.slash" : "pin",
                    title: isPinned ? m(msg("Unpin conversation")) : m(msg("Pin conversation")),
                    onPress: () => flipPinnedConversation(props.conversationKey),
                  },
                ],
              }
            : undefined
        }
      />
      <ScrollPage
        gap={4}
        paddingTop={8}
        paddingBottom={16}
        paddingHorizontal={16}
        footer={
          <View>
            {failure === null ? null : (
              <Text
                fontSize={14}
                color={theme.danger}
                numberOfLines={0}
                layout={{ paddingLeft: 16, paddingRight: 16 }}
              >
                {failure}
              </Text>
            )}
            {/* Pinned directly above the composer so it never floats under the last message. */}
            <TypingStrip live={live} overview={overview} />
            <View
              layout={{ gap: 8, padding: 12, paddingBottom: 12 + bottomInset }}
              style={{ background: theme.groupedCard }}
            >
              {readOnly ? (
                <Text fontSize={14} color={theme.muted} numberOfLines={0}>
                  {m(msg("This channel is archived. Its messages are kept, but no one can post."))}
                </Text>
              ) : mustJoin && groupId !== null ? (
                <Button
                  tone="primary"
                  label={m(msg("Join channel"))}
                  onPress={() =>
                    void run({ _tag: "join", groupId }, m(msg("Couldn't join the channel.")))
                  }
                />
              ) : (
                <>
                  {editing === null ? null : (
                    <View
                      layout={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                      }}
                    >
                      <Text fontSize={12} color={theme.muted}>
                        {m(msg("Editing message"))}
                      </Text>
                      <Button
                        compact
                        label={m(msg("Cancel"))}
                        onPress={() => {
                          setEditing(null);
                          changeDraft(activity.drafts.get(id)?.text ?? "");
                          setComposerKey((key) => key + 1);
                        }}
                      />
                    </View>
                  )}
                  {replyingTo === null || editing !== null ? null : (
                    <View
                      layout={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        padding: 8,
                        gap: 8,
                      }}
                      style={{ background: theme.subtle, cornerRadius: 10 }}
                    >
                      <View layout={{ flex: 1, gap: 2 }}>
                        <Text fontSize={12} fontWeight="semibold" color={theme.foreground}>
                          {m(
                            msg`Replying to ${{ name: displayName(replyingTo.author, overview.people) }}`,
                          )}
                        </Text>
                        <Text fontSize={12} color={theme.muted} numberOfLines={1}>
                          {quoteExcerpt(replyingTo.content)}
                        </Text>
                      </View>
                      <Pressable onPress={() => setReplyingTo(null)}>
                        <Text fontSize={13} color={theme.muted}>
                          {"✕"}
                        </Text>
                      </Pressable>
                    </View>
                  )}
                  {suggestions.length === 0 ? null : (
                    <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                      {suggestions.map((person) => (
                        <Pressable
                          key={person.pubkey}
                          onPress={() => {
                            setDraft(completeMention(draft, person.displayName));
                            setComposerKey((key) => key + 1);
                          }}
                          layout={{
                            paddingLeft: 10,
                            paddingRight: 10,
                            paddingTop: 4,
                            paddingBottom: 4,
                          }}
                          style={{ background: theme.subtle, cornerRadius: 14 }}
                        >
                          <Text fontSize={14} color={theme.foreground}>
                            {`@${person.displayName}`}
                          </Text>
                        </Pressable>
                      ))}
                    </View>
                  )}
                  {rootId === null || editing !== null ? null : (
                    <Pressable onPress={() => setAlsoToChannel((value) => !value)}>
                      <Text fontSize={14} color={theme.secondary}>
                        {`${alsoToChannel ? "☑" : "☐"} ${channel?.kind === "dm" ? m(msg("Also send to the conversation")) : m(msg("Also send to the channel"))}`}
                      </Text>
                    </Pressable>
                  )}
                  <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                    <TextInput
                      key={composerKey}
                      ref={focusComposer === true ? focusOnMount : null}
                      multiline
                      defaultValue={draft}
                      placeholder={rootId === null ? m(msg("Message")) : m(msg("Reply"))}
                      onTextChanged={(change) => {
                        setDraft(change.text);
                        if (change.text.trim().length > 0) notifyTyping();
                      }}
                      layout={{ flex: 1, minHeight: 40 }}
                    />
                    <Button
                      compact
                      tone="primary"
                      label={editing === null ? m(msg("Send")) : m(msg("Save"))}
                      disabled={draft.trim().length === 0}
                      onPress={() => void send()}
                    />
                  </View>
                  <FormatRow
                    canMention={!confidential}
                    onMention={triggerMention}
                    onFormat={applyFormat}
                  />
                </>
              )}
            </View>
          </View>
        }
      >
        {lastPage?.hasMore === true ? (
          <Button
            key="older"
            compact
            label={m(msg("Load earlier"))}
            onPress={() => void loadOlder()}
          />
        ) : null}
        {confidential ? (
          <Text key="e2ee" fontSize={13} color={theme.muted} numberOfLines={0}>
            {m(msg("End-to-end encrypted. Only you and this person can read it."))}
          </Text>
        ) : null}
        {shown.flatMap((item, index) =>
          item.kind === "activity"
            ? []
            : [
                <MessageBlock
                  key={item.id}
                  message={item.message}
                  overview={overview}
                  avatar={avatarOf(item.message.author)}
                  startsRun={startsMessageRun(
                    previousMessage(shown[index - 1]),
                    item.message,
                    overview.people,
                  )}
                  replies={
                    rootId === null && groupId !== null ? threadReplyCount(items, item.message) : 0
                  }
                  saved={savedIds.has(item.message.id)}
                  canReact={!readOnly && groupId !== null}
                  canThread={!readOnly && groupId !== null && rootId === null}
                  canForward={groupId !== null}
                  readOnly={readOnly}
                  onOpenThread={() => openThread(item.message.id)}
                  onQuoteReply={() => {
                    setEditing(null);
                    setReplyingTo(item.message);
                  }}
                  onForward={() => setForwardingMessage(item.message)}
                  onCopyText={() => {
                    copyText(item.message.content);
                    briefToast(m(msg("Copied")));
                  }}
                  onCopyLink={() => {
                    copyText(
                      messagingMessageLink({
                        environmentId,
                        conversationKey: props.conversationKey,
                        messageId: item.message.id,
                        rootId,
                      }),
                    );
                    briefToast(m(msg("Link copied")));
                  }}
                  onReact={(emoji) => {
                    if (groupId === null) return;
                    void run(
                      reactionToggleAction({
                        groupId,
                        message: item.message,
                        emoji,
                        clientOperationId: newClientOperationId(),
                      }),
                      m(msg("Couldn't react.")),
                    );
                  }}
                  onToggleSave={() => {
                    const saved = flipSavedMessage({
                      ...messageReference({
                        message: item.message,
                        conversationKey: props.conversationKey,
                        overview,
                      }),
                      savedAt: Date.now(),
                    });
                    briefToast(saved ? m(msg("Saved")) : m(msg("Removed from saved")));
                  }}
                  onEdit={() => {
                    setReplyingTo(null);
                    setEditing(item.message);
                    changeDraft(item.message.content);
                    setComposerKey((key) => key + 1);
                  }}
                  onDelete={() => void confirmDelete(item.message)}
                  onMarkUnread={() => {
                    void run(
                      markUnreadAction({ conversation, items, messageId: item.message.id }),
                      m(msg("Couldn't mark it unread.")),
                    );
                  }}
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
                      m(msg("Couldn't send your answer.")),
                    );
                  }}
                />,
              ],
        )}
      </ScrollPage>
    </View>
  );
}

function previousMessage(item: MessagingTimelineItem | undefined) {
  return item?.kind === "message" ? item.message : undefined;
}

function MessageBlock(props: {
  readonly message: TeamRelayChatMessage;
  readonly overview: TeamRelayChatOverview;
  readonly avatar: PingAvatarFace;
  /** First of a run from one person: shows the avatar and name. */
  readonly startsRun: boolean;
  readonly replies: number;
  readonly saved: boolean;
  readonly canReact: boolean;
  readonly canThread: boolean;
  readonly canForward: boolean;
  readonly readOnly: boolean;
  readonly onOpenThread: () => void;
  readonly onQuoteReply: () => void;
  readonly onForward: () => void;
  readonly onCopyText: () => void;
  readonly onCopyLink: () => void;
  readonly onReact: (emoji: string) => void;
  readonly onToggleSave: () => void;
  readonly onEdit: () => void;
  readonly onDelete: () => void;
  readonly onMarkUnread: () => void;
  readonly onAnswer: (decision: "accept" | "decline") => void;
}) {
  const { message, overview } = props;
  const m = useMessages();
  const theme = useTheme();
  const mine = message.author === overview.me;
  const mentionsMe = message.mentions?.includes(overview.me) === true;
  const quoted = parseQuotedReply(message.content);
  const body = quoted === null ? message.content : quoted.body;
  const tags = [
    ...(message.edited ? [m(msg({ context: "label on a message that was changed" })`edited`)] : []),
    ...(message.sentByAgent
      ? [
          m(
            msg({
              context: "label on a chat message an AI agent sent for a person",
            })`sent by agent`,
          ),
        ]
      : []),
    ...(message.pinned ? [m(msg("Pinned"))] : []),
    ...(props.saved ? [m(msg("Saved"))] : []),
  ];
  const reactions = (message.reactions ?? [])
    .map((reaction) => `${reaction.emoji} ${reaction.count}`)
    .join("  ");

  const menuItems = (): ReadonlyArray<MenuEntry> => [
    ...(props.canReact
      ? [
          {
            id: "react-group",
            title: m(msg("React")),
            children: QUICK_REACTIONS.map((emoji) => ({ id: `react:${emoji}`, title: emoji })),
          },
        ]
      : []),
    ...(!props.readOnly ? [{ id: "reply", title: m(msg("Reply")) }] : []),
    ...(props.canThread ? [{ id: "thread", title: m(msg("Reply in thread")) }] : []),
    ...(props.canForward ? [{ id: "forward", title: m(msg("Forward")) }] : []),
    ...(message.content.trim().length > 0 ? [{ id: "copy", title: m(msg("Copy text")) }] : []),
    { id: "copy-link", title: m(msg("Copy link")) },
    { id: "save", title: props.saved ? m(msg("Remove from saved")) : m(msg("Save message")) },
    { id: "unread", title: m(msg("Mark unread")) },
    ...(mine && props.canReact
      ? [
          { id: "edit", title: m(msg("Edit")) },
          { id: "delete", title: m(msg("Delete")), destructive: true },
        ]
      : []),
  ];

  const handleMenu = (id: string) => {
    if (id.startsWith("react:")) return props.onReact(id.slice("react:".length));
    if (id === "reply") return props.onQuoteReply();
    if (id === "thread") return props.onOpenThread();
    if (id === "forward") return props.onForward();
    if (id === "copy") return props.onCopyText();
    if (id === "copy-link") return props.onCopyLink();
    if (id === "save") return props.onToggleSave();
    if (id === "unread") return props.onMarkUnread();
    if (id === "edit") return props.onEdit();
    if (id === "delete") return props.onDelete();
  };

  return (
    <ContextMenu items={menuItems} onSelect={handleMenu}>
      <View
        layout={{
          flexDirection: "row",
          gap: 10,
          paddingTop: props.startsRun ? 8 : 2,
          paddingBottom: 2,
          paddingLeft: 8,
          paddingRight: 8,
        }}
        style={mentionsMe ? { background: theme.subtle, cornerRadius: 12 } : undefined}
      >
        <View layout={{ width: 36 }}>
          {props.startsRun ? <PingAvatar avatar={props.avatar} size={36} /> : null}
        </View>
        <View layout={{ flex: 1, gap: 4 }}>
          <View layout={{ gap: 2 }}>
            {props.startsRun ? (
              <Text fontSize={14} fontWeight="semibold" color={theme.foreground}>
                {[displayName(message.author, overview.people), ...tags].join(" · ")}
              </Text>
            ) : null}
            {quoted === null ? null : (
              <View
                layout={{
                  gap: 2,
                  paddingLeft: 10,
                  paddingRight: 10,
                  paddingTop: 6,
                  paddingBottom: 6,
                }}
                style={{ background: theme.subtle, cornerRadius: 8 }}
              >
                <Text fontSize={12} fontWeight="semibold" color={theme.secondary}>
                  {quoted.author}
                </Text>
                <Text fontSize={12} color={theme.muted} numberOfLines={2}>
                  {quoted.excerpt}
                </Text>
              </View>
            )}
            {body.length > 0 ? (
              <Markdown
                variant="chatMessage"
                text={messageMarkdown(body)}
                onLinkPress={openMessageLink}
              />
            ) : null}
            {message.attachments.map((attachment) => (
              <Text key={attachment.sha256} fontSize={14} color={theme.secondary}>
                {`📎 ${attachment.name}`}
              </Text>
            ))}
            {reactions.length > 0 ? (
              <Text fontSize={13} color={theme.secondary}>
                {reactions}
              </Text>
            ) : null}
            {!props.startsRun && tags.length > 0 ? (
              <Text fontSize={12} color={theme.muted}>
                {tags.join(" · ")}
              </Text>
            ) : null}
          </View>
          {message.approval?.askers.includes(overview.me) === true ? (
            <View layout={{ flexDirection: "row", gap: 8 }}>
              <Button
                compact
                tone="primary"
                label={m(msg("Approve"))}
                onPress={() => props.onAnswer("accept")}
              />
              <Button compact label={m(msg("Decline"))} onPress={() => props.onAnswer("decline")} />
            </View>
          ) : null}
          {props.replies > 0 ? (
            <Pressable onPress={props.onOpenThread}>
              <Text fontSize={14} color={theme.primary}>
                {m(
                  msg`${plural(
                    { count: props.replies },
                    {
                      one: part`${{ count: props.replies }} reply`,
                      other: part`${{ count: props.replies }} replies`,
                    },
                  )}`,
                )}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    </ContextMenu>
  );
}
