/* oxlint-disable t3code/no-untranslated-copy -- the fork's Bots UI stays English until its words join the catalogs (FORK.md) */
import { useAtomValue } from "@effect/atom-react";
import { type PendingRoomSendKey } from "@t3tools/client-runtime/bot-room";
import {
  botSpendSummary,
  defaultRoomPrompt,
  formatBotUsd,
  stopBotCommand,
} from "@t3tools/client-runtime/bots";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  EnvironmentId,
  isManagedSettingPath,
  ThreadId,
  type BotListItem,
} from "@t3tools/contracts";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { AsyncResult } from "effect/reactivity";
import { useEffect, useRef, useState } from "react";
import { Keyboard, View, type ScrollViewInstance, type ViewInstance } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { ComposerEditor } from "../../components/ComposerEditor";
import { useComposerTextStyle } from "../../components/ComposerSurface";
import { useComposerTextRole } from "../settings/appearance/useScaledTextRole";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListSection } from "../../components/ui/ListSection";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { uuidv4 } from "../../lib/uuid";
import { useProjects } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentPresentation } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useScheduledTaskEditor } from "../settings/scheduled-task-editor";
import { useOpenThread } from "../threads/thread-inspector-navigation";
import {
  botCardSummary,
  botsRouteProject,
  botsScreenState,
  canSetupMorningBrief,
  roomScheduleEditorDraft,
  roomSentSummary,
} from "./botsScreenModel";
import { sendToKeeperlessRoom, warnIfRoomPostFailed } from "./roomSend";

export type BotsParams = {
  readonly environmentId: string;
  /** Absent when a `bots/<env>` link leaves out `?project=`. */
  readonly project?: string;
};

const projectName = (project: string) => project.split(/[\\/]/u).filter(Boolean).pop() ?? project;

const failureText = (result: AsyncResult.AsyncResult<unknown, unknown>) => {
  const error = squashAtomCommandFailure(result as never);
  return error instanceof Error ? error.message : String(error);
};

function BotRow(props: {
  readonly bot: BotListItem;
  readonly readOnly: boolean;
  readonly canStop: boolean;
  readonly stopping: boolean;
  readonly onEdit: () => void;
  readonly onStop: () => void;
}) {
  const { bot } = props;
  const record = bot.record;
  const caps =
    record === null
      ? null
      : `${record.budget.taskUsd === "none" ? "No per-task cap" : `Task ${formatBotUsd(record.budget.taskUsd)}`} · ${botSpendSummary(bot.spentToday, record.budget.dayUsd)}`;
  const running = bot.activeRuns.length;
  return (
    <View className="gap-1 border-b border-separator px-4 py-3" accessible={false}>
      <Text
        className="font-t3-medium text-base text-foreground"
        accessibilityRole="header"
      >{`@${bot.name}`}</Text>
      {record === null ? (
        <Text className="text-sm text-danger-foreground">{bot.problems.join(" ")}</Text>
      ) : (
        <>
          <Text className="text-sm text-foreground-muted">{botCardSummary(record)}</Text>
          {caps === null ? null : <Text className="text-sm text-foreground-muted">{caps}</Text>}
        </>
      )}
      {bot.dayReached === null ? null : (
        <Text className="text-sm text-danger-foreground">Today's cap is reached.</Text>
      )}
      {running === 0 ? null : (
        <Text className="text-sm text-foreground">
          {running === 1 ? "1 task running" : `${running} tasks running`}
        </Text>
      )}
      <View className="flex-row gap-2 pt-1">
        <Button
          tone="secondary"
          label="Edit"
          accessibilityLabel={`Edit @${bot.name}`}
          disabled={props.readOnly}
          onPress={props.onEdit}
        />
        {running === 0 ? null : (
          <Button
            tone="danger"
            label="Stop"
            accessibilityLabel={`Stop @${bot.name}`}
            disabled={!props.canStop}
            loading={props.stopping}
            onPress={props.onStop}
          />
        )}
      </View>
    </View>
  );
}

/** A project's bots and its keeper-less room, on the phone and the iPad, over the same RPCs as web's Bots panel. */
export function BotsScreen({ route }: StaticScreenProps<BotsParams>) {
  const project = botsRouteProject(route.params.project);
  if (project === null) return <BotsWithoutProject />;
  return <BotsProjectScreen environmentId={route.params.environmentId} project={project} />;
}

function BotsWithoutProject() {
  const navigation = useNavigation();
  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title="Bots"
        onBack={() => {
          if (navigation.canGoBack()) navigation.goBack();
        }}
      />
      <EmptyState
        variant="plain"
        title="No project chosen"
        detail="Open a project's bots from Settings, then Projects."
      />
    </View>
  );
}

function BotsProjectScreen(props: { readonly environmentId: string; readonly project: string }) {
  const environmentId = EnvironmentId.make(props.environmentId);
  const { project } = props;
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const bodyText = useComposerTextRole();
  const textStyle = useComposerTextStyle(bodyText);
  const openThread = useOpenThread();
  const query = useEnvironmentQuery(
    serverEnvironment.botsList({ environmentId, input: { project } }),
  );
  const canOperate = useAtomValue(serverEnvironment.setBot.permissionAtom(environmentId));
  const canWriteSettings = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(environmentId),
  );
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const environment = useEnvironmentPresentation(environmentId).presentation;
  const openBotRoom = useAtomCommand(serverEnvironment.openBotRoom, { reportFailure: false });
  const sendBotMessage = useAtomCommand(serverEnvironment.sendBotMessage, { reportFailure: false });
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [opening, setOpening] = useState(false);
  const [enablingWorkflows, setEnablingWorkflows] = useState(false);
  const stoppingRef = useRef(new Set<string>());
  const scrollRef = useRef<ScrollViewInstance>(null);
  const [editingRoom, setEditingRoom] = useState(false);
  const scrollOffsetRef = useRef<number | null>(null);
  const sendRowRef = useRef<ViewInstance>(null);
  const sendBeforeScrollRef = useRef<{ y: number; height: number } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the system keyboard so the room composer, Send included, scrolls above it and back
  useEffect(() => {
    // Scrolls back by as far as the composer's scroll moved Send: the resting offset sits under the header's inset,
    // which JS can't read, and no scroll event reports it before the first scroll.
    const scrollBack = () => {
      const before = sendBeforeScrollRef.current;
      sendBeforeScrollRef.current = null;
      if (before === null) return;
      sendRowRef.current?.measureInWindow((_x, y) => {
        const offset = scrollOffsetRef.current;
        if (offset !== null && before.y > y) {
          scrollRef.current?.scrollTo({ y: offset - (before.y - y), animated: true });
        }
      });
    };
    const hidden = Keyboard.addListener("keyboardDidHide", scrollBack);
    if (!editingRoom) return () => hidden.remove();
    // iPadOS's hide key leaves the shortcut bar, reported as a keyboard shown low on screen rather than hidden.
    const shown = Keyboard.addListener("keyboardDidShow", (event) => {
      const top = event.endCoordinates.screenY;
      const before = sendBeforeScrollRef.current;
      if (before !== null) {
        if (top >= before.y + before.height) scrollBack();
        return;
      }
      sendRowRef.current?.measureInWindow((_x, y, _width, height) => {
        if (y + height > top) {
          sendBeforeScrollRef.current = { y, height };
          scrollRef.current?.scrollToEnd({ animated: true });
        }
      });
    });
    return () => {
      hidden.remove();
      shown.remove();
    };
  }, [editingRoom]);
  const [stopping, setStopping] = useState<ReadonlySet<string>>(() => new Set());
  const [sending, setSending] = useState(false);
  const [draft, setDraftState] = useState("");
  const draftRef = useRef("");
  const pendingKeyRef = useRef<PendingRoomSendKey | null>(null);
  const [lastSent, setLastSent] = useState<{
    readonly summary: string;
    readonly runId: string;
  } | null>(null);
  const setDraft = (text: string) => {
    draftRef.current = text;
    setDraftState(text);
  };
  const managedWorkflowsBy = isManagedSettingPath(serverConfig?.managedPolicy, "workflowsEnabled")
    ? (serverConfig?.managedPolicy?.organization ?? "your organization")
    : null;
  const state = botsScreenState({
    data: query.data,
    error: query.error,
    isPending: query.isPending,
    canOperate,
    connected: environment?.connection.phase === "connected",
    canWriteSettings,
    managedWorkflowsBy,
  });

  const enableWorkflows = () => {
    if (enablingWorkflows) return;
    setEnablingWorkflows(true);
    void updateSettings({
      environmentId,
      input: { patch: { workflowsEnabled: true } },
    }).then((result) => {
      setEnablingWorkflows(false);
      if (AsyncResult.isFailure(result)) {
        Dialog.alert("Could not turn on Workflows", failureText(result));
        return;
      }
      query.refresh();
    });
  };

  const roomText = async (text: string) => {
    if (sending) return;
    setSending(true);
    const outcome = await sendToKeeperlessRoom({
      draftText: text,
      hasNonText: false,
      pendingKey: pendingKeyRef.current,
      threadId:
        state.kind === "ready" && state.list.room !== null ? state.list.room.threadId : project,
      makeKey: () => `room-${uuidv4()}`,
      readDraft: () => draftRef.current,
      setDraft,
      send: async (trimmed, idempotencyKey) => {
        const result = await sendBotMessage({
          environmentId,
          input: { project, text: trimmed, idempotencyKey },
        });
        if (AsyncResult.isFailure(result)) return { ok: false, error: failureText(result) };
        return {
          ok: true,
          runId: result.value.runId,
          ...(result.value.posted === false && result.value.postError !== undefined
            ? { postError: result.value.postError }
            : {}),
        };
      },
      alert: (title, detail) => Dialog.alert(title, detail),
    });
    pendingKeyRef.current = outcome.pendingKey;
    setSending(false);
    if (outcome.runId !== undefined) {
      setLastSent({
        summary: roomSentSummary({ kind: "message", postFailed: outcome.postFailed === true }),
        runId: outcome.runId,
      });
    }
    if (outcome.sent) query.refresh();
  };

  // One post per press: a second tap while the stop is in flight does nothing.
  const stop = (botName: string | null) => {
    const target = botName ?? "*";
    if (stoppingRef.current.has(target)) return;
    stoppingRef.current.add(target);
    setStopping(new Set(stoppingRef.current));
    void sendBotMessage({
      environmentId,
      input: { project, text: stopBotCommand(botName), idempotencyKey: `room-${uuidv4()}` },
    }).then((result) => {
      stoppingRef.current.delete(target);
      setStopping(new Set(stoppingRef.current));
      if (AsyncResult.isFailure(result)) Dialog.alert("Could not stop", failureText(result));
      else {
        setLastSent({
          summary: roomSentSummary({
            kind: "stop",
            bot: botName,
            postFailed: result.value.posted === false && result.value.postError !== undefined,
          }),
          runId: result.value.runId,
        });
        warnIfRoomPostFailed(result.value, (title, detail) => Dialog.alert(title, detail));
      }
      query.refresh();
    });
  };

  const openRoom = () => {
    if (opening) return;
    setOpening(true);
    void openBotRoom({ environmentId, input: { project } }).then((result) => {
      setOpening(false);
      if (AsyncResult.isFailure(result))
        Dialog.alert("Could not open the room", failureText(result));
      query.refresh();
    });
  };

  // "Schedule a message": the new-task form, bound to the room (fork/workflows/BOTS.md, "Schedules").
  const scheduledTaskEditor = useScheduledTaskEditor();
  const projectId =
    useProjects().find(
      (entry) => entry.environmentId === environmentId && entry.workspaceRoot === project,
    )?.id ?? null;
  const scheduleMessage = (roomThreadId: string, listening: ReadonlyArray<string>) => {
    if (projectId === null) return;
    const prompt = draftRef.current.trim() !== "" ? draftRef.current : defaultRoomPrompt(listening);
    scheduledTaskEditor.startEditor({
      environmentId,
      environmentLabel: environment?.entry.target.label ?? "",
      draft: roomScheduleEditorDraft(scheduledTaskEditor.draftForEnvironment(environmentId), {
        threadId: ThreadId.make(roomThreadId),
        projectId,
        prompt,
      }),
    });
    navigation.dispatch(StackActions.push("SettingsScheduledTaskNew"));
  };

  const editBot = (name: string | null, brief = false) =>
    navigation.dispatch(
      StackActions.push("BotForm", {
        environmentId,
        project,
        ...(name === null ? {} : { name }),
        ...(brief ? { brief: true } : {}),
      }),
    );

  const body = (() => {
    switch (state.kind) {
      case "loading":
        return <EmptyState variant="plain" title="Loading bots…" detail="One moment." />;
      case "offline":
        return (
          <EmptyState
            variant="plain"
            title={`Not connected to ${environment?.entry.target.label ?? "this server"}`}
            detail="Its bots will show here when it reconnects."
          />
        );
      case "unsupported":
        return (
          <EmptyState
            variant="plain"
            title="This server doesn't support bots yet"
            detail="Update the server on its computer to use bots from this device."
          />
        );
      case "error":
        return (
          <EmptyState
            variant="plain"
            title="Could not load bots"
            detail={state.message}
            actionLabel="Try again"
            onAction={() => query.refresh()}
          />
        );
      case "workflowsOff":
        return (
          <EmptyState
            variant="plain"
            title="Workflows are off on this server"
            detail={
              state.managedBy !== null
                ? `Workflows are managed by ${state.managedBy} and cannot be changed here.`
                : state.offline
                  ? "Reconnect this server to turn on Workflows."
                  : state.canEnable
                    ? "Turn on Workflows to run project bots on this server."
                    : "This session can't change server settings to turn on Workflows."
            }
            action={
              state.canEnable ? (
                <Button
                  tone="primary"
                  label={enablingWorkflows ? "Turning on…" : "Turn on Workflows"}
                  loading={enablingWorkflows}
                  disabled={enablingWorkflows}
                  onPress={enableWorkflows}
                />
              ) : undefined
            }
          />
        );
      case "unregistered":
        return (
          <EmptyState variant="plain" title="Not a project on this server" detail={state.message} />
        );
      case "ready": {
        const { list } = state;
        const running = list.bots.reduce((total, bot) => total + bot.activeRuns.length, 0);
        return (
          <>
            {state.offline ? (
              <Text className="text-sm text-foreground-muted">
                {`Not connected to ${environment?.entry.target.label ?? "this server"}. This is the last list it sent; editing bots and messaging the room come back when it reconnects.`}
              </Text>
            ) : state.readOnly ? (
              <Text className="text-sm text-foreground-muted">
                This session can read the bots but not change them or send to the room.
              </Text>
            ) : null}
            {list.botWorkflowRegistered && list.roomWorkflowRegistered ? null : (
              <Text className="text-sm text-danger-foreground">
                The bot and room workflows aren't loaded on this server. Load them under Workflows,
                then Definitions, on its computer.
              </Text>
            )}
            <ListSection
              title="Room"
              footer={
                list.room === null
                  ? "Messages to the room reach its bots. Opening it adds a pinned Room thread."
                  : list.room.keeper
                    ? "This room has a keeper agent."
                    : "No keeper: messages go straight to the room's bots."
              }
            >
              {list.room === null ? (
                <ListActionRow
                  label={list.roomClaimedBy === null ? "Open room" : "The room is being opened…"}
                  icon="plus"
                  loading={opening}
                  disabled={!state.roomCanOpen}
                  onPress={openRoom}
                />
              ) : (
                <>
                  <ListActionRow
                    label="Open the Room thread"
                    icon="bubble.left"
                    onPress={() => openThread({ environmentId, threadId: list.room!.threadId })}
                  />
                  <ListActionRow
                    label="Schedule a message"
                    icon="calendar.badge.clock"
                    disabled={state.readOnly || state.offline || projectId === null}
                    onPress={() =>
                      scheduleMessage(
                        list.room!.threadId,
                        list.bots
                          .filter((bot) => bot.record?.listen === true)
                          .map((bot) => bot.name),
                      )
                    }
                  />
                </>
              )}
            </ListSection>
            <ListSection
              title="Bots"
              footer={list.bots.length === 0 ? "No bots in this project yet." : undefined}
            >
              {list.bots.map((bot) => (
                <BotRow
                  key={bot.name}
                  bot={bot}
                  readOnly={state.readOnly || state.offline}
                  canStop={state.canSend}
                  stopping={stopping.has(bot.name)}
                  onEdit={() => editBot(bot.name)}
                  onStop={() => stop(bot.name)}
                />
              ))}
              <ListActionRow
                label="Add bot"
                icon="plus"
                disabled={state.readOnly || state.offline}
                onPress={() => editBot(null)}
              />
              <ListActionRow
                label="Morning brief"
                icon="sun.max"
                disabled={!canSetupMorningBrief(state)}
                onPress={() => editBot(null, true)}
              />
              {running > 0 ? (
                <ListActionRow
                  label="Stop all"
                  icon="stop.fill"
                  tone="danger"
                  disabled={!state.canSend}
                  loading={stopping.has("*")}
                  onPress={() => stop(null)}
                />
              ) : null}
            </ListSection>
            {list.room === null ? null : (
              <View className="gap-2">
                <Text
                  className="font-t3-medium text-sm text-foreground"
                  importantForAccessibility="no"
                  accessibilityElementsHidden
                >
                  Room message
                </Text>
                {/* Send under the editor reads after the field; the list scrolls both above the keyboard. */}
                <View className="gap-2">
                  {/* The thread composer's editor, so a hardware keyboard sends as it does there (Settings). */}
                  <View
                    className={`rounded-xl border border-separator bg-grouped-card px-3 py-2 ${state.canSend ? "" : "opacity-45"}`}
                  >
                    <ComposerEditor
                      multiline
                      value={draft}
                      readOnly={!state.canSend}
                      placeholder="@docs check the setup"
                      fieldAccessibilityLabel="Room message"
                      mentionsAsText
                      singleLineCentered={false}
                      contentInsetVertical={0}
                      scrollEnabled
                      style={{ height: bodyText.lineHeight * 4 }}
                      textStyle={textStyle}
                      onChangeText={setDraft}
                      onFocus={() => setEditingRoom(true)}
                      onBlur={() => setEditingRoom(false)}
                      onSubmit={() => {
                        if (state.canSend && draftRef.current.trim() !== "")
                          void roomText(draftRef.current);
                      }}
                      submitTitle="Send"
                    />
                  </View>
                  <View ref={sendRowRef} className="flex-row items-center justify-between gap-2">
                    {lastSent === null ? (
                      <View />
                    ) : (
                      <View className="min-w-0 flex-1 flex-row flex-wrap items-center gap-x-1">
                        <Text className="text-sm text-foreground-muted">{`${lastSent.summary}.`}</Text>
                        <Button
                          tone="text"
                          size="compact"
                          label="View run"
                          onPress={() =>
                            navigation.dispatch(
                              StackActions.push("WorkflowRun", {
                                environmentId,
                                runId: lastSent.runId,
                              }),
                            )
                          }
                        />
                      </View>
                    )}
                    <Button
                      label={sending ? "Sending…" : "Send"}
                      loading={sending}
                      disabled={!state.canSend || draft.trim() === ""}
                      onPress={() => void roomText(draft)}
                    />
                  </View>
                </View>
              </View>
            )}
          </>
        );
      }
    }
  })();

  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title="Bots"
        subtitle={projectName(project)}
        onBack={() => {
          if (navigation.canGoBack()) navigation.goBack();
        }}
        refresh={{ accessibilityLabel: "Refresh bots", onPress: () => query.refresh() }}
        actions={[
          {
            accessibilityLabel: "Memory",
            icon: "brain",
            onPress: () =>
              navigation.dispatch(
                StackActions.push("BotMemory", { environmentId: props.environmentId }),
              ),
          },
        ]}
      />
      <ScreenScrollView
        ref={scrollRef}
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-4 px-5 pt-2"
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        automaticallyAdjustKeyboardInsets
        // RN's keyboard handler clamps its scrollTo to contentInset, not the header's adjusted inset, which slid the
        // top of the list under the bar whenever iPadOS reported a keyboard frame (launch, window resize).
        scrollToOverflowEnabled
        onScroll={(event) => {
          scrollOffsetRef.current = event.nativeEvent.contentOffset.y;
        }}
        scrollEventThrottle={32}
        contentContainerStyle={{ paddingBottom: insets.bottom + 96 }}
      >
        {body}
      </ScreenScrollView>
    </View>
  );
}
