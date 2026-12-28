import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import {
  channelTimeline,
  displayName,
  draftMentions,
  markUnreadAction,
  mergeConversation,
  newClientOperationId,
  parseConversationKey,
  reactionToggleAction,
  readCursorAction,
  threadReplyCount,
  threadTimeline,
  type MessagingTimelineItem,
} from "@t3tools/client-runtime/state/team-relay-messaging";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  TeamRelayChatAction,
  TeamRelayChatMessage,
  TeamRelayChatOverview,
  TeamRelayConversation,
} from "@t3tools/contracts/teamRelayChat";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { teamRelayEnvironment } from "./messagingState.ts";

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

function Conversation(props: {
  readonly environmentId: EnvironmentId;
  readonly conversationKey: string;
  readonly conversation: TeamRelayConversation;
  readonly overview: TeamRelayChatOverview;
  readonly rootId: string | null;
}) {
  const { environmentId, conversation, overview, rootId } = props;
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const newest = AsyncResult.getOrElse(
    useAtomValue(teamRelayEnvironment.chatHistory({ environmentId, input: { conversation } })),
    () => null,
  );
  const live = AsyncResult.getOrElse(
    useAtomValue(teamRelayEnvironment.chatLive({ environmentId, input: { conversation } })),
    () => null,
  );
  const [selected, setSelected] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [composerKey, setComposerKey] = useState(0);
  const [alsoToChannel, setAlsoToChannel] = useState(false);
  const [operationId, setOperationId] = useState(newClientOperationId);
  const lastReadSent = useRef<string | null>(null);

  const channel =
    conversation._tag === "group"
      ? overview.channels.find((candidate) => candidate.groupId === conversation.groupId)
      : undefined;
  const groupId = conversation._tag === "group" ? conversation.groupId : null;
  const items = mergeConversation(newest ? [newest] : [], live);
  const shown: ReadonlyArray<MessagingTimelineItem> =
    rootId === null
      ? channelTimeline(items)
      : threadTimeline(items, rootId).map((message) => ({
          kind: "message" as const,
          id: message.id,
          message,
        }));
  const title =
    conversation._tag === "confidential"
      ? displayName(conversation.peer, overview.people)
      : (channel?.name ?? "");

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
  useEffect(() => {
    // `read` is rebuilt every render; only a new newest message sends it again.
    if (read === null || readKey === null || lastReadSent.current === readKey) return;
    lastReadSent.current = readKey;
    void runAtomCommand(
      appAtomRegistry,
      teamRelayEnvironment.chatAction,
      { environmentId, input: read },
      { reportFailure: false },
    );
  }, [environmentId, lastReadSent, read, readKey]);

  const openThread = (messageId: string) =>
    navigation.push("MessagingConversation", {
      environmentId,
      conversationKey: props.conversationKey,
      thread: messageId,
    });

  const send = async () => {
    const content = draft.trim();
    if (content.length === 0) return;
    const sent =
      conversation._tag === "confidential"
        ? await run(
            {
              _tag: "sendConfidential",
              peer: conversation.peer,
              content,
              clientOperationId: operationId,
            },
            m(msg("Couldn't send the message.")),
          )
        : await run(
            {
              _tag: "post",
              groupId: conversation.groupId,
              content,
              clientOperationId: operationId,
              ...(conversation._tag === "group"
                ? (() => {
                    const mentions = draftMentions(content, overview);
                    return mentions.length > 0 ? { mentions } : {};
                  })()
                : {}),
              ...(rootId === null ? {} : { rootId, alsoToChannel }),
            },
            m(msg("Couldn't send the message.")),
          );
    if (sent === null) return;
    setDraft("");
    setComposerKey((key) => key + 1);
    setOperationId(newClientOperationId());
  };

  const readOnly = channel?.archived === true;
  const mustJoin = channel !== undefined && !channel.member;

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{ text: rootId === null ? title : m(msg({ context: "screen title" })`Thread`) }}
      />
      <ScrollPage gap={4} paddingTop={8} paddingBottom={16} paddingHorizontal={16}>
        {conversation._tag === "confidential" ? (
          <Text key="e2ee" fontSize={13} color={theme.muted} numberOfLines={0}>
            {m(msg("End-to-end encrypted. Only you and this person can read it."))}
          </Text>
        ) : null}
        {shown.flatMap((item) =>
          item.kind === "activity"
            ? []
            : [
                <MessageBlock
                  key={item.id}
                  message={item.message}
                  overview={overview}
                  replies={
                    rootId === null && groupId !== null ? threadReplyCount(items, item.message) : 0
                  }
                  selected={selected === item.id}
                  canAct={!readOnly && groupId !== null}
                  canThread={groupId !== null && rootId === null}
                  onSelect={() => setSelected((current) => (current === item.id ? null : item.id))}
                  onOpenThread={() => openThread(item.message.id)}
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
                  onDelete={() => {
                    if (groupId === null) return;
                    setSelected(null);
                    void run(
                      {
                        _tag: "delete",
                        groupId,
                        eventId: item.message.id,
                        clientOperationId: newClientOperationId(),
                      },
                      m(msg("Couldn't delete the message.")),
                    );
                  }}
                  onMarkUnread={() => {
                    setSelected(null);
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
      <View layout={{ gap: 8, padding: 12 }} style={{ background: theme.groupedCard }}>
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
            {rootId === null ? null : (
              <Pressable onPress={() => setAlsoToChannel((value) => !value)}>
                <Text fontSize={14} color={theme.secondary}>
                  {`${alsoToChannel ? "☑" : "☐"} ${m(msg("Also send to the channel"))}`}
                </Text>
              </Pressable>
            )}
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <TextInput
                key={composerKey}
                multiline
                placeholder={rootId === null ? m(msg("Message")) : m(msg("Reply"))}
                onTextChanged={(change) => setDraft(change.text)}
                layout={{ flex: 1, minHeight: 40 }}
              />
              <Button
                compact
                tone="primary"
                label={m(msg("Send"))}
                disabled={draft.trim().length === 0}
                onPress={() => void send()}
              />
            </View>
          </>
        )}
      </View>
    </View>
  );
}

function MessageBlock(props: {
  readonly message: TeamRelayChatMessage;
  readonly overview: TeamRelayChatOverview;
  readonly replies: number;
  readonly selected: boolean;
  readonly canAct: boolean;
  readonly canThread: boolean;
  readonly onSelect: () => void;
  readonly onOpenThread: () => void;
  readonly onReact: (emoji: string) => void;
  readonly onDelete: () => void;
  readonly onMarkUnread: () => void;
  readonly onAnswer: (decision: "accept" | "decline") => void;
}) {
  const { message, overview } = props;
  const m = useMessages();
  const theme = useTheme();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const mine = message.author === overview.me;
  const mentionsMe = message.mentions?.includes(overview.me) === true;
  const reactions = (message.reactions ?? [])
    .map((reaction) => `${reaction.emoji} ${reaction.count}`)
    .join("  ");
  return (
    <View
      layout={{ gap: 4, paddingTop: 8, paddingBottom: 8, paddingLeft: 8, paddingRight: 8 }}
      style={
        props.selected || mentionsMe ? { background: theme.subtle, cornerRadius: 12 } : undefined
      }
    >
      <Pressable onPress={props.onSelect}>
        <View layout={{ gap: 2 }}>
          <Text fontSize={14} fontWeight="semibold" color={theme.foreground}>
            {[
              displayName(message.author, overview.people),
              ...(message.edited
                ? [m(msg({ context: "label on a message that was changed" })`edited`)]
                : []),
              ...(message.sentByAgent
                ? [
                    m(
                      msg({
                        context: "label on a chat message an AI agent sent for a person",
                      })`sent by agent`,
                    ),
                  ]
                : []),
            ].join(" · ")}
          </Text>
          {message.content.length > 0 ? (
            <Text fontSize={16} color={theme.foreground} numberOfLines={0}>
              {message.content}
            </Text>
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
        </View>
      </Pressable>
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
            {m(msg`${{ count: props.replies }} replies`)}
          </Text>
        </Pressable>
      ) : null}
      {props.selected && props.canAct ? (
        <View layout={{ gap: 8, paddingTop: 4 }}>
          <View layout={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
            {QUICK_REACTIONS.map((emoji) => (
              <Pressable
                key={emoji}
                onPress={() => props.onReact(emoji)}
                layout={{ paddingLeft: 8, paddingRight: 8, paddingTop: 4, paddingBottom: 4 }}
                style={{ background: theme.groupedCard, cornerRadius: 14 }}
              >
                <Text fontSize={16}>{emoji}</Text>
              </Pressable>
            ))}
          </View>
          <View layout={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
            {props.canThread ? (
              <Button compact label={m(msg("Reply in thread"))} onPress={props.onOpenThread} />
            ) : null}
            <Button compact label={m(msg("Mark unread"))} onPress={props.onMarkUnread} />
            {mine ? (
              <Button
                compact
                tone="danger"
                label={confirmDelete ? m(msg("Delete for everyone?")) : m(msg("Delete"))}
                onPress={() => (confirmDelete ? props.onDelete() : setConfirmDelete(true))}
              />
            ) : null}
          </View>
          {confirmDelete ? (
            <Text fontSize={13} color={theme.muted} numberOfLines={0}>
              {m(
                msg(
                  "People in this conversation won't see it any more. Your organization keeps the original for its records.",
                ),
              )}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
