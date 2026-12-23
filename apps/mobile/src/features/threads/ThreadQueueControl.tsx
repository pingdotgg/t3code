import { queuedRunEditBlockedReason } from "@t3tools/client-runtime/queued-run-edit";
import { useEnvironmentQuery } from "../../state/query";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { useQuietThreadShell } from "../../state/entities";
import { makeQueuedRunsAtom } from "@t3tools/client-runtime/queued-run-edit";
import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { composerModelMentionsToPlainText } from "@t3tools/client-runtime/composer-model-mentions";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Dialog from "../../components/ui/Dialog";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  resolveUserMessagePresentation,
  withoutVoiceReferences,
} from "@t3tools/client-runtime/user-message";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import * as Atom from "effect/reactivity/Atom";
import { Image } from "expo-image";
import * as Haptics from "expo-haptics";
import { T, useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Alert, Animated, Platform, Pressable, ScrollView, View } from "react-native";
import { Gesture, GestureDetector, GestureHandlerRootView } from "react-native-gesture-handler";
import ReanimatedSwipeable, {
  type SwipeableMethods,
} from "react-native-gesture-handler/ReanimatedSwipeable";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Reanimated, { ReduceMotion, useAnimatedStyle, withTiming } from "react-native-reanimated";
import { Button } from "../../components/ui/Button";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Menu } from "../../components/ui/Menu";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useAssetUrl } from "../../state/assets";
import { useEnvironmentScope } from "../../state/session";
import { armAgentAwarenessLiveActivityForLocalWork } from "../agent-awareness/remoteRegistration";
import { useMissingWorkspace } from "./useThreadWorkspace";
import { useModelMentions } from "../../state/model-mentions";
import { assetImageSource } from "../../lib/assetImageSource";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  beginQueuedRunEdit,
  isQueuedRunEditSaving,
  restoreRemovedQueuedMessage,
  useQueuedRunEdit,
  useQueuedRunEditSaving,
} from "../../state/queued-run-edit";
import { assetEnvironment } from "../../state/assets";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { usePreparedConnection } from "../../state/session";
import { assetUrlStateFromResult } from "@t3tools/client-runtime/state/assets";
import { downloadAttachmentForPreview } from "../../lib/attachmentDownload";
import {
  persistComposerAttachmentFile,
  type DraftComposerAttachment,
} from "../../lib/composerImages";
import { scheduleUnusedComposerAttachmentCleanup } from "../../state/use-composer-drafts";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useServerConfigs } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  REMOVE_QUEUED_MESSAGE_ACCESSIBILITY_LABEL,
  buildCancelQueuedRunCommand,
  resolveQueueDragBeforeRunId,
  resolveQueueDropBeforeRunId,
  resolveThreadQueueRowControls,
} from "./threadQueueControlPresentation";
import { threadDragGapOffset } from "./threadDragGap";
const REMOVE_ACTION_WIDTH = 76;
const THUMBNAIL_LIMIT = 3;
const EMPTY_QUEUED_COUNT_ATOM = Atom.make(0).pipe(
  Atom.withLabel("mobile-thread-queue-count:empty"),
);
type QueueTarget = {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
};
type QueueAction = "next-tool" | "after-turn" | "steer" | "edit" | "up" | "down" | "remove";
type QueueRowLayout = {
  readonly id: RunId;
  readonly y?: number;
  readonly height?: number;
};
export function useThreadQueueWorkflow(target: QueueTarget) {
  return useAtomValue(environmentThreadDetails.queueWorkflowAtom(target));
}
export function useThreadQueuedCount(target: QueueTarget | null) {
  return useAtomValue(
    target === null ? EMPTY_QUEUED_COUNT_ATOM : environmentThreadDetails.queuedCountAtom(target),
  );
}
export function ThreadQueueSheet({ route }: StaticScreenProps<QueueTarget>) {
  const target = route.params;
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const m = useMessages();
  const theme = useUniwindTheme();
  const workflow = useThreadQueueWorkflow(target);
  const canOperate = useEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope);
  const threadShell = useQuietThreadShell(target);
  const workspaceMissing = useMissingWorkspace(threadShell) !== null;
  const supportsNextToolQueue =
    useServerConfigs().get(target.environmentId)?.environment.capabilities.nextToolQueue === true;
  const threadKey = scopedThreadKey(target.environmentId, target.threadId);
  const editing = useQueuedRunEdit(threadKey);
  const isSavingEdit = useQueuedRunEditSaving(threadKey);
  const reorder = useAtomCommand(threadEnvironment.reorderQueuedRun, "reorder queued message");
  const promote = useAtomCommand(threadEnvironment.promoteQueuedRun, "promote queued message");
  const cancel = useAtomCommand(threadEnvironment.cancelQueuedRun, "remove queued message");
  const edit = useAtomCommand(threadEnvironment.editQueuedRun, "pause queue for editing");
  const connection = usePreparedConnection(target.environmentId);
  const createAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    refresh: true,
  });
  const resume = useAtomCommand(threadEnvironment.resumeThreadQueue, "resume queue");
  const [resuming, setResuming] = useState(false);
  const [busyRunId, setBusyRunId] = useState<RunId | null>(null);
  const [previewFile, setPreviewFile] = useState<FilePreviewSource | null>(null);
  const busyRef = useRef(false);
  const [draggedRunId, setDraggedRunId] = useState<RunId | null>(null);
  const [previewBeforeRunId, setPreviewBeforeRunId] = useState<RunId | null | undefined>();
  const [dragRows, setDragRows] = useState<ReadonlyArray<QueueRowLayout> | null>(null);
  const rowLayouts = useRef(
    new Map<
      RunId,
      {
        y: number;
        height: number;
      }
    >(),
  );
  const drag = useRef<{
    runId: RunId;
    order: string;
    beforeRunId: RunId | null | undefined;
    rows: ReadonlyArray<QueueRowLayout>;
  } | null>(null);
  const [translation] = useState(() => new Animated.Value(0));
  const queuedRuns = workflow?.queuedRuns ?? [];
  const pendingQuestions = useAtomValue(
    environmentThreadDetails.pendingRequestsAtom(
      scopeThreadRef(target.environmentId, target.threadId),
    ),
  );
  const editBlockedReason = queuedRunEditBlockedReason(
    {
      openQuestionCount: pendingQuestions?.userInputs.length ?? 0,
    },
    m,
  );
  const order = queuedRuns.map(({ run }) => run.id).join(",");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancels the native drag animation when remote queue updates invalidate its measured positions.
  useEffect(() => {
    if (drag.current && drag.current.order !== order) {
      drag.current = null;
      setDraggedRunId(null);
      setPreviewBeforeRunId(undefined);
      setDragRows(null);
      translation.setValue(0);
    }
  }, [order, translation]);
  const mentionedModels = useModelMentions(
    target.environmentId,
    queuedRuns.map(({ text }) => text).join("\n"),
  );
  const hadQueuedRuns = useRef(queuedRuns.length > 0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Closes the native queue sheet after its last queued message is delivered or removed.
  useEffect(() => {
    if (queuedRuns.length > 0) {
      hadQueuedRuns.current = true;
      return;
    }
    if (hadQueuedRuns.current) navigation.goBack();
  }, [navigation, queuedRuns.length]);
  const move = async (runId: RunId, beforeRunId: RunId | null) => {
    if (busyRef.current || !canOperate || !workflow?.canReorder) return;
    busyRef.current = true;
    setBusyRunId(runId);
    void Haptics.selectionAsync();
    await reorder({
      ...target,
      input: {
        threadId: target.threadId,
        runId,
        beforeRunId,
      },
    });
    busyRef.current = false;
    setBusyRunId(null);
  };
  const act = async (runId: RunId, action: QueueAction) => {
    if (busyRef.current) return;
    const index = queuedRuns.findIndex(({ run }) => run.id === runId);
    if (index < 0) return;
    if (action === "up" && index > 0) {
      await move(runId, queuedRuns[index - 1]!.run.id);
      return;
    }
    if (action === "down" && index < queuedRuns.length - 1) {
      await move(runId, queuedRuns[index + 2]?.run.id ?? null);
      return;
    }
    if (action === "edit") {
      if (
        editing !== null ||
        editBlockedReason !== null ||
        isSavingEdit ||
        isQueuedRunEditSaving(threadKey)
      )
        return;
      const entry = queuedRuns[index]!;
      busyRef.current = true;
      setBusyRunId(runId);
      await (async () => {
        const result = await edit({
          ...target,
          input: {
            threadId: target.threadId,
            runId,
            text: entry.text,
            editing: true,
          },
        });
        if (result._tag !== "Success") return;
        void Haptics.selectionAsync();
        beginQueuedRunEdit(
          threadKey,
          {
            runId,
            messageId: entry.messageId,
            originalText: entry.text,
            modelSelection: entry.message?.followsThreadSelection
              ? (appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(target))?.projection
                  .thread.modelSelection ?? entry.run.modelSelection)
              : entry.run.modelSelection,
            followsThreadSelection: entry.message?.followsThreadSelection === true,
            existingAttachments: entry.attachments,
            ...(entry.context
              ? {
                  context: entry.context,
                }
              : {}),
          },
          makeQueuedRunsAtom({
            threadId: target.threadId,
            snapshot: threadEnvironment.snapshotAtom(target.environmentId),
            detailStatus: environmentThreadDetails.statusAtom(
              scopeThreadRef(target.environmentId, target.threadId),
            ),
            runs: Atom.make(
              (get) =>
                get(
                  environmentThreadDetails.quietThreadAtom(
                    scopeThreadRef(target.environmentId, target.threadId),
                  ),
                )?.projection.runs ?? null,
            ),
          }),
        );
        navigation.goBack();
      })().finally(() => {
        busyRef.current = false;
        setBusyRunId(null);
      });
      return;
    }
    if (!["steer", "remove", "next-tool", "after-turn"].includes(action)) return;
    if ((action === "steer" || action === "next-tool") && workspaceMissing) return;
    busyRef.current = true;
    setBusyRunId(runId);
    void Haptics.selectionAsync();
    await (async () => {
      if (action === "remove") {
        if (editing !== null) return;
        const entry = queuedRuns[index]!;
        const input = {
          threadId: target.threadId,
          runId,
          text: entry.text,
        };
        const paused = await edit({
          ...target,
          input: {
            ...input,
            editing: true,
          },
        });
        if (paused._tag !== "Success") return;
        const attachments: DraftComposerAttachment[] = [];
        await (async () => {
          for (const attachment of entry.attachments) {
            if (attachment.type !== "image" && attachment.type !== "file")
              throw new Error(gt`This attachment cannot be restored.`);
            if (connection._tag !== "Some")
              throw new Error(gt`Reconnect the environment to restore attachments.`);
            const url = assetUrlStateFromResult(
              await createAssetUrl({
                environmentId: target.environmentId,
                input: {
                  resource: {
                    _tag: "attachment",
                    attachmentId: attachment.id,
                  },
                },
              }),
              connection.value.httpBaseUrl,
            );
            if (url._tag !== "Success") throw new Error(gt`Could not restore an attachment.`);
            const downloaded = await downloadAttachmentForPreview({
              url: url.url,
              attachment,
              signal: AbortSignal.timeout(30_000),
            });
            if (!downloaded) throw new Error(gt`Could not restore an attachment.`);
            await (async () => {
              const fileUri = await persistComposerAttachmentFile(downloaded.uri, attachment.name);
              const common = {
                id: attachment.id,
                name: attachment.name,
                mimeType: attachment.mimeType,
                sizeBytes: attachment.sizeBytes,
                fileUri,
              };
              if (attachment.type === "image")
                attachments.push({
                  ...common,
                  type: "image",
                  previewUri: fileUri,
                  ...("source" in attachment
                    ? {
                        source: attachment.source,
                      }
                    : {}),
                });
              else if (attachment.type === "file")
                attachments.push({
                  ...common,
                  type: "file",
                  ...("source" in attachment
                    ? {
                        source: attachment.source,
                      }
                    : {}),
                });
            })().finally(() => {
              downloaded.dispose();
            });
          }
          const result = await cancel(
            buildCancelQueuedRunCommand({
              ...target,
              runId,
            }),
          );
          if (result._tag !== "Success") throw new Error(gt`Could not remove the queued message.`);
          restoreRemovedQueuedMessage(threadKey, {
            text: entry.text,
            context: entry.context,
            attachments,
          });
          if (queuedRuns.length > 1) navigation.goBack();
        })().catch(async (error: unknown) => {
          scheduleUnusedComposerAttachmentCleanup(attachments);
          await edit({
            ...target,
            input: {
              ...input,
              editing: false,
            },
          });
          Alert.alert(
            gt`Could not return the queued message`,
            error instanceof Error ? error.message : gt`Try again after reconnecting.`,
          );
        });
      } else if (workflow?.canSendNow) {
        await resume({ ...target, input: { threadId: target.threadId, runId } });
      } else if (
        workflow?.activeRun &&
        workflow.canPromoteToSteer &&
        (queuedRuns[index]?.run.freshContext !== true || workflow.promoteSkipsCompaction === true)
      ) {
        const result = await promote({
          ...target,
          input: {
            threadId: target.threadId,
            queuedRunId: runId,
            targetRunId: workflow.activeRun.id,
            ...(action === "next-tool" || action === "after-turn"
              ? {
                  afterNextTool: action === "next-tool",
                }
              : {}),
          },
        });
        if (action === "steer" && result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          Dialog.alert(
            gt`Could not send queued message`,
            errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
          );
        }
      }
    })().finally(() => {
      busyRef.current = false;
      setBusyRunId(null);
    });
  };
  const canReorder = canOperate && workflow?.canReorder === true && queuedRuns.length > 1;
  const sourceLayout = dragRows?.find((row) => row.id === draggedRunId);
  const lastLayout = dragRows?.at(-1);
  const insertionOffset =
    previewBeforeRunId === undefined
      ? undefined
      : previewBeforeRunId === null
        ? lastLayout?.y === undefined || lastLayout.height === undefined
          ? undefined
          : lastLayout.y + lastLayout.height
        : dragRows?.find((row) => row.id === previewBeforeRunId)?.y;
  const queueRows = () =>
    queuedRuns.map(({ run }) => ({
      id: run.id,
      ...rowLayouts.current.get(run.id),
    }));
  const content = (
    <ScrollView
      nestedScrollEnabled
      className="flex-1"
      scrollEnabled={draggedRunId === null}
      // UIKit must inset content beneath the floating translucent iOS header.
      contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
      contentContainerClassName="px-5 pb-6"
      contentContainerStyle={{
        paddingBottom: Math.max(insets.bottom, 16) + 8,
      }}
    >
      {workflow?.isHeld && queuedRuns.length > 0 ? (
        <View className="gap-2 px-5 py-3">
          <Text className="text-sm text-foreground-muted">
            {editing ? gt`Queue paused while editing` : gt`Queue paused`}
          </Text>
          <Button
            label={gt`Resume queue`}
            disabled={workspaceMissing || resuming || busyRunId !== null || editing !== null}
            onPress={async () => {
              if (workspaceMissing || busyRef.current) return;
              busyRef.current = true;
              setResuming(true);
              const result = await resume({
                ...target,
                input: {
                  threadId: target.threadId,
                },
              });
              busyRef.current = false;
              setResuming(false);
              // A usage limit holds the queue until the composer's Resume thread continues the run.
              if (result._tag === "Failure") {
                if (!isAtomCommandInterrupted(result)) {
                  const error = squashAtomCommandFailure(result);
                  Dialog.alert(
                    gt`Could not resume queue`,
                    errorDisplayMessage(error, m) ?? gt`Try again.`,
                  );
                }
                return;
              }
              armAgentAwarenessLiveActivityForLocalWork({
                environmentId: target.environmentId,
                threadTitle: threadShell?.title ?? "",
                projectTitle:
                  appAtomRegistry.get(environmentServerConfigsAtom).get(target.environmentId)
                    ?.environment.label ?? "T3 Code",
              });
            }}
          />
        </View>
      ) : null}
      {editBlockedReason !== null && queuedRuns.length > 0 ? (
        <Text className="px-5 py-3 text-sm text-foreground-muted">{editBlockedReason}</Text>
      ) : null}
      {queuedRuns.length === 0 ? (
        <Text className="px-5 pt-6 text-center text-sm text-foreground-muted">
          <T>No messages waiting in this queue.</T>
        </Text>
      ) : null}
      {queuedRuns.map(({ run, text, attachments, context, message }, index) => {
        const layout = dragRows?.find((row) => row.id === run.id);
        const offset =
          sourceLayout?.y !== undefined &&
          sourceLayout.height !== undefined &&
          layout?.y !== undefined &&
          insertionOffset !== undefined
            ? threadDragGapOffset(layout.y, sourceLayout.y, sourceLayout.height, insertionOffset)
            : 0;
        const controls = resolveThreadQueueRowControls({
          busy: busyRunId !== null || draggedRunId !== null || editing !== null,
          canPromoteToSteer:
            !workspaceMissing &&
            (workflow?.canPromoteToSteer ?? false) &&
            !queuedRuns[index]!.stopBlocksPromotion &&
            (!queuedRuns[index]!.startsOwnTurn || workflow?.promoteSkipsCompaction === true),
          canSendNow: !workspaceMissing && workflow?.canSendNow === true,
          canReorder: canOperate && (workflow?.canReorder ?? false),
          index,
          isEditing: editing?.runId === run.id,
          isSavingEdit,
          isGuestMessage: context?.guest !== undefined,
          editBlocked: editBlockedReason !== null,
          queuedCount: queuedRuns.length,
          text: withoutVoiceReferences(text, context, attachments),
        });
        const title =
          composerModelMentionsToPlainText(
            controls.displayText,
            (source) => mentionedModels.find((model) => model.source === source)?.label,
          ) || (attachments.length > 0 ? gt`Attachments` : gt`Queued message`);
        return (
          <QueueShiftedRow
            key={run.id}
            offset={offset}
            dragging={draggedRunId !== null}
            lifted={draggedRunId === run.id}
            onLayout={({ nativeEvent }) => rowLayouts.current.set(run.id, nativeEvent.layout)}
          >
            <Animated.View
              className="flex-row items-center border-b border-border bg-sheet"
              style={
                draggedRunId === run.id
                  ? {
                      transform: [
                        {
                          translateY: translation,
                        },
                      ],
                      zIndex: 1,
                      opacity: 0.85,
                    }
                  : undefined
              }
            >
              {canReorder ? (
                // Keep the vertical handle outside the sideways swipeable so their pans do not race.
                <QueueDragHandle
                  disabled={busyRunId !== null}
                  title={title}
                  canMoveUp={controls.canMoveUp}
                  canMoveDown={controls.canMoveDown}
                  onStep={(action) => void act(run.id, action)}
                  onStart={() => {
                    const rows = queueRows();
                    const beforeRunId = resolveQueueDragBeforeRunId(rows, run.id, 0);
                    drag.current = {
                      runId: run.id,
                      order,
                      beforeRunId,
                      rows,
                    };
                    translation.setValue(0);
                    setDragRows(rows);
                    setPreviewBeforeRunId(beforeRunId);
                    setDraggedRunId(run.id);
                    void Haptics.selectionAsync();
                  }}
                  onMove={(y) => {
                    const current = drag.current;
                    if (current?.runId !== run.id || current.order !== order) return;
                    translation.setValue(y);
                    const before = resolveQueueDragBeforeRunId(current.rows, run.id, y);
                    if (current.beforeRunId !== before) {
                      current.beforeRunId = before;
                      setPreviewBeforeRunId(before);
                    }
                  }}
                  onEnd={(y, success) => {
                    const started = drag.current;
                    const stop = () => {
                      if (drag.current !== started) return;
                      drag.current = null;
                      setDraggedRunId(null);
                      setPreviewBeforeRunId(undefined);
                      setDragRows(null);
                      translation.setValue(0);
                    };
                    if (!success || started?.order !== order || started.runId !== run.id) {
                      stop();
                      return;
                    }
                    const before = resolveQueueDropBeforeRunId(started.rows, run.id, y);
                    if (before === undefined) {
                      stop();
                      return;
                    }
                    const source = started.rows.find((row) => row.id === run.id);
                    const tail = started.rows.at(-1);
                    const insertion =
                      before === null
                        ? tail?.y !== undefined && tail.height !== undefined
                          ? tail.y + tail.height
                          : undefined
                        : started.rows.find((row) => row.id === before)?.y;
                    if (
                      source?.y !== undefined &&
                      source.height !== undefined &&
                      insertion !== undefined
                    ) {
                      Animated.timing(translation, {
                        toValue: insertion - source.y - (insertion > source.y ? source.height : 0),
                        duration: 160,
                        useNativeDriver: true,
                      }).start();
                    }
                    setPreviewBeforeRunId(before);
                    void move(run.id, before).finally(stop);
                  }}
                />
              ) : null}
              <QueueRowSwipeable
                enabled={draggedRunId === null && busyRunId === null && controls.canDismiss}
                background={theme["--color-sheet"]}
                onRemove={() => void act(run.id, "remove")}
              >
                <View className="flex-row items-center">
                  <Menu
                    accessibilityLabel={gt`Actions for queued message ${{ number: index + 1 }}`}
                    shouldOpenOnLongPress
                    style={{ flex: 1 }}
                    actions={[
                      ...(workflow?.canPromoteToSteer || workflow?.canSendNow
                        ? [
                            ...(supportsNextToolQueue
                              ? [
                                  {
                                    id: run.queueAfterNextTool ? "after-turn" : "next-tool",
                                    title: run.queueAfterNextTool
                                      ? gt`Run after current turn`
                                      : gt`Steer after next tool call`,
                                    attributes: { disabled: !controls.canSend },
                                  },
                                ]
                              : []),
                            {
                              id: "steer",
                              title: workflow?.canSendNow ? gt`Send now` : gt`Steer now`,
                              attributes: { disabled: !controls.canSend },
                              image: "arrow.turn.left.up",
                            },
                          ]
                        : []),
                      {
                        id: "edit",
                        title: gt({ context: "verb, menu action" })`Edit`,
                        attributes: { disabled: !controls.canEdit },
                        image: "pencil",
                      },
                      {
                        id: "up",
                        title: gt`Move up`,
                        attributes: { disabled: !controls.canMoveUp },
                      },
                      {
                        id: "down",
                        title: gt`Move down`,
                        attributes: { disabled: !controls.canMoveDown },
                      },
                      {
                        id: "remove",
                        title: gt({ context: "verb, menu action" })`Remove`,
                        attributes: { disabled: !controls.canDismiss, destructive: true },
                      },
                    ]}
                    onPressAction={({ nativeEvent }) =>
                      void act(run.id, nativeEvent.event as QueueAction)
                    }
                  >
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={title}
                      accessibilityHint={
                        controls.canEdit
                          ? run.queueAfterNextTool
                            ? gt`Sends after next tool call. Opens this message in the composer for editing`
                            : gt`Sends after current turn. Opens this message in the composer for editing`
                          : (editBlockedReason ?? undefined)
                      }
                      disabled={!controls.canEdit}
                      onPress={() => void act(run.id, "edit")}
                      className="min-h-14 flex-row items-center gap-2.5 py-2.5 active:opacity-70"
                    >
                      <QueueAttachmentThumbnails
                        environmentId={target.environmentId}
                        attachments={attachments}
                        onPressPreview={setPreviewFile}
                      />
                      <View className="min-w-0 flex-1">
                        {message ? (
                          <QueuedRunSender environmentId={target.environmentId} message={message} />
                        ) : null}
                        <Text
                          className={
                            controls.isEditing
                              ? "min-w-0 flex-1 text-sm text-foreground-muted"
                              : "min-w-0 flex-1 text-sm text-foreground"
                          }
                          numberOfLines={1}
                        >
                          {context?.guest === undefined ? null : (
                            <Text className="font-t3-medium text-adaptive-fuchsia-600-300">
                              {`${context.guest.name}  `}
                            </Text>
                          )}
                          {title}
                        </Text>
                      </View>
                      <View className="shrink-0 flex-row items-center gap-1">
                        <SymbolView
                          name={run.queueAfterNextTool ? "hammer" : "clock"}
                          size={12}
                          tintColorClassName="accent-foreground-muted"
                        />
                        <Text className="text-2xs text-foreground-muted">
                          {run.queueAfterNextTool ? gt`After tool` : gt`After turn`}
                        </Text>
                      </View>
                      {controls.isEditing ? (
                        <Text className="shrink-0 text-2xs tracking-wide text-primary">
                          {gt({
                            context: "status badge on the queued message being edited",
                          })`Editing`.toUpperCase()}
                        </Text>
                      ) : null}
                    </Pressable>
                  </Menu>
                  {workflow?.canPromoteToSteer || workflow?.canSendNow ? (
                    // Outside the edit row and full row height, so a near miss never opens the editor.
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={
                        workflow?.canSendNow
                          ? gt`Send message ${{ number: index + 1 }} now`
                          : gt`Steer with message ${{ number: index + 1 }} now`
                      }
                      disabled={!controls.canSend}
                      onPress={() => void act(run.id, "steer")}
                      className="shrink-0 justify-center self-stretch pl-4 active:opacity-70 disabled:opacity-40"
                    >
                      <View className="min-h-9 flex-row items-center gap-1.5 rounded-full bg-primary px-4">
                        <SymbolView
                          name={workflow?.canSendNow ? "arrow.up" : "arrow.turn.left.up"}
                          size={13}
                          tintColorClassName="accent-primary-foreground"
                        />
                        <Text className="font-t3-medium text-sm text-primary-foreground">
                          {workflow?.canSendNow
                            ? gt`Send now`
                            : gt({
                                context: "verb, sends the message into the running turn",
                              })`Steer`}
                        </Text>
                      </View>
                    </Pressable>
                  ) : null}
                </View>
              </QueueRowSwipeable>
            </Animated.View>
          </QueueShiftedRow>
        );
      })}
    </ScrollView>
  );
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <View collapsable={false} className="flex-1 bg-sheet">
        <SheetHeader
          title={gt({ context: "title of the queued messages sheet" })`Queued`}
          onClose={() => navigation.goBack()}
        />
        <ScreenContent>{content}</ScreenContent>
      </View>
      <FilePreviewModal source={previewFile} onRequestClose={() => setPreviewFile(null)} />
    </GestureHandlerRootView>
  );
}

function QueueShiftedRow(props: {
  readonly offset: number;
  readonly dragging: boolean;
  readonly lifted: boolean;
  readonly onLayout: React.ComponentProps<typeof View>["onLayout"];
  readonly children: React.ReactNode;
}) {
  const { dragging, offset } = props;
  const style = useAnimatedStyle(() => ({
    transform: [
      {
        translateY: dragging
          ? withTiming(offset, {
              duration: 160,
              reduceMotion: ReduceMotion.System,
            })
          : offset,
      },
    ],
  }));
  return (
    <Reanimated.View
      onLayout={props.onLayout}
      style={[
        style,
        {
          zIndex: props.lifted ? 1 : 0,
        },
      ]}
    >
      {props.children}
    </Reanimated.View>
  );
}
function QueueRowSwipeable(props: {
  readonly enabled: boolean;
  readonly background: string;
  readonly onRemove: () => void;
  readonly children: React.ReactNode;
}) {
  const swipeableRef = useRef<SwipeableMethods | null>(null);
  const gt = useGT();
  const m = useMessages();
  return (
    <ReanimatedSwipeable
      ref={swipeableRef}
      enabled={props.enabled}
      friction={2}
      rightThreshold={40}
      overshootRight={false}
      // Require a clearly sideways swipe to avoid competing with sheet scroll and drag handles.
      failOffsetY={[-12, 12]}
      containerStyle={{
        backgroundColor: props.background,
        flex: 1,
      }}
      childrenContainerStyle={{
        backgroundColor: props.background,
      }}
      onSwipeableOpen={(direction) => {
        // oxlint-disable-next-line typescript/no-unsafe-enum-comparison -- SwipeDirection.RIGHT is the string "right" at runtime, and comparing the literal avoids a runtime import of the enum from the library's internal props module
        if (direction !== "right") return;
        swipeableRef.current?.close();
        props.onRemove();
      }}
      renderRightActions={() => (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={m(REMOVE_QUEUED_MESSAGE_ACCESSIBILITY_LABEL)}
          disabled={!props.enabled}
          onPress={() => {
            swipeableRef.current?.close();
            props.onRemove();
          }}
          className="items-center justify-center bg-danger active:opacity-70 disabled:opacity-40"
          style={{
            width: REMOVE_ACTION_WIDTH,
          }}
        >
          <SymbolView name="trash" size={16} tintColorClassName="accent-danger-foreground" />
          <Text className="pt-1 text-2xs font-t3-medium text-danger-foreground">
            {gt({ context: "verb, menu action" })`Remove`}
          </Text>
        </Pressable>
      )}
    >
      {props.children}
    </ReanimatedSwipeable>
  );
}
function QueueAttachmentThumbnails(props: {
  readonly environmentId: EnvironmentId;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly onPressPreview: (source: FilePreviewSource) => void;
}) {
  const images = props.attachments.filter((attachment) => attachment.mimeType.startsWith("image/"));
  const gallery = images.map((attachment) => queueImagePreview(props.environmentId, attachment));
  const shown = images.slice(0, THUMBNAIL_LIMIT);
  const overflow = props.attachments.length - shown.length;
  if (props.attachments.length === 0) return null;
  return (
    <View className="shrink-0 flex-row items-center gap-1">
      {shown.map((attachment) => (
        <QueueAttachmentThumbnail
          key={attachment.id}
          environmentId={props.environmentId}
          attachment={attachment}
          onPress={() =>
            props.onPressPreview({
              ...queueImagePreview(props.environmentId, attachment),
              gallery,
            })
          }
        />
      ))}
      {overflow > 0 ? (
        <View className="h-6 min-w-6 items-center justify-center rounded bg-subtle px-1">
          <Text className="text-2xs tabular-nums text-foreground-muted">
            {shown.length === 0 ? `${overflow}` : `+${overflow}`}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function queueAttachmentResource(attachment: ChatAttachment) {
  return {
    _tag: "attachment",
    attachmentId: attachment.id,
    fileName: attachment.name,
    mimeType: attachment.mimeType,
    disposition: "inline",
  } as const;
}

function queueImagePreview(environmentId: EnvironmentId, attachment: ChatAttachment) {
  const resource = queueAttachmentResource(attachment);
  return {
    kind: "image",
    environmentId,
    resource,
    name: attachment.name,
    mimeType: attachment.mimeType,
    actionsSource: {
      name: attachment.name,
      mimeType: attachment.mimeType,
      environmentId,
      resource,
    },
  } as const;
}

function QueueAttachmentThumbnail(props: {
  readonly environmentId: EnvironmentId;
  readonly attachment: ChatAttachment;
  readonly onPress: () => void;
}) {
  const resource = queueAttachmentResource(props.attachment);
  const url = useAssetUrl(props.environmentId, resource);
  const gt = useGT();
  return (
    // Its own press target, so tapping an image previews it instead of editing the message.
    <Pressable
      accessibilityRole="imagebutton"
      accessibilityLabel={gt`Open ${{ name: props.attachment.name }}`}
      hitSlop={6}
      onPress={props.onPress}
      className="active:opacity-70"
    >
      {url === null ? (
        <View className="h-6 w-6 rounded bg-subtle" />
      ) : (
        <Image
          source={assetImageSource(props.environmentId, resource, url)}
          cachePolicy="memory-disk"
          contentFit="cover"
          style={{ width: 24, height: 24, borderRadius: 4 }}
          accessibilityIgnoresInvertColors
        />
      )}
    </Pressable>
  );
}
function QueueDragHandle(props: {
  disabled: boolean;
  title: string;
  canMoveUp: boolean;
  canMoveDown: boolean;
  onStep: (action: "up" | "down") => void;
  onStart: () => void;
  onMove: (y: number) => void;
  onEnd: (y: number, success: boolean) => void;
}) {
  const gt = useGT();
  const onStart = useEffectEvent(() => props.onStart());
  const onMove = useEffectEvent((y: number) => props.onMove(y));
  const onEnd = useEffectEvent((y: number, success: boolean) => props.onEnd(y, success));
  // oxlint-disable-next-line react/capitalized-calls -- Gesture.Pan is a gesture factory, not a React component.
  const gesture = Gesture.Pan()
    .enabled(!props.disabled)
    .minDistance(0)
    .shouldCancelWhenOutside(false)
    .runOnJS(true)
    .onStart(() => onStart())
    .onUpdate((event) => onMove(event.translationY))
    .onFinalize((event, success) => onEnd(event.translationY, success));
  return (
    <GestureDetector gesture={gesture}>
      <View
        collapsable={false}
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel={gt`Reorder ${{ title: props.title }}`}
        accessibilityState={{
          disabled: props.disabled,
        }}
        accessibilityActions={[
          ...(props.canMoveUp
            ? [
                {
                  name: "decrement",
                  label: gt`Move up`,
                },
              ]
            : []),
          ...(props.canMoveDown
            ? [
                {
                  name: "increment",
                  label: gt`Move down`,
                },
              ]
            : []),
        ]}
        onAccessibilityAction={({ nativeEvent }) => {
          if (props.disabled) return;
          if (nativeEvent.actionName === "decrement" && props.canMoveUp) props.onStep("up");
          if (nativeEvent.actionName === "increment" && props.canMoveDown) props.onStep("down");
        }}
        className="h-12 w-8 items-center justify-center"
      >
        <SymbolView
          name="line.3.horizontal"
          size={16}
          tintColorClassName="accent-foreground-muted"
        />
      </View>
    </GestureDetector>
  );
}

type QueuedRunMessage = NonNullable<
  NonNullable<ReturnType<typeof useThreadQueueWorkflow>>["queuedRuns"][number]["message"]
>;

/** Who sent a queued message, as its sent form shows it in the thread. */
function QueuedRunSender(props: {
  readonly environmentId: EnvironmentId;
  readonly message: QueuedRunMessage;
}) {
  const gt = useGT();
  const { attribution, scheduledTaskId } = resolveUserMessagePresentation(props.message);
  const senderThreadId = attribution === "agent" ? props.message.senderThreadId : undefined;
  // A linked environment's agent sent it from a thread there.
  const linkedSender = attribution === "agent" ? props.message.linkedSender : undefined;
  const senderShell = useQuietThreadShell(
    linkedSender ?? (senderThreadId ? scopeThreadRef(props.environmentId, senderThreadId) : null),
  );
  const tasks = useEnvironmentQuery(
    scheduledTaskId
      ? serverEnvironment.scheduledTasksLive({ environmentId: props.environmentId, input: {} })
      : null,
  );
  const sender =
    attribution === "automation"
      ? {
          icon: "calendar.badge.clock" as const,
          label:
            tasks.data?.tasks.find((task) => task.id === scheduledTaskId)?.title ?? gt`Automation`,
        }
      : attribution === "agent"
        ? {
            icon: "bubble.left.and.bubble.right" as const,
            label: senderShell?.title.trim() || linkedSender?.title.trim() || gt`Agent`,
          }
        : attribution === "t3code"
          ? { icon: null, label: gt`Sent by T3 Code` }
          : null;
  if (sender === null) return null;
  return (
    <View className="flex-row items-center gap-1">
      {sender.icon ? (
        <SymbolView
          name={sender.icon}
          size={11}
          weight="medium"
          tintColorClassName="accent-foreground-muted"
          type="monochrome"
        />
      ) : null}
      <Text
        numberOfLines={1}
        className="min-w-0 shrink font-t3-medium text-2xs text-foreground-muted"
      >
        {sender.label}
      </Text>
    </View>
  );
}
