import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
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
import {
  teamRelayConversationKey,
  type TeamRelayChatAction,
  type TeamRelayChatChannel,
  type TeamRelayChatHistory,
  type TeamRelayChatOverview,
  type TeamRelayConversation,
} from "@t3tools/contracts/teamRelayChat";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, TextInput, View } from "nitro-ui-renderer";
import { useEffect, useRef, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { Button } from "../../ui/Button.tsx";
import { type MenuItem, NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmAlert } from "../../ui/uikit.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { flipConversationMute, useMessagingPrefs } from "../messaging/messagingPrefsStore.ts";
import { teamRelayEnvironment } from "../messaging/messagingState.ts";
import { ReadOnlyAgentMessage, ReadOnlyUserMessage } from "../thread/ReadOnlyThreadMessage.tsx";

/** Drafts outlive the screen, so going back and returning keeps what was typed. */
const drafts = new Map<string, string>();

interface SharedThreadScreenProps {
  readonly environmentId: EnvironmentId;
  readonly overview: TeamRelayChatOverview;
  readonly channel: TeamRelayChatChannel;
}

/** apps/mobile's SharedThreadScreen: a thread someone shared, as a normal thread. */
export function SharedThreadScreen(props: SharedThreadScreenProps) {
  const m = useMessages();
  const theme = useTheme();
  if (props.channel.member) return <SharedThread {...props} />;
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: props.channel.name }} />
      <ScrollPage paddingTop={24} paddingHorizontal={16}>
        <ListMessage
          key="unavailable"
          icon="person.2"
          title={m(msg("Thread unavailable"))}
          detail={m(msg("It's no longer shared with you. Ask its owner to share it again."))}
        />
      </ScrollPage>
    </View>
  );
}

function SharedThread({ environmentId, overview, channel }: SharedThreadScreenProps) {
  const m = useMessages();
  const theme = useTheme();
  const bottomInset = useBottomInset();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { groupId } = channel;
  const conversation: TeamRelayConversation = { _tag: "group", groupId };
  const historyAtom = teamRelayEnvironment.chatHistory({ environmentId, input: { conversation } });
  const newestResult = useAtomValue(historyAtom);
  const retry = useAtomRefresh(historyAtom);
  const newest = AsyncResult.getOrElse(newestResult, () => null);
  const live = AsyncResult.getOrElse(
    useAtomValue(teamRelayEnvironment.chatLive({ environmentId, input: { conversation } })),
    () => null,
  );
  const [older, setOlder] = useState<ReadonlyArray<TeamRelayChatHistory>>([]);
  const [olderState, setOlderState] = useState<"idle" | "loading" | "failed">("idle");
  const [project] = useState(createSharedThreadProjector);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sentActionId, setSentActionId] = useState<string | null>(null);
  const lastReadSent = useRef<string | null>(null);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));

  // The owner's copy of The Hub counts as away once its heartbeats stop.
  useEffect(() => {
    const timer = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 30_000);
    return () => clearInterval(timer);
  }, []);

  const pages = newest === null ? older : [newest, ...older];
  const items = mergeConversation(pages, live);
  const access = sharedThreadAccess({ channel, pages, live, now });
  const owner = sharedThreadOwnerName(channel, overview) ?? m(msg("the owner"));
  const projection = project({
    channel,
    people: overview.people,
    items,
    hostOffline: access.hostOffline,
    truncatedNote: m(msg("_The rest of this message is on the owner's computer._")),
  });
  const rows = projection.visibleTurnItems;
  const working = projection.runs.length > 0;
  const olderCursor = sharedThreadOlderCursor(pages);

  const read = readCursorAction({ conversation, items, me: overview.me, channel });
  const readKey = read?._tag === "setReadCursor" ? (read.cursor?.eventId ?? null) : null;
  // Moves the remote read cursor once per new newest comment.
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

  const run = async (input: TeamRelayChatAction, fallback: string) => {
    setFailure(null);
    setBusy(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      teamRelayEnvironment.chatAction,
      { environmentId, input },
      { reportFailure: false },
    );
    setBusy(false);
    if (result._tag === "Failure") {
      setFailure(teamRelayFailure(Cause.squash(result.cause)) ?? fallback);
      return null;
    }
    return result.value;
  };
  const threadAction = async (
    input: Omit<Extract<TeamRelayChatAction, { _tag: "threadAction" }>, "_tag" | "groupId">,
  ) => {
    setSentActionId(null);
    const result = await run(
      { _tag: "threadAction", groupId, ...input },
      m(msg("Couldn't reach the shared thread.")),
    );
    if (result !== null) setSentActionId(result.eventId ?? null);
    return result !== null;
  };

  const loadOlder = async () => {
    if (olderCursor === null || olderState === "loading") return;
    setOlderState("loading");
    const nextCursor = pages.at(-1)?.nextCursor;
    const result = await runAtomCommand(
      appAtomRegistry,
      teamRelayEnvironment.chatHistoryPage,
      {
        environmentId,
        input: { conversation, before: olderCursor, ...(nextCursor ? { cursor: nextCursor } : {}) },
      },
      { reportFailure: false },
    );
    if (result._tag !== "Success") {
      setOlderState("failed");
      return;
    }
    setOlder((current) => [...current, result.value]);
    setOlderState("idle");
  };

  const leave = async () => {
    const confirmed = await confirmAlert({
      title: m(msg("Leave this shared thread?")),
      message: m(msg("It leaves your Threads list. Its owner can share it with you again.")),
      confirmTitle: m(msg({ context: "leave a shared thread" })`Leave`),
      destructive: true,
    });
    if (!confirmed) return;
    const left = await run(
      { _tag: "leaveThread", groupId },
      m(msg("Couldn't leave the shared thread.")),
    );
    if (left !== null) navigation.goBack();
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <SharedThreadBar
        environmentId={environmentId}
        channel={channel}
        subtitle={
          channel.owner === true ? m(msg("Shared by you")) : m(msg`Shared by ${{ name: owner }}`)
        }
        onLeave={() => void leave()}
      />
      <ScrollPage
        gap={12}
        paddingTop={12}
        paddingBottom={12}
        paddingHorizontal={20}
        footer={
          <View
            layout={{
              gap: 8,
              paddingTop: 8,
              paddingLeft: 12,
              paddingRight: 12,
              paddingBottom: 12 + bottomInset,
            }}
            style={{ background: theme.groupedCard }}
          >
            {access.answer
              ? sharedThreadRequests(items).map((request) => (
                  <View key={request.requestId} layout={{ gap: 8 }}>
                    <Text fontSize={14} color={theme.foreground} numberOfLines={0}>
                      {m(msg`The agent is waiting for approval (${{ kind: request.kind }}).`)}
                    </Text>
                    <View layout={{ flexDirection: "row", gap: 8 }}>
                      <Button
                        compact
                        tone="primary"
                        label={m(msg("Approve"))}
                        disabled={busy}
                        onPress={() =>
                          void threadAction({
                            action: "answer_approval",
                            requestId: request.requestId,
                            decision: "accept",
                          })
                        }
                      />
                      <Button
                        compact
                        label={m(msg("Decline"))}
                        disabled={busy}
                        onPress={() =>
                          void threadAction({
                            action: "answer_approval",
                            requestId: request.requestId,
                            decision: "decline",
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
                  m(msg("Couldn't send the comment.")),
                )) !== null
              }
            />
          </View>
        }
      >
        {olderCursor === null ? null : (
          <View key="older" layout={{ alignItems: "center", gap: 4 }}>
            <Button
              compact
              tone="text"
              label={olderState === "loading" ? m(msg("Loading…")) : m(msg("Load earlier"))}
              disabled={olderState === "loading"}
              onPress={() => void loadOlder()}
            />
            {olderState === "failed" ? (
              <Text fontSize={12} color={theme.danger} textAlign="center">
                {m(msg("Could not load earlier messages. Try again."))}
              </Text>
            ) : null}
          </View>
        )}
        {rows.length > 0 || olderCursor !== null ? null : newest !== null ? (
          <ListMessage
            key="empty"
            icon="person.2"
            title={m(msg("No messages here yet"))}
            detail={
              channel.owner === true
                ? m(msg("Messages show up here as the agent works."))
                : m(
                    msg`Messages show up here as the agent works. If this thread already has some, ask ${{ name: owner }} to share it with you again.`,
                  )
            }
          />
        ) : newestResult._tag === "Failure" ? (
          <View key="failed" layout={{ gap: 8, alignItems: "center", paddingTop: 24 }}>
            <Text fontSize={14} color={theme.danger} numberOfLines={0} textAlign="center">
              {m(msg("Couldn't load this thread's messages"))}
            </Text>
            <Button compact label={m(msg("Try again"))} onPress={retry} />
          </View>
        ) : (
          <View key="loading" layout={{ alignItems: "center", paddingTop: 24 }}>
            <ActivityIndicator />
          </View>
        )}
        {rows.flatMap(({ item }) =>
          item.type === "user_message"
            ? [
                <ReadOnlyUserMessage
                  key={item.id}
                  text={item.text}
                  commenter={item.context?.guest?.name}
                />,
              ]
            : item.type === "assistant_message"
              ? [<ReadOnlyAgentMessage key={item.id} text={item.text} />]
              : [],
        )}
        {working ? (
          <View key="working" layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <ActivityIndicator />
            <Text fontSize={14} color={theme.muted}>
              {m(msg({ context: "the agent is working on this thread" })`Working`)}
            </Text>
          </View>
        ) : null}
      </ScrollPage>
    </View>
  );
}

function SharedThreadBar(props: {
  readonly environmentId: EnvironmentId;
  readonly channel: TeamRelayChatChannel;
  readonly subtitle: string;
  readonly onLeave: () => void;
}) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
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
  const items: MenuItem[] = [
    {
      id: "mute",
      icon: muted ? "bell" : "bell.slash",
      title: muted ? m(msg("Unmute")) : m(msg("Mute")),
      onPress: () => flipConversationMute({ key, kind: "t3_thread", global: "dms-and-mentions" }),
    },
  ];
  if (channel.owner === true && threadId !== undefined)
    items.unshift({
      id: "open",
      icon: "arrow.up.right",
      title: m(msg("Open your thread")),
      onPress: () =>
        navigation.push("Thread", { environmentId, threadId, title: channel.name, subtitle: "" }),
    });
  if (channel.owner !== true && channel.botThread !== true)
    items.push({
      id: "leave",
      icon: "rectangle.portrait.and.arrow.right",
      title: m(msg("Leave shared thread")),
      destructive: true,
      onPress: props.onLeave,
    });
  return (
    <NavigationBar
      title={{ text: channel.name, subtitle: props.subtitle }}
      menu={{ title: m(msg("Thread actions")), items }}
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
  const m = useMessages();
  const theme = useTheme();
  const { access, draftKey } = props;
  const [draft, setDraftState] = useState(() => drafts.get(draftKey) ?? "");
  // The text field owns its text; a new key is how the app empties it.
  const [fieldKey, setFieldKey] = useState(0);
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
    setFieldKey((key) => key + 1);
    setOperationId(newClientOperationId());
  };
  return (
    <View layout={{ gap: 8 }}>
      {props.status === null ? null : (
        <Text fontSize={12} color={theme.muted} numberOfLines={0}>
          {props.status}
        </Text>
      )}
      {props.failure === null ? null : (
        <Text fontSize={12} color={theme.danger} numberOfLines={0}>
          {props.failure}
        </Text>
      )}
      {access.comment ? (
        <>
          {access.prompt || props.stoppable ? (
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              {access.prompt ? (
                <SegmentedControl
                  compact
                  flex={1}
                  options={[
                    {
                      value: "agent",
                      label: m(msg({ context: "message the agent, not people" })`Agent`),
                    },
                    {
                      value: "people",
                      label: m(msg({ context: "write a comment, noun" })`Comment`),
                    },
                  ]}
                  selected={prompting ? "agent" : "people"}
                  onSelect={(value) => setCommenting(value === "people")}
                />
              ) : null}
              {props.stoppable ? (
                <Button
                  compact
                  label={m(msg({ context: "stop the running agent" })`Stop`)}
                  disabled={props.busy}
                  onPress={props.onStop}
                />
              ) : null}
            </View>
          ) : null}
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <TextInput
              key={fieldKey}
              multiline
              defaultValue={draft}
              placeholder={
                prompting
                  ? m(msg("Message the agent…"))
                  : m(msg("Comment for the people in this thread…"))
              }
              onTextChanged={(change) => setDraft(change.text)}
              // A multiline field doesn't grow with its text and defaults to 120; more text scrolls.
              layout={{ flex: 1, height: 64 }}
            />
            <Button
              compact
              tone="primary"
              label={m(msg("Send"))}
              disabled={props.busy || draft.trim() === ""}
              onPress={() => void send()}
            />
          </View>
        </>
      ) : (
        <View layout={{ gap: 2, paddingTop: 4, paddingLeft: 4 }}>
          <Text fontSize={14} fontWeight="bold" color={theme.foreground}>
            {m(msg("Read-only"))}
          </Text>
          <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
            {access.deleted
              ? m(msg("Deleted by its owner"))
              : m(msg`Ask ${{ name: props.owner }} for a higher level to join in`)}
          </Text>
        </View>
      )}
    </View>
  );
}
