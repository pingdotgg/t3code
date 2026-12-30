import {
  mergeConversation,
  messagingConversationLevel,
  newClientOperationId,
  readCursorAction,
} from "@t3tools/client-runtime/state/team-relay-messaging";
import {
  createSharedThreadProjector,
  sharedThreadAccess,
  sharedThreadActionState,
  sharedThreadOlderCursor,
  sharedThreadOwnerName,
  sharedThreadRequests,
  sharedThreadStatus,
  type SharedThreadAccess,
} from "@t3tools/client-runtime/state/team-relay-shared-threads";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import {
  teamRelayConversationKey,
  type TeamRelayChatAction,
  type TeamRelayChatChannel,
  type TeamRelayChatHistory,
  type TeamRelayChatOverview,
  type TeamRelayConversation,
} from "@t3tools/contracts/teamRelayChat";
import { LegendList } from "@legendapp/list/react-native";
import { StackActions, useNavigation } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ComposerEditor } from "../../components/ComposerEditor";
import {
  ComposerSurface,
  useComposerChrome,
  useComposerTextStyle,
} from "../../components/ComposerSurface";
import { ComposerActionButton } from "../../components/ComposerToolbar";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenEmptyState } from "../../components/ui/ScreenEmptyState";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { usePresenceClock } from "../messaging/MessagingConversationHeader";
import { flipConversationMute, useMessagingPrefs } from "../messaging/messagingPrefsStore";
import { chatFailure, teamRelayEnvironment } from "../messaging/messagingState";
import { useComposerTextRole } from "../settings/appearance/useScaledTextRole";
import { ReadOnlyComposerBar } from "../threads/ReadOnlyComposerBar";
import { ReadOnlyAgentMessage, ReadOnlyUserMessage } from "../threads/ReadOnlyThreadMessage";

/** Drafts outlive the screen, so going back and returning keeps what was typed. */
const drafts = new Map<string, string>();

interface SharedThreadScreenProps {
  readonly environmentId: EnvironmentId;
  readonly overview: TeamRelayChatOverview;
  readonly channel: TeamRelayChatChannel;
}

/** A thread someone shared through Team Relay, as a normal thread. Key it by its group. */
export function SharedThreadScreen(props: SharedThreadScreenProps) {
  const gt = useGT();
  const navigation = useNavigation();
  if (props.channel.member) return <SharedThread {...props} />;
  return (
    <>
      <AppBar title={props.channel.name} onBack={() => navigation.goBack()} />
      <ScreenEmptyState
        title={gt`Thread unavailable`}
        detail={gt`It's no longer shared with you. Ask its owner to share it again.`}
      />
    </>
  );
}

function SharedThread({ environmentId, overview, channel }: SharedThreadScreenProps) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { groupId } = channel;
  const conversation: TeamRelayConversation = { _tag: "group", groupId };
  const newest = useEnvironmentQuery(
    teamRelayEnvironment.chatHistory({ environmentId, input: { conversation } }),
  );
  const live = useEnvironmentQuery(
    teamRelayEnvironment.chatLive({ environmentId, input: { conversation } }),
  );
  const fetchPage = useAtomCommand(teamRelayEnvironment.chatHistoryPage, {
    label: "Shared thread history",
    reportFailure: false,
  });
  const act = useAtomCommand(teamRelayEnvironment.chatAction, {
    label: "Shared thread",
    reportFailure: false,
  });
  const [older, setOlder] = useState<ReadonlyArray<TeamRelayChatHistory>>([]);
  const [olderState, setOlderState] = useState<"idle" | "loading" | "failed">("idle");
  const [project] = useState(() => createSharedThreadProjector());
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sentActionId, setSentActionId] = useState<string | null>(null);
  const lastReadSent = useRef<string | null>(null);
  const now = Math.floor(usePresenceClock() / 1000);

  const pages = newest.data ? [newest.data, ...older] : older;
  const items = mergeConversation(pages, live.data);
  const access = sharedThreadAccess({ channel, pages, live: live.data, now });
  const owner = sharedThreadOwnerName(channel, overview) ?? gt`the owner`;
  const projection = project({
    channel,
    people: overview.people,
    items,
    hostOffline: access.hostOffline,
    truncatedNote: gt`_The rest of this message is on the owner's computer._`,
  });
  const rows = projection.visibleTurnItems;
  const working = projection.runs.length > 0;
  const olderCursor = sharedThreadOlderCursor(pages);

  const read = readCursorAction({ conversation, items, me: overview.me, channel });
  const readKey = read?._tag === "setReadCursor" ? (read.cursor?.eventId ?? null) : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the read cursor lives on the relay; opening a shared thread moves it there.
  useEffect(() => {
    if (read === null || readKey === null || lastReadSent.current === readKey) return;
    lastReadSent.current = readKey;
    void act({ environmentId, input: read });
  }, [act, environmentId, lastReadSent, read, readKey]);

  const run = async (input: TeamRelayChatAction, fallback: string) => {
    setFailure(null);
    setBusy(true);
    const result = await act({ environmentId, input });
    setBusy(false);
    setFailure(chatFailure(result, fallback));
    return result._tag === "Success" ? result.value : null;
  };
  const threadAction = async (
    input: Omit<Extract<TeamRelayChatAction, { _tag: "threadAction" }>, "_tag" | "groupId">,
  ) => {
    setSentActionId(null);
    const result = await run(
      { _tag: "threadAction", groupId, ...input },
      gt`Couldn't reach the shared thread.`,
    );
    if (result !== null) setSentActionId(result.eventId ?? null);
    return result !== null;
  };

  const loadOlder = async () => {
    if (olderCursor === null || olderState === "loading") return;
    setOlderState("loading");
    const nextCursor = pages.at(-1)?.nextCursor;
    const result = await fetchPage({
      environmentId,
      input: { conversation, before: olderCursor, ...(nextCursor ? { cursor: nextCursor } : {}) },
    });
    if (result._tag !== "Success") {
      setOlderState("failed");
      return;
    }
    setOlder((current) => [...current, result.value]);
    setOlderState("idle");
  };

  return (
    // The bottom inset is the home indicator's, which the keyboard covers.
    <KeyboardAvoidingView
      behavior="padding"
      keyboardVerticalOffset={-insets.bottom}
      style={{ flex: 1 }}
    >
      <View className="flex-1 bg-screen">
        <SharedThreadBar
          environmentId={environmentId}
          channel={channel}
          subtitle={channel.owner === true ? gt`Shared by you` : gt`Shared by ${{ name: owner }}`}
          onLeave={() => {
            void run({ _tag: "leaveThread", groupId }, gt`Couldn't leave the shared thread.`).then(
              (left) => {
                if (left !== null) navigation.goBack();
              },
            );
          }}
        />
        {newest.data === null && rows.length === 0 && newest.error === null ? (
          <View className="flex-1 items-center justify-center">
            <AppActivityIndicator size="small" />
          </View>
        ) : (
          <LegendList
            data={rows}
            keyExtractor={(row) => row.item.id}
            estimatedItemSize={96}
            style={{ flex: 1 }}
            contentInsetAdjustmentBehavior="automatic"
            contentContainerStyle={{ paddingHorizontal: 20, paddingVertical: 12 }}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="interactive"
            renderScrollComponent={NativeScrollView}
            recycleItems={false}
            initialScrollAtEnd
            maintainScrollAtEnd
            maintainVisibleContentPosition
            ListHeaderComponent={
              olderCursor === null ? null : (
                <View className="items-center gap-1 pb-3">
                  <Button
                    label={gt`Load earlier`}
                    tone="text"
                    size="compact"
                    loading={olderState === "loading"}
                    onPress={() => void loadOlder()}
                  />
                  {olderState === "failed" ? (
                    <Text
                      accessibilityLiveRegion="polite"
                      className="text-xs text-danger-foreground"
                    >
                      {gt`Could not load earlier messages. Try again.`}
                    </Text>
                  ) : null}
                </View>
              )
            }
            ListEmptyComponent={
              newest.error !== null ? (
                <EmptyState
                  variant="plain"
                  title={gt`Couldn't load this thread's messages`}
                  detail={newest.error}
                  actionLabel={gt`Try again`}
                  onAction={newest.refresh}
                />
              ) : olderCursor === null ? (
                <EmptyState
                  variant="plain"
                  title={gt`No messages here yet`}
                  detail={
                    channel.owner === true
                      ? gt`Messages show up here as the agent works.`
                      : gt`Messages show up here as the agent works. If this thread already has some, ask ${{ name: owner }} to share it with you again.`
                  }
                />
              ) : null
            }
            ListFooterComponent={
              working ? (
                <View className="flex-row items-center gap-2 py-1">
                  <AppActivityIndicator size="small" />
                  <Text className="text-sm text-foreground-muted">
                    {gt({ context: "the agent is working on this thread" })`Working`}
                  </Text>
                </View>
              ) : null
            }
            renderItem={({ item }) => <SharedThreadMessage row={item} />}
          />
        )}
        <View className="gap-2 px-3 pt-1.5" style={{ paddingBottom: insets.bottom + 8 }}>
          {access.answer
            ? sharedThreadRequests(items).map((request) => (
                <View
                  key={request.requestId}
                  className="gap-2 rounded-2xl border border-border-subtle px-3.5 py-3"
                >
                  <Text className="text-sm text-foreground">
                    {gt`The agent is waiting for approval (${{ kind: request.kind }}).`}
                  </Text>
                  <View className="flex-row justify-end gap-2">
                    <Button
                      size="compact"
                      tone="secondary"
                      label={gt`Decline`}
                      disabled={busy}
                      onPress={() =>
                        void threadAction({
                          action: "answer_approval",
                          requestId: request.requestId,
                          decision: "decline",
                        })
                      }
                    />
                    <Button
                      size="compact"
                      tone="primary"
                      label={gt`Approve`}
                      disabled={busy}
                      onPress={() =>
                        void threadAction({
                          action: "answer_approval",
                          requestId: request.requestId,
                          decision: "accept",
                        })
                      }
                    />
                  </View>
                </View>
              ))
            : null}
          <SharedThreadComposer
            draftKey={`${environmentId}:${overview.me}:${groupId}`}
            access={access}
            owner={owner}
            status={sharedThreadStatus(
              { access, owner, action: sharedThreadActionState(items, sentActionId) },
              m,
            )}
            failure={failure}
            busy={busy}
            stoppable={working && access.interrupt}
            onStop={() => void threadAction({ action: "interrupt" })}
            onPrompt={(text) => threadAction({ action: "send_prompt", text })}
            onComment={async (content, clientOperationId) =>
              (await run(
                { _tag: "post", groupId, content, clientOperationId },
                gt`Couldn't send the comment.`,
              )) !== null
            }
          />
        </View>
      </View>
    </KeyboardAvoidingView>
  );
}

function SharedThreadMessage({ row }: { readonly row: OrchestrationV2ProjectedTurnItem }) {
  const { item } = row;
  if (item.type === "user_message")
    return (
      <View className="pb-3">
        <ReadOnlyUserMessage text={item.text} commenter={item.context?.guest?.name} />
      </View>
    );
  if (item.type !== "assistant_message") return null;
  return (
    <View className="pb-3">
      <ReadOnlyAgentMessage text={item.text} />
    </View>
  );
}

function SharedThreadBar(props: {
  readonly environmentId: EnvironmentId;
  readonly channel: TeamRelayChatChannel;
  readonly subtitle: string;
  readonly onLeave: () => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const prefs = useMessagingPrefs();
  const { channel, environmentId } = props;
  const key = teamRelayConversationKey({ _tag: "group", groupId: channel.groupId });
  const muted =
    messagingConversationLevel({
      key,
      kind: "t3_thread",
      global: "dms-and-mentions",
      overrides: prefs.notifyOverrides,
    }) === "nothing";
  const { threadId } = channel;
  return (
    <AppBar
      title={channel.name}
      subtitle={props.subtitle}
      onBack={() => navigation.goBack()}
      menus={[
        {
          title: gt`Thread actions`,
          icon: "ellipsis",
          items: [
            ...(channel.owner === true && threadId !== undefined
              ? [
                  {
                    id: "open",
                    title: gt`Open your thread`,
                    icon: "arrow.up.right",
                    onPress: () =>
                      navigation.dispatch(StackActions.push("Thread", { environmentId, threadId })),
                  },
                ]
              : []),
            {
              id: "mute",
              title: muted ? gt`Unmute` : gt`Mute`,
              icon: muted ? "bell" : "bell.slash",
              onPress: () =>
                flipConversationMute({ key, kind: "t3_thread", global: "dms-and-mentions" }),
            },
            ...(channel.owner === true || channel.botThread === true
              ? []
              : [
                  {
                    id: "leave",
                    title: gt`Leave shared thread`,
                    icon: "rectangle.portrait.and.arrow.right",
                    destructive: true,
                    onPress: () =>
                      Dialog.alert(
                        gt`Leave this shared thread?`,
                        gt`It leaves your Threads list. Its owner can share it with you again.`,
                        [
                          { text: gt`Cancel`, style: "cancel" },
                          {
                            text: gt({ context: "leave a shared thread" })`Leave`,
                            style: "destructive",
                            onPress: props.onLeave,
                          },
                        ],
                      ),
                  },
                ]),
          ],
        },
      ]}
      optionsVersion={[channel.name, props.subtitle, muted]}
    />
  );
}

/** Where the composer is in any thread, taking what this person's level lets them send. */
function SharedThreadComposer(props: {
  readonly draftKey: string;
  readonly access: SharedThreadAccess;
  readonly owner: string;
  readonly status: string | null;
  readonly failure: string | null;
  readonly busy: boolean;
  readonly stoppable: boolean;
  readonly onStop: () => void;
  readonly onPrompt: (text: string) => Promise<boolean>;
  readonly onComment: (text: string, clientOperationId: string) => Promise<boolean>;
}) {
  const gt = useGT();
  const chrome = useComposerChrome();
  const text = useComposerTextRole();
  const textStyle = useComposerTextStyle(text);
  const { access, draftKey } = props;
  const [height, setHeight] = useState(0);
  const [draft, setDraftState] = useState(() => drafts.get(draftKey) ?? "");
  const [commenting, setCommenting] = useState(false);
  // Kept across a failed send so the retry reuses it and can't post twice.
  const [operationId, setOperationId] = useState(newClientOperationId);
  const prompting = access.prompt && !commenting;
  const setDraft = (next: string) => {
    drafts.set(draftKey, next);
    setDraftState(next);
  };
  const send = async () => {
    const content = draft.trim();
    if (content === "" || props.busy) return;
    const sent = prompting
      ? await props.onPrompt(content)
      : await props.onComment(content, operationId);
    if (!sent) return;
    setDraft("");
    setOperationId(newClientOperationId());
  };
  const notes = (
    <>
      {props.status === null ? null : (
        <Text accessibilityLiveRegion="polite" className="px-2 text-xs text-foreground-muted">
          {props.status}
        </Text>
      )}
      {props.failure === null ? null : (
        <Text accessibilityLiveRegion="polite" className="px-2 text-xs text-danger-foreground">
          {props.failure}
        </Text>
      )}
    </>
  );
  if (!access.comment)
    return (
      <>
        {notes}
        <ReadOnlyComposerBar>
          <View accessible className="min-w-0 flex-1 gap-0.5 py-1">
            <Text numberOfLines={1} className="font-t3-bold text-sm text-foreground">
              {gt`Read-only`}
            </Text>
            <Text numberOfLines={2} className="font-sans text-xs text-foreground-secondary">
              {access.deleted
                ? gt`Deleted by its owner`
                : gt`Ask ${{ name: props.owner }} for a higher level to join in`}
            </Text>
          </View>
        </ReadOnlyComposerBar>
      </>
    );
  return (
    <>
      {notes}
      {access.promptWhenOnline || props.stoppable ? (
        <View className="flex-row items-center justify-between gap-2">
          {access.prompt ? (
            <SegmentedControl
              className="w-52"
              size="compact"
              options={[
                {
                  value: "agent",
                  label: gt({ context: "message the agent, not people" })`Agent`,
                },
                { value: "people", label: gt({ context: "write a comment, noun" })`Comment` },
              ]}
              selected={prompting ? "agent" : "people"}
              onSelect={(value) => setCommenting(value === "people")}
            />
          ) : (
            <View />
          )}
          {props.stoppable ? (
            <Button
              size="compact"
              tone="secondary"
              icon="stop.fill"
              label={gt({ context: "stop the running agent" })`Stop`}
              disabled={props.busy}
              onPress={props.onStop}
            />
          ) : null}
        </View>
      ) : null}
      <ComposerSurface
        style={{ borderRadius: chrome.borderRadius, paddingVertical: chrome.paddingVertical }}
      >
        <View className="flex-row items-end pl-4 pr-1">
          <ComposerEditor
            multiline
            readOnly={props.busy}
            value={draft}
            onChangeText={setDraft}
            placeholder={
              prompting ? gt`Message the agent…` : gt`Comment for the people in this thread…`
            }
            onSubmit={() => void send()}
            submitTitle={prompting ? gt`Send to the agent` : gt`Send comment`}
            textStyle={textStyle}
            style={{
              flex: 1,
              height: Math.max(44, Math.min(height + 20, text.lineHeight * 5 + 20)),
            }}
            onContentSizeChange={(size) => setHeight(size.height)}
          />
          <ComposerActionButton
            icon="arrow.up"
            variant="primary"
            accessibilityLabel={prompting ? gt`Send to the agent` : gt`Send comment`}
            disabled={props.busy || draft.trim() === ""}
            onPress={() => void send()}
          />
        </View>
      </ComposerSurface>
    </>
  );
}
