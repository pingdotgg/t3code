import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useAtomValue } from "@effect/atom-react";
import {
  makeQueuedRunsAtom,
  queuedRunEditBlockedReason,
} from "@t3tools/client-runtime/queued-run-edit";
import { composerModelMentionsToPlainText } from "@t3tools/client-runtime/composer-model-mentions";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { queuedSkillRestart } from "@t3tools/client-runtime/state/thread-execution";
import {
  canMergeQueuedRuns,
  pendingQueueOrder,
  planQueuedRunDragReorder,
} from "@t3tools/client-runtime/state/thread-workflows";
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
import { msg, T, useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { Gesture, GestureDetector, GestureHandlerRootView } from "react-native-gesture-handler";
import ReanimatedSwipeable, {
  type SwipeableMethods,
} from "react-native-gesture-handler/ReanimatedSwipeable";
import Reanimated, { ReduceMotion, useAnimatedStyle, withTiming } from "react-native-reanimated";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Menu } from "../../components/ui/Menu";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useAssetUrl } from "../../state/assets";
import { armAgentAwarenessLiveActivityForLocalWork } from "../agent-awareness/remoteRegistration";
import type { ThreadSwipeAccessibility } from "../home/thread-swipe-actions";
import { useMissingWorkspace } from "./useThreadWorkspace";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useModelMentions } from "../../state/model-mentions";
import { assetImageSource } from "../../lib/assetImageSource";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  beginQueuedRunEdit,
  isQueuedRunEditSaving,
  useQueuedRunEdit,
  useQueuedRunEditSaving,
} from "../../state/queued-run-edit";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  REMOVE_QUEUED_MESSAGE_ACCESSIBILITY_LABEL,
  buildCancelQueuedRunCommand,
  resolveThreadQueueRowControls,
} from "./threadQueueControlPresentation";

const REMOVE_ACTION_WIDTH = 76;
const THUMBNAIL_LIMIT = 3;
const EMPTY_QUEUED_COUNT_ATOM = Atom.make(0).pipe(
  Atom.withLabel("mobile-thread-queue-count:empty"),
);

type QueueTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
type QueueAction = "steer" | "copy" | "merge" | "edit" | "remove";

type QueueDragState = {
  readonly runId: RunId;
  readonly startIndex: number;
  readonly targetIndex: number;
  readonly draggedHeight: number;
  readonly translationX: number;
  readonly translationY: number;
};

function useThreadQueueWorkflow(target: QueueTarget) {
  return useAtomValue(environmentThreadDetails.queueWorkflowAtom(target));
}

export function useThreadQueuedCount(target: QueueTarget | null) {
  return useAtomValue(
    target === null ? EMPTY_QUEUED_COUNT_ATOM : environmentThreadDetails.queuedCountAtom(target),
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

export function ThreadQueueSheet({ route }: StaticScreenProps<QueueTarget>) {
  const theme = useUniwindTheme();
  const target = route.params;
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const m = useMessages();
  const workflow = useThreadQueueWorkflow(target);
  const threadShell = useQuietThreadShell(target);
  const workspaceMissing = useMissingWorkspace(threadShell) !== null;
  const threadKey = scopedThreadKey(target.environmentId, target.threadId);
  const editing = useQueuedRunEdit(threadKey);
  const isSavingEdit = useQueuedRunEditSaving(threadKey);
  const pendingRequests = useAtomValue(environmentThreadDetails.pendingRequestsAtom(target));
  const serverQueuedRuns = workflow?.queuedRuns ?? [];
  const editBlockedReason = queuedRunEditBlockedReason(
    {
      openQuestionCount: pendingRequests?.userInputs.length ?? 0,
      otherEditOpen:
        editing !== null && serverQueuedRuns.some(({ run }) => run.id !== editing.runId),
    },
    m,
  );
  const promote = useAtomCommand(threadEnvironment.promoteQueuedRun, {
    label: "promote queued message",
    reportFailure: false,
  });
  const cancel = useAtomCommand(threadEnvironment.cancelQueuedRun, "remove queued message");
  const reorder = useAtomCommand(threadEnvironment.reorderQueuedRun, "reorder queued message");
  const merge = useAtomCommand(threadEnvironment.mergeQueuedRuns, "merge queued messages");
  const resume = useAtomCommand(threadEnvironment.resumeThreadQueue, "resume queue");
  const resumeHeldQueue = useAtomCommand(threadEnvironment.resumeThreadQueue, {
    label: "resume queue",
    reportFailure: false,
  });
  const [resuming, setResuming] = useState(false);
  const [busyRunId, setBusyRunId] = useState<RunId | null>(null);
  const [previewFile, setPreviewFile] = useState<FilePreviewSource | null>(null);
  const [dragState, setDragState] = useState<QueueDragState | null>(null);
  const [optimisticOrder, setOptimisticOrder] = useState<readonly RunId[] | null>(null);
  const [rowHeight, setRowHeight] = useState(56);
  const busyRef = useRef(false);
  const pending = pendingQueueOrder(serverQueuedRuns, optimisticOrder);
  if (optimisticOrder !== null && pending === null) setOptimisticOrder(null);
  const queuedRuns = pending ?? serverQueuedRuns;
  const mentionedModels = useModelMentions(
    target.environmentId,
    queuedRuns.map(({ text }) => text).join("\n"),
  );
  const canOperate = useEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope);

  const hadQueuedRuns = useRef(queuedRuns.length > 0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pops the navigator once the server-side queue empties after it had runs
  useEffect(() => {
    if (queuedRuns.length > 0) {
      hadQueuedRuns.current = true;
      return;
    }
    if (hadQueuedRuns.current) navigation.goBack();
  }, [navigation, queuedRuns.length]);

  const act = async (runId: RunId, action: QueueAction) => {
    if (busyRef.current) return;
    const index = queuedRuns.findIndex(({ run }) => run.id === runId);
    if (index < 0) return;
    if (action === "copy") {
      const entry = queuedRuns[index]!;
      const textToCopy = withoutVoiceReferences(
        entry.text,
        entry.context,
        entry.attachments,
      ).trim();
      if (textToCopy.length > 0) void copyTextWithHaptic(textToCopy);
      return;
    }
    if (action === "edit") {
      if (editBlockedReason !== null || isSavingEdit || isQueuedRunEditSaving(threadKey)) return;
      const entry = queuedRuns[index]!;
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
          ...(entry.context ? { context: entry.context } : {}),
        },
        makeQueuedRunsAtom({
          threadId: target.threadId,
          snapshot: threadEnvironment.snapshotAtom(target.environmentId),
          detailStatus: environmentThreadDetails.statusAtom(target),
          runs: Atom.make(
            (get) => get(environmentThreadDetails.quietThreadAtom(target))?.projection.runs ?? null,
          ),
        }),
      );
      navigation.goBack();
      return;
    }
    const nextEntry = queuedRuns[index + 1];
    if (action === "merge" && nextEntry === undefined) return;
    if (action === "steer" && workspaceMissing) return;
    setOptimisticOrder(null);
    busyRef.current = true;
    setBusyRunId(runId);
    void Haptics.selectionAsync();
    const result =
      action === "merge" && nextEntry !== undefined
        ? await merge({
            ...target,
            input: {
              threadId: target.threadId,
              targetRunId: runId,
              sourceRunId: nextEntry.run.id,
            },
          })
        : action === "remove"
          ? await cancel(buildCancelQueuedRunCommand({ ...target, runId }))
          : workflow?.canSendNow
            ? await resume({ ...target, input: { threadId: target.threadId, runId } })
            : workflow?.activeRun && workflow.canPromoteToSteer
              ? await promote({
                  ...target,
                  input: {
                    threadId: target.threadId,
                    queuedRunId: runId,
                    targetRunId: workflow.activeRun.id,
                  },
                })
              : null;
    busyRef.current = false;
    setBusyRunId(null);
    if (action !== "remove" && result?._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      const restart = queuedSkillRestart(error, workflow?.activeRun, m);
      if (restart) {
        Dialog.confirm({
          title: restart.title,
          message: restart.message,
          confirmText: restart.confirmText,
          cancelText: restart.cancelText,
          onConfirm: async () => {
            if (busyRef.current) return;
            busyRef.current = true;
            setBusyRunId(runId);
            const retry = await promote({
              ...target,
              input: { threadId: target.threadId, queuedRunId: runId, ...restart.input },
            });
            busyRef.current = false;
            setBusyRunId(null);
            if (retry._tag === "Failure" && !isAtomCommandInterrupted(retry)) {
              Dialog.alert(
                m(msg("Could not send queued message")),
                errorDisplayMessage(squashAtomCommandFailure(retry), m) ?? m(msg("Try again.")),
              );
            }
          },
        });
        return;
      }
      Dialog.alert(
        action === "merge"
          ? m(msg("Could not save the queued message"))
          : m(msg("Could not send queued message")),
        errorDisplayMessage(error, m) ?? m(msg("Try again.")),
      );
    }
  };

  const commitDragReorder = async (runId: RunId, targetIndex: number) => {
    const orderedRunIds = queuedRuns.map(({ run }) => run.id);
    const overRunId = orderedRunIds[targetIndex];
    if (overRunId === undefined || overRunId === runId) return;
    const plan = planQueuedRunDragReorder(orderedRunIds, runId, overRunId);
    if (plan === null) return;
    const optimisticNext = plan.orderedRunIds;
    setOptimisticOrder(optimisticNext);
    setBusyRunId(runId);
    const result = await reorder({
      ...target,
      input: { threadId: target.threadId, runId: plan.runId, beforeRunId: plan.beforeRunId },
    });
    setBusyRunId(null);
    if (result._tag === "Failure") {
      setOptimisticOrder((current) => (current === optimisticNext ? null : current));
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        Dialog.alert(
          m(msg("Could not save the queued message")),
          errorDisplayMessage(error, m) ?? m(msg("Try again.")),
        );
      }
    }
  };

  const startDrag = (runId: RunId, index: number) => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setDragState({
      runId,
      startIndex: index,
      targetIndex: index,
      draggedHeight: rowHeight,
      translationX: 0,
      translationY: 0,
    });
  };

  const updateDrag = (runId: RunId, index: number, translationX: number, translationY: number) => {
    setDragState((current) => {
      if (current === null || current.runId !== runId) return current;
      const step = Math.round(translationY / current.draggedHeight);
      const nextTarget = Math.max(0, Math.min(queuedRuns.length - 1, index + step));
      if (current.targetIndex !== nextTarget) {
        void Haptics.selectionAsync();
      }
      return {
        ...current,
        targetIndex: nextTarget,
        translationX,
        translationY,
      };
    });
  };

  const endDrag = (runId: RunId, index: number, translationY: number) => {
    const step = Math.round(translationY / Math.max(44, rowHeight));
    const finalTarget = Math.max(0, Math.min(queuedRuns.length - 1, index + step));
    setDragState(null);
    if (finalTarget !== index) {
      void commitDragReorder(runId, finalTarget);
    }
  };

  const recordRowHeight = (height: number) => {
    if (height > 0 && Math.abs(height - rowHeight) > 1) setRowHeight(height);
  };

  const content = (
    <ScrollView
      scrollEnabled={dragState === null}
      className="flex-1"
      // UIKit must inset content beneath the floating translucent iOS header.
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="pb-6"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      {workflow?.isHeld && queuedRuns.length > 0 ? (
        <View className="gap-2 px-5 py-3">
          <Text className="text-sm text-foreground-muted">
            <T>Queue paused</T>
          </Text>
          <Button
            label={gt`Resume queue`}
            disabled={workspaceMissing || resuming || busyRunId !== null}
            onPress={async () => {
              if (workspaceMissing || busyRef.current) return;
              busyRef.current = true;
              setResuming(true);
              const result = await resumeHeldQueue({
                ...target,
                input: { threadId: target.threadId },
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
        const controls = resolveThreadQueueRowControls({
          busy: busyRunId !== null,
          canPromoteToSteer:
            !workspaceMissing &&
            (workflow?.canPromoteToSteer ?? false) &&
            !queuedRuns[index]!.stopBlocksPromotion &&
            (!queuedRuns[index]!.startsOwnTurn || workflow?.promoteSkipsCompaction === true),
          canSendNow: !workspaceMissing && workflow?.canSendNow === true,
          editBlocked: editBlockedReason !== null,
          isEditing: editing?.runId === run.id,
          isSavingEdit,
          isGuestMessage: context?.guest !== undefined,
          text: withoutVoiceReferences(text, context, attachments),
        });
        const title =
          composerModelMentionsToPlainText(
            controls.displayText,
            (source) => mentionedModels.find((model) => model.source === source)?.label,
          ) || (attachments.length > 0 ? gt`Attachments` : gt`Queued message`);
        // iOS exposes the menu around the row to VoiceOver, not the row, so both carry the action.
        const removeAccessibility: ThreadSwipeAccessibility = {
          accessibilityActions: controls.canDismiss
            ? [{ name: "remove", label: m(REMOVE_QUEUED_MESSAGE_ACCESSIBILITY_LABEL) }]
            : [],
          onAccessibilityAction: ({ nativeEvent }) => {
            if (nativeEvent.actionName === "remove") void act(run.id, "remove");
          },
        };
        const nextEntry = queuedRuns[index + 1];
        const canMerge =
          canOperate &&
          nextEntry !== undefined &&
          canMergeQueuedRuns(queuedRuns[index]!, nextEntry);
        const mergeDisabled =
          resuming ||
          busyRunId !== null ||
          editing?.runId === run.id ||
          editing?.runId === nextEntry?.run.id;
        const canCopy = withoutVoiceReferences(text, context, attachments).trim().length > 0;
        const canDragRow =
          canOperate &&
          queuedRuns.length > 1 &&
          !controls.isEditing &&
          busyRunId === null &&
          !resuming &&
          message?.delegatedCompletion === undefined &&
          message?.notification === undefined;
        const isDragged = dragState?.runId === run.id;
        const draggedHeight = dragState?.draggedHeight ?? 56;
        const displacedOffset =
          dragState === null || isDragged
            ? 0
            : dragState.startIndex < dragState.targetIndex &&
                index > dragState.startIndex &&
                index <= dragState.targetIndex
              ? -draggedHeight
              : dragState.startIndex > dragState.targetIndex &&
                  index >= dragState.targetIndex &&
                  index < dragState.startIndex
                ? draggedHeight
                : 0;
        const previousEntry = queuedRuns[index - 1];
        const canMoveUp =
          previousEntry !== undefined &&
          previousEntry.message?.delegatedCompletion === undefined &&
          previousEntry.message?.notification === undefined;
        const canMoveDown =
          nextEntry !== undefined &&
          nextEntry.message?.delegatedCompletion === undefined &&
          nextEntry.message?.notification === undefined;
        return (
          <QueueRowContainer
            key={run.id}
            lifted={isDragged}
            leadingHandle={canDragRow}
            offsetX={isDragged ? dragState.translationX : 0}
            offsetY={isDragged ? dragState.translationY : displacedOffset}
            onHeight={recordRowHeight}
          >
            {canDragRow ? (
              <QueueDragHandle
                canMoveUp={canMoveUp}
                canMoveDown={canMoveDown}
                onMoveUp={() => void commitDragReorder(run.id, index - 1)}
                onMoveDown={() => void commitDragReorder(run.id, index + 1)}
                onStart={() => startDrag(run.id, index)}
                onMove={(translationX, translationY) =>
                  updateDrag(run.id, index, translationX, translationY)
                }
                onEnd={(translationY, cancelled) => {
                  if (cancelled) {
                    setDragState((current) => (current?.runId === run.id ? null : current));
                    return;
                  }
                  endDrag(run.id, index, translationY);
                }}
              />
            ) : null}
            <QueueRowSwipeable
              enabled={busyRunId === null && controls.canDismiss}
              background={theme["--color-sheet"]}
              onRemove={() => void act(run.id, "remove")}
            >
              <View className="flex-row items-center">
                <Menu
                  {...removeAccessibility}
                  accessibilityLabel={gt`Actions for queued message ${{ number: index + 1 }}`}
                  shouldOpenOnLongPress
                  style={{ flex: 1 }}
                  actions={[
                    ...(workflow?.canPromoteToSteer || workflow?.canSendNow
                      ? [
                          {
                            id: "steer",
                            title: gt`Send now`,
                            attributes: { disabled: !controls.canSend },
                            image: "arrow.up",
                          },
                        ]
                      : []),
                    ...(canCopy
                      ? [
                          {
                            id: "copy",
                            title: gt({ context: "verb, menu action" })`Copy`,
                            image: "doc.on.doc",
                          },
                        ]
                      : []),
                    ...(canMerge
                      ? [
                          {
                            id: "merge",
                            title: gt`Merge with next`,
                            attributes: { disabled: mergeDisabled },
                            image: "rectangle.compress.vertical",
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
                    {...removeAccessibility}
                    accessibilityRole="button"
                    accessibilityLabel={title}
                    accessibilityHint={
                      controls.canEdit
                        ? gt`Opens this message in the composer for editing`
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
                    <View className="min-w-0 flex-1 gap-0.5">
                      {message ? (
                        <QueuedRunSender environmentId={target.environmentId} message={message} />
                      ) : null}
                      <Text
                        className={
                          controls.isEditing
                            ? "text-sm text-foreground-muted"
                            : "text-sm text-foreground"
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
                    {controls.isEditing ? (
                      <Text className="shrink-0 text-2xs tracking-wide text-primary-text">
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
                    accessibilityLabel={gt`Send now, queued message ${{ number: index + 1 }}`}
                    disabled={!controls.canSend}
                    onPress={() => void act(run.id, "steer")}
                    className="shrink-0 justify-center self-stretch pl-4 active:opacity-70 disabled:opacity-40"
                  >
                    <View className="min-h-9 flex-row items-center gap-1.5 rounded-full bg-primary px-4">
                      <SymbolView
                        name="arrow.up"
                        size={13}
                        tintColorClassName="accent-primary-foreground"
                      />
                      <Text className="font-t3-medium text-sm text-primary-foreground">
                        <T>Send now</T>
                      </Text>
                    </View>
                  </Pressable>
                ) : null}
              </View>
            </QueueRowSwipeable>
          </QueueRowContainer>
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

function QueueRowContainer(props: {
  readonly lifted: boolean;
  readonly leadingHandle: boolean;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly onHeight: (height: number) => void;
  readonly children: React.ReactNode;
}) {
  const { lifted, leadingHandle, offsetX, offsetY } = props;
  const style = useAnimatedStyle(() => ({
    transform: [
      {
        translateX: lifted
          ? offsetX
          : withTiming(0, { duration: 160, reduceMotion: ReduceMotion.System }),
      },
      {
        translateY: lifted
          ? offsetY
          : withTiming(offsetY, { duration: 160, reduceMotion: ReduceMotion.System }),
      },
    ],
    zIndex: lifted ? 20 : 0,
    opacity: lifted ? 0.94 : 1,
  }));
  return (
    <Reanimated.View
      style={style}
      onLayout={(event) => props.onHeight(event.nativeEvent.layout.height)}
      className={
        leadingHandle
          ? "flex-row items-center border-b border-border bg-sheet pr-5"
          : "flex-row items-center border-b border-border bg-sheet px-5"
      }
    >
      {props.children}
    </Reanimated.View>
  );
}

function QueueDragHandle(props: {
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
  readonly onMoveUp: () => void;
  readonly onMoveDown: () => void;
  readonly onStart: () => void;
  readonly onMove: (translationX: number, translationY: number) => void;
  readonly onEnd: (translationY: number, cancelled: boolean) => void;
}) {
  const gt = useGT();
  const onStart = useEffectEvent(() => props.onStart());
  const onMove = useEffectEvent((translationX: number, translationY: number) =>
    props.onMove(translationX, translationY),
  );
  const onEnd = useEffectEvent((translationY: number, cancelled: boolean) =>
    props.onEnd(translationY, cancelled),
  );
  const [gesture] = useState(() =>
    Gesture.Pan()
      .minDistance(0)
      .shouldCancelWhenOutside(false)
      .runOnJS(true)
      .onStart(() => onStart())
      .onUpdate((event) => onMove(event.translationX, event.translationY))
      .onFinalize((event, success) => onEnd(event.translationY, !success)),
  );
  const accessibilityActions = [
    ...(props.canMoveUp ? [{ name: "increment", label: gt`Move up` }] : []),
    ...(props.canMoveDown ? [{ name: "decrement", label: gt`Move down` }] : []),
  ];
  return (
    <GestureDetector gesture={gesture}>
      <View
        collapsable={false}
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel={gt`Reorder queued message`}
        accessibilityActions={accessibilityActions}
        onAccessibilityAction={(event) => {
          if (event.nativeEvent.actionName === "increment" && props.canMoveUp) {
            props.onMoveUp();
          } else if (event.nativeEvent.actionName === "decrement" && props.canMoveDown) {
            props.onMoveDown();
          }
        }}
        style={{
          width: 44,
          paddingLeft: 12,
          alignSelf: "stretch",
          alignItems: "flex-start",
          justifyContent: "center",
        }}
      >
        <SymbolView
          name="line.3.horizontal"
          size={18}
          tintColorClassName="accent-foreground-muted"
        />
      </View>
    </GestureDetector>
  );
}

function QueueRowSwipeable(props: {
  readonly enabled: boolean;
  readonly background: string;
  readonly onRemove: () => void;
  readonly children: React.ReactNode;
}) {
  const swipeableRef = useRef<SwipeableMethods | null>(null);
  const [open, setOpen] = useState(false);
  const gt = useGT();
  const m = useMessages();
  return (
    <ReanimatedSwipeable
      ref={swipeableRef}
      enabled={props.enabled}
      friction={2}
      rightThreshold={40}
      overshootRight={false}
      // Require a clearly sideways swipe to avoid competing with sheet scroll.
      failOffsetY={[-12, 12]}
      containerStyle={{ backgroundColor: props.background, flex: 1 }}
      childrenContainerStyle={{ backgroundColor: props.background }}
      onSwipeableClose={() => setOpen(false)}
      onSwipeableOpen={(direction) => {
        setOpen(true);
        // oxlint-disable-next-line typescript/no-unsafe-enum-comparison -- SwipeDirection.RIGHT is the string "right" at runtime, and comparing the literal avoids a runtime import of the enum from the library's internal props module
        if (direction !== "right") return;
        swipeableRef.current?.close();
        props.onRemove();
      }}
      renderRightActions={() => (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={m(REMOVE_QUEUED_MESSAGE_ACCESSIBILITY_LABEL)}
          // A closed row covers this button, so VoiceOver's tap on it would land on Send now.
          accessibilityElementsHidden={!open}
          importantForAccessibility={open ? "auto" : "no-hide-descendants"}
          disabled={!props.enabled}
          onPress={() => {
            swipeableRef.current?.close();
            props.onRemove();
          }}
          className="items-center justify-center bg-danger active:opacity-70 disabled:opacity-40"
          style={{ width: REMOVE_ACTION_WIDTH }}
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
