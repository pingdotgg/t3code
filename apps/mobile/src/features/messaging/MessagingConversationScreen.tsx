import {
  MESSAGING_ATTACHMENT_MAX_BYTES,
  channelTimeline,
  completeMention,
  displayName,
  draftMentions,
  markUnreadAction,
  mentionQuery,
  mergeConversation,
  newClientOperationId,
  otherPeople,
  parseConversationKey,
  reactionToggleAction,
  readCursorAction,
  threadReplyCount,
  threadTimeline,
  type MessagingTimelineItem,
} from "@t3tools/client-runtime/state/team-relay-messaging";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type TeamRelayAttachment,
  type TeamRelayChatAction,
  type TeamRelayChatHistory,
  type TeamRelayChatMessage,
  type TeamRelayChatOverview,
  type TeamRelayConversation,
} from "@t3tools/contracts/teamRelayChat";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { getDocumentAsync } from "expo-document-picker";
import { File, Paths } from "expo-file-system";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Pressable, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { Notice } from "../../components/ui/Notice";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { cn } from "../../lib/cn";
import { shareFileFromSource } from "../../lib/shareFileFromSource";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { chatFailure, teamRelayEnvironment } from "./messagingState";

export type MessagingConversationParams = {
  readonly environmentId: string;
  readonly conversationKey: string;
  /** A thread's first message: the screen shows that thread. */
  readonly thread?: string;
};

const QUICK_REACTIONS = ["👍", "❤️", "😂", "🎉", "👀", "✅"] as const;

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
      <EmptyState
        variant="plain"
        title={gt`Conversation not found`}
        detail={gt`This link doesn't point to a conversation.`}
      />
    );
  }
  if (overview.data === null) {
    return overview.error === null ? null : (
      <EmptyState variant="plain" title={gt`Messaging is unavailable`} detail={overview.error} />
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
  const newest = useEnvironmentQuery(
    teamRelayEnvironment.chatHistory({ environmentId, input: { conversation } }),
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
  const [selected, setSelected] = useState<string | null>(null);
  const [editing, setEditing] = useState<TeamRelayChatMessage | null>(null);
  const lastReadSent = useRef<string | null>(null);

  const channel =
    conversation._tag === "group"
      ? overview.channels.find((candidate) => candidate.groupId === conversation.groupId)
      : undefined;
  const groupId = conversation._tag === "group" ? conversation.groupId : null;
  const confidential = conversation._tag === "confidential";
  const pages = newest.data ? [newest.data, ...older] : older;
  const items = mergeConversation(pages, live.data);
  const lastPage = older.at(-1) ?? newest.data;
  const title = confidential
    ? displayName(conversation.peer, overview.people)
    : channel?.kind === "dm"
      ? channel.members
          .filter((member) => member !== overview.me)
          .map((member) => displayName(member, overview.people))
          .join(", ")
      : (channel?.name ?? "");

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
    // `read` is rebuilt every render; only a new newest message sends it again.
    if (read === null || readKey === null || lastReadSent.current === readKey) return;
    lastReadSent.current = readKey;
    void act({ environmentId, input: read });
  }, [act, environmentId, lastReadSent, read, readKey]);

  const loadOlder = async () => {
    const oldest = items.find((item) => item.kind === "message");
    const result = await fetchPage({
      environmentId,
      input: {
        conversation,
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

  const shown: ReadonlyArray<MessagingTimelineItem> =
    rootId === null
      ? channelTimeline(items)
      : threadTimeline(items, rootId).map((message) => ({
          kind: "message" as const,
          id: message.id,
          message,
        }));
  const readOnly = channel?.archived === true;
  const mustJoin = channel !== undefined && !channel.member;

  return (
    <View className="flex-1 bg-background">
      <NativeStackScreenOptions
        options={{
          title:
            rootId === null ? title : gt({ context: "screen title, one message thread" })`Thread`,
        }}
      />
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{ paddingBottom: 16 }}
      >
        {lastPage?.hasMore && rootId === null ? (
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
        {shown.length === 0 && newest.data !== null ? (
          <Text className="px-5 py-6 text-center text-sm text-foreground-muted">
            {gt`No messages yet.`}
          </Text>
        ) : null}
        {shown.map((item) =>
          item.kind === "activity" ? null : (
            <MessageRow
              key={item.id}
              message={item.message}
              overview={overview}
              replies={
                rootId === null && groupId !== null ? threadReplyCount(items, item.message) : 0
              }
              selected={selected === item.id}
              onSelect={() => setSelected((current) => (current === item.id ? null : item.id))}
              onOpenThread={() =>
                navigation.dispatch(
                  StackActions.push("MessagingConversation", {
                    environmentId,
                    conversationKey: props.conversationKey,
                    thread: item.message.id,
                  }),
                )
              }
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
            >
              {selected === item.id && !readOnly ? (
                <MessageActions
                  message={item.message}
                  mine={item.message.author === overview.me}
                  canReact={groupId !== null}
                  canThread={groupId !== null && rootId === null}
                  onReact={(emoji) => {
                    if (groupId === null) return;
                    void run(
                      reactionToggleAction({
                        groupId,
                        message: item.message,
                        emoji,
                        clientOperationId: newClientOperationId(),
                      }),
                      gt`Couldn't react.`,
                    );
                  }}
                  onThread={() =>
                    navigation.dispatch(
                      StackActions.push("MessagingConversation", {
                        environmentId,
                        conversationKey: props.conversationKey,
                        thread: item.message.id,
                      }),
                    )
                  }
                  onEdit={() => {
                    setEditing(item.message);
                    setSelected(null);
                  }}
                  onDelete={() => {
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
                            setSelected(null);
                            void run(
                              {
                                _tag: "delete",
                                groupId,
                                eventId: item.message.id,
                                clientOperationId: newClientOperationId(),
                              },
                              gt`Couldn't delete the message.`,
                            );
                          },
                        },
                      ],
                    );
                  }}
                  onMarkUnread={() => {
                    setSelected(null);
                    void run(
                      markUnreadAction({ conversation, items, messageId: item.message.id }),
                      gt`Couldn't mark it unread.`,
                    );
                  }}
                />
              ) : null}
            </MessageRow>
          ),
        )}
      </ScreenScrollView>
      {failure === null ? null : (
        <Notice
          tone="danger"
          message={failure}
          onDismiss={() => setFailure(null)}
          dismissLabel={gt`Dismiss`}
        />
      )}
      <View style={{ paddingBottom: insets.bottom }} className="border-t border-border-subtle">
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
          <Composer
            key={editing?.id ?? "new"}
            overview={overview}
            confidential={confidential}
            inThread={rootId !== null}
            editing={editing}
            busy={busy}
            onCancelEdit={() => setEditing(null)}
            onUpload={async (file) =>
              groupId === null
                ? null
                : ((await run({ _tag: "upload", groupId, ...file }, gt`Couldn't attach the file.`))
                    ?.attachment ?? null)
            }
            onSend={async ({
              content,
              attachments,
              mentions,
              alsoToChannel,
              clientOperationId,
            }) => {
              if (editing !== null && groupId !== null) {
                const done = await run(
                  { _tag: "edit", groupId, eventId: editing.id, content, clientOperationId },
                  gt`Couldn't save the edit.`,
                );
                if (done !== null) setEditing(null);
                return done !== null;
              }
              if (conversation._tag === "confidential") {
                return (
                  (await run(
                    {
                      _tag: "sendConfidential",
                      peer: conversation.peer,
                      content,
                      clientOperationId,
                    },
                    gt`Couldn't send the message.`,
                  )) !== null
                );
              }
              return (
                (await run(
                  {
                    _tag: "post",
                    groupId: conversation.groupId,
                    content,
                    clientOperationId,
                    ...(attachments.length > 0 ? { attachments } : {}),
                    ...(mentions.length > 0 ? { mentions } : {}),
                    ...(rootId === null ? {} : { rootId, alsoToChannel }),
                  },
                  gt`Couldn't send the message.`,
                )) !== null
              );
            }}
          />
        )}
      </View>
    </View>
  );
}

function MessageRow(props: {
  readonly message: TeamRelayChatMessage;
  readonly overview: TeamRelayChatOverview;
  readonly replies: number;
  readonly selected: boolean;
  readonly onSelect: () => void;
  readonly onOpenThread: () => void;
  readonly onDownload: (attachment: TeamRelayAttachment) => void;
  readonly onAnswer: (decision: "accept" | "decline") => void;
  readonly children?: ReactNode;
}) {
  const { message, overview } = props;
  const gt = useGT();
  const author = displayName(message.author, overview.people);
  const mentionsMe = message.mentions?.includes(overview.me) === true;
  const canAnswer = message.approval?.askers.includes(overview.me) === true;
  return (
    <View className={cn("px-5 py-2", (props.selected || mentionsMe) && "bg-subtle")}>
      <Pressable
        accessibilityRole="button"
        accessibilityHint={gt`Shows actions for this message`}
        onPress={props.onSelect}
        className="gap-0.5"
      >
        <View className="flex-row items-baseline gap-2">
          <Text className="font-t3-bold text-sm text-foreground">{author}</Text>
          <Text className="text-xs text-foreground-muted">
            <RelativeTime timestamp={new Date(message.createdAt * 1000).toISOString()} />
            {message.edited
              ? ` · ${gt({ context: "label on a message that was changed" })`edited`}`
              : ""}
            {message.sentByAgent
              ? ` · ${gt({ context: "label on a chat message an AI agent sent for a person" })`sent by agent`}`
              : ""}
          </Text>
        </View>
        {message.content.length > 0 ? (
          <Text selectable className="text-base text-foreground">
            {message.content}
          </Text>
        ) : null}
      </Pressable>
      {message.attachments.map((attachment) => (
        <Pressable
          key={attachment.sha256}
          accessibilityRole="button"
          accessibilityLabel={gt`Download ${{ name: attachment.name }}`}
          onPress={() => props.onDownload(attachment)}
          className="mt-1 self-start rounded-lg border border-border-subtle px-3 py-2 active:bg-subtle"
        >
          <Text className="text-sm text-foreground">📎 {attachment.name}</Text>
        </Pressable>
      ))}
      {message.reactions && message.reactions.length > 0 ? (
        <View className="mt-1 flex-row flex-wrap gap-1">
          {message.reactions.map((reaction) => (
            <View
              key={reaction.emoji}
              className={cn(
                "rounded-full border px-2 py-0.5",
                reaction.myEventId === undefined
                  ? "border-border-subtle"
                  : "border-primary bg-primary/10",
              )}
            >
              <Text className="text-xs text-foreground">
                {reaction.emoji} {reaction.count}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
      {canAnswer ? (
        <View className="mt-2 flex-row gap-2">
          <Button label={gt`Approve`} size="compact" onPress={() => props.onAnswer("accept")} />
          <Button
            label={gt`Decline`}
            tone="secondary"
            size="compact"
            onPress={() => props.onAnswer("decline")}
          />
        </View>
      ) : null}
      {props.replies > 0 ? (
        <Pressable
          accessibilityRole="link"
          onPress={props.onOpenThread}
          className="mt-1 self-start"
        >
          <Text className="text-sm text-primary">{gt`${{ count: props.replies }} replies`}</Text>
        </Pressable>
      ) : null}
      {props.children}
    </View>
  );
}

function MessageActions(props: {
  readonly message: TeamRelayChatMessage;
  readonly mine: boolean;
  readonly canReact: boolean;
  readonly canThread: boolean;
  readonly onReact: (emoji: string) => void;
  readonly onThread: () => void;
  readonly onEdit: () => void;
  readonly onDelete: () => void;
  readonly onMarkUnread: () => void;
}) {
  const gt = useGT();
  return (
    <View className="mt-2 gap-2">
      {props.canReact ? (
        <View className="flex-row flex-wrap gap-1">
          {QUICK_REACTIONS.map((emoji) => (
            <Pressable
              key={emoji}
              accessibilityRole="button"
              accessibilityLabel={gt`React with ${{ emoji }}`}
              onPress={() => props.onReact(emoji)}
              className="rounded-full border border-border-subtle px-2 py-1 active:bg-subtle"
            >
              <Text className="text-base">{emoji}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
      <View className="flex-row flex-wrap gap-2">
        {props.canThread ? (
          <Button
            label={gt`Reply in thread`}
            tone="secondary"
            size="compact"
            onPress={props.onThread}
          />
        ) : null}
        <Button
          label={gt`Mark unread`}
          tone="secondary"
          size="compact"
          onPress={props.onMarkUnread}
        />
        {props.mine && props.canReact ? (
          <>
            <Button label={gt`Edit`} tone="secondary" size="compact" onPress={props.onEdit} />
            <Button label={gt`Delete`} tone="danger" size="compact" onPress={props.onDelete} />
          </>
        ) : null}
      </View>
    </View>
  );
}

function Composer(props: {
  readonly overview: TeamRelayChatOverview;
  readonly confidential: boolean;
  readonly inThread: boolean;
  readonly editing: TeamRelayChatMessage | null;
  readonly busy: boolean;
  readonly onCancelEdit: () => void;
  readonly onUpload: (file: {
    readonly name: string;
    readonly mime: string;
    readonly dataBase64: string;
  }) => Promise<TeamRelayAttachment | null>;
  readonly onSend: (send: {
    readonly content: string;
    readonly attachments: ReadonlyArray<TeamRelayAttachment>;
    readonly mentions: ReadonlyArray<string>;
    readonly alsoToChannel: boolean;
    readonly clientOperationId: string;
  }) => Promise<boolean>;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState(props.editing?.content ?? "");
  const [attachments, setAttachments] = useState<ReadonlyArray<TeamRelayAttachment>>([]);
  const [alsoToChannel, setAlsoToChannel] = useState(false);
  // Kept across a failed send so the retry reuses it and can't post twice.
  const [operationId, setOperationId] = useState(newClientOperationId);
  const query = mentionQuery(draft);
  const suggestions =
    query === null || props.confidential
      ? []
      : otherPeople(props.overview)
          .filter((person) => person.displayName.toLowerCase().startsWith(query.toLowerCase()))
          .slice(0, 5);
  const canSend = (draft.trim().length > 0 || attachments.length > 0) && !props.busy;

  const attach = async () => {
    const result = await getDocumentAsync({ copyToCacheDirectory: true });
    const asset = result.canceled ? undefined : result.assets[0];
    if (asset === undefined) return;
    if ((asset.size ?? 0) > MESSAGING_ATTACHMENT_MAX_BYTES) {
      Dialog.alert(gt`File too large`, gt`Files up to 10 MB can be sent from a phone.`);
      return;
    }
    const dataBase64 = await new File(asset.uri).base64();
    const uploaded = await props.onUpload({
      name: asset.name,
      mime: asset.mimeType ?? "application/octet-stream",
      dataBase64,
    });
    if (uploaded !== null) setAttachments((current) => [...current, uploaded]);
  };

  const send = async () => {
    const sent = await props.onSend({
      content: draft.trim(),
      attachments,
      mentions: draftMentions(draft, props.overview),
      alsoToChannel,
      clientOperationId: operationId,
    });
    if (!sent) return;
    setDraft("");
    setAttachments([]);
    setOperationId(newClientOperationId());
  };

  return (
    <View className="gap-2 px-4 py-2">
      {props.editing === null ? null : (
        <View className="flex-row items-center justify-between">
          <Text className="text-xs text-foreground-muted">
            {gt`Editing. Others see the new text; your organization keeps the original.`}
          </Text>
          <Button label={gt`Cancel`} tone="text" size="compact" onPress={props.onCancelEdit} />
        </View>
      )}
      {suggestions.length === 0 ? null : (
        <View className="flex-row flex-wrap gap-1">
          {suggestions.map((person) => (
            <Pressable
              key={person.pubkey}
              accessibilityRole="button"
              onPress={() => setDraft(completeMention(draft, person.displayName))}
              className="rounded-full bg-subtle px-3 py-1 active:opacity-70"
            >
              <Text className="text-sm text-foreground">@{person.displayName}</Text>
            </Pressable>
          ))}
        </View>
      )}
      {attachments.length === 0 ? null : (
        <View className="flex-row flex-wrap gap-1">
          {attachments.map((attachment) => (
            <Pressable
              key={attachment.sha256}
              accessibilityRole="button"
              accessibilityLabel={gt`Remove ${{ name: attachment.name }}`}
              onPress={() =>
                setAttachments((current) =>
                  current.filter((entry) => entry.sha256 !== attachment.sha256),
                )
              }
              className="rounded-lg border border-border-subtle px-2 py-1"
            >
              <Text className="text-xs text-foreground">📎 {attachment.name} ✕</Text>
            </Pressable>
          ))}
        </View>
      )}
      {props.inThread && props.editing === null ? (
        <Pressable
          accessibilityRole="checkbox"
          accessibilityState={{ checked: alsoToChannel }}
          onPress={() => setAlsoToChannel((value) => !value)}
          className="flex-row items-center gap-2"
        >
          <Text className="text-sm text-foreground-secondary">
            {alsoToChannel ? "☑" : "☐"} {gt`Also send to the channel`}
          </Text>
        </Pressable>
      ) : null}
      <View className="flex-row items-end gap-2">
        {props.confidential || props.editing !== null ? null : (
          <Button
            label={gt`Attach`}
            accessibilityLabel={gt`Attach a file`}
            tone="secondary"
            size="compact"
            onPress={() => void attach()}
          />
        )}
        <TextInput
          accessibilityLabel={gt`Message`}
          className="max-h-32 min-h-10 flex-1 rounded-2xl border border-border-subtle px-3 py-2 text-base text-foreground"
          multiline
          placeholder={props.inThread ? gt`Reply` : gt`Message`}
          value={draft}
          onChangeText={setDraft}
        />
        <Button
          label={props.editing === null ? gt`Send` : gt`Save`}
          size="compact"
          disabled={!canSend}
          loading={props.busy}
          onPress={() => void send()}
        />
      </View>
    </View>
  );
}
