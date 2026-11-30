import { useAtomValue } from "@effect/atom-react";
import { useIsFocused, useNavigation } from "@react-navigation/native";
import type {
  EnvironmentId,
  PipelineRun,
  PipelineRunId,
  PipelineRunResult,
  ThreadId,
} from "@t3tools/contracts";
import {
  availablePipelineActions,
  createPipelineEscalationWatcher,
  pipelineAwaitingHandoffThreadId,
  pipelineRevisionAuthorLabel,
  pipelineRunNeedsAttention,
  pipelineRunNeedsYou,
  pipelineRunStateLabel,
  pipelineStepAwaitsHandoff,
  pipelineStepPosition,
  pipelineStepStatusLabel,
  pipelineStepWaitLabel,
  stepName,
} from "@t3tools/client-runtime/pipeline-run-presentation";
import {
  pipelineRunStepShells,
  possiblyStuckClock,
  threadBackgroundWait,
  type PipelineStepWait,
} from "@t3tools/client-runtime/state/pipeline-nesting";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { formatModelSlugName } from "@t3tools/shared/model";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";

import { StatusPill, type StatusTone } from "../../components/StatusPill";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { m, type MessageResolver } from "../../i18n/messages";
import { formatMessageTime } from "../../lib/time";
import { useNowMinuteMs } from "../../lib/clock";
import { environmentPresentations } from "../../state/presentation";
import { useQuietThreadShell, useQuietThreadShells } from "../../state/entities";
import { resolveThreadListV2Status, threadHasUnseenCompletion } from "./threadListV2";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useQuietThreadVisibleTurnItems } from "../../state/use-thread-detail";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { composerContextProse } from "@t3tools/shared/composerContextReferences";
import { MessageAttachmentList } from "./ThreadFeed";
import { pipelineStepTone, stepRevisions, type PipelineStepTone } from "./pipeline-run-view";
import { useOpenLinkedThread } from "./useOpenLinkedThread";

const SYNC_LOCK_MAX_MS = 5_000;

const STEP_TONES: Record<PipelineStepTone, Omit<StatusTone, "label">> = {
  active: { pillClassName: "bg-update", textClassName: "text-update-foreground" },
  success: {
    pillClassName: "bg-adaptive-emerald-500-a12-a16",
    textClassName: "text-adaptive-emerald-700-300",
  },
  danger: { pillClassName: "bg-danger", textClassName: "text-danger-foreground" },
  muted: { pillClassName: "bg-subtle", textClassName: "text-foreground-secondary" },
};

const ATTENTION_TONE: Omit<StatusTone, "label"> = {
  pillClassName: "bg-warning",
  textClassName: "text-warning-foreground",
};

function reportFailure(title: string, result: AtomCommandResult<unknown, unknown>) {
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    Dialog.alert(title, String(squashAtomCommandFailure(result)));
  }
}

/** What the current step's thread waits on after ending its turn without a handoff, and the stuck threshold. */
function useStepWait(environmentId: EnvironmentId, run: PipelineRun | null) {
  const childThreadId = pipelineAwaitingHandoffThreadId(run);
  const shell = useQuietThreadShell(
    childThreadId === null ? null : { environmentId, threadId: childThreadId },
  );
  const config = useAtomValue(environmentPresentations.serverConfigsAtom).get(environmentId);
  const nowMs = useNowMinuteMs();
  const clock = possiblyStuckClock(config?.settings, nowMs);
  return {
    wait: threadBackgroundWait(shell, clock),
    waitOf: (step: Parameters<typeof threadBackgroundWait>[0]) => threadBackgroundWait(step, clock),
    afterHours: clock?.afterHours,
  };
}

function runTone(
  run: PipelineRun,
  wait: PipelineStepWait | null,
  resolve: MessageResolver = m,
): StatusTone {
  switch (run.status) {
    case "running":
      return {
        label: resolve(msg("Running", { $context: "pipeline run status" })),
        ...STEP_TONES.active,
      };
    case "paused":
      if (!pipelineRunNeedsAttention(run, wait)) {
        return {
          label: resolve(msg("Waiting", { $context: "pipeline run status" })),
          ...STEP_TONES.active,
        };
      }
      if (wait === "possibly_stuck")
        return { label: pipelineStepWaitLabel(wait, resolve), ...ATTENTION_TONE };
      return {
        label:
          run.pauseReason === "awaiting_continue"
            ? resolve(msg("Paused", { $context: "pipeline run status" }))
            : resolve(msg("Needs attention", { $context: "pipeline run status" })),
        ...ATTENTION_TONE,
      };
    case "completed":
      return {
        label: resolve(msg("Completed", { $context: "pipeline run status" })),
        ...STEP_TONES.success,
      };
    default:
      return {
        label: resolve(msg("Cancelled", { $context: "pipeline run status" })),
        ...STEP_TONES.muted,
      };
  }
}

/** Compact "Step n/N" label for the step the run is at. */
function runProgressLabel(run: PipelineRun, resolve: MessageResolver = m): string {
  const total = run.definition.steps.length;
  return resolve(
    msg("Step {number}/{total}", { number: Math.min(run.currentStepIndex + 1, total), total }),
  );
}

const noop = () => {};

/** Every run push brings a new attachments array; keep up to 100 images from re-rendering. */
const StartingAttachments = memo(
  function StartingAttachments(props: {
    readonly attachments: PipelineRun["attachments"];
    readonly environmentId: EnvironmentId;
    readonly onPressPreview: (source: FilePreviewSource) => void;
  }) {
    return (
      <View className="gap-1 px-1">
        <MessageAttachmentList
          attachments={props.attachments}
          environmentId={props.environmentId}
          onPressPreview={props.onPressPreview}
          onPlaybackStart={noop}
        />
      </View>
    );
  },
  (previous, next) =>
    previous.environmentId === next.environmentId &&
    previous.onPressPreview === next.onPressPreview &&
    previous.attachments.length === next.attachments.length &&
    previous.attachments.every(
      (attachment, index) => attachment.id === next.attachments[index]?.id,
    ),
);

/**
 * Compact run header for the coordinator sheet: step n/N, name and status. It reads the run
 * without a panel, so the sheet's body stays the coordinator's own chat.
 */
export function PipelineRunSummaryHeader(props: {
  readonly environmentId: EnvironmentId;
  readonly runId: PipelineRunId;
  readonly topInset: number;
  readonly contentMaxWidth: number | undefined;
}) {
  const runQuery = useEnvironmentQuery(
    serverEnvironment.pipelineRunLive({
      environmentId: props.environmentId,
      input: { runId: props.runId },
    }),
  );
  const run = runQuery.data?.run ?? null;
  const { wait } = useStepWait(props.environmentId, run);
  const resolve = useMessages();
  if (run === null) return <View style={{ paddingTop: props.topInset }} />;
  const tone = runTone(run, wait, resolve);
  const stepIndex = Math.min(run.currentStepIndex, run.steps.length - 1);
  return (
    <View
      className="border-b border-border-subtle px-4 pb-2"
      style={{ paddingTop: props.topInset + 4 }}
    >
      <View
        className="w-full flex-row items-center gap-3 self-center"
        style={{ maxWidth: props.contentMaxWidth }}
      >
        <Text numberOfLines={1} className="min-w-0 flex-1 font-t3-medium text-sm text-foreground">
          {runProgressLabel(run, resolve)} · {stepName(run, stepIndex, resolve)}
        </Text>
        <StatusPill {...tone} size="compact" />
      </View>
    </View>
  );
}

/** Locks run actions while a command is in flight and until the run subscription shows its result. */
function usePipelineRunCommands(run: PipelineRun | null) {
  // `requestKey` covers the command in flight; `sync` keeps the action locked afterwards until the
  // run subscription shows the run the command returned, so a stale panel cannot act twice.
  const [requestKey, setRequestKey] = useState<string | null>(null);
  const [sync, setSync] = useState<{ readonly key: string; readonly updatedAt: string } | null>(
    null,
  );
  const inFlightRef = useRef(false);
  const busy =
    requestKey ??
    (sync !== null && (run === null || run.updatedAt < sync.updatedAt) ? sync.key : null);

  const perform = async (
    key: string,
    title: string,
    action: () => Promise<AtomCommandResult<PipelineRunResult, unknown>>,
  ) => {
    if (inFlightRef.current || busy !== null) return;
    inFlightRef.current = true;
    setRequestKey(key);
    const result = await action().finally(() => {
      inFlightRef.current = false;
      setRequestKey(null);
    });
    reportFailure(title, result);
    if (result._tag === "Success") {
      const updatedAt = result.value.run.updatedAt;
      setSync({ key, updatedAt });
      // A subscription that never catches up must not lock the run for good.
      setTimeout(
        () => setSync((current) => (current?.updatedAt === updatedAt ? null : current)),
        SYNC_LOCK_MAX_MS,
      );
    }
  };
  return { busy, perform };
}

/**
 * Run summary above a pipeline parent thread's chat (the coordinator): name, status and the run
 * actions. The steps and the starting prompt open in the Run sheet, so the chat keeps the screen.
 */
export function PipelineRunPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly runId: PipelineRunId;
  /** Space the native header covers; the feed below is laid out without automatic insets. */
  readonly topInset: number;
  readonly contentMaxWidth: number | undefined;
}) {
  const { environmentId } = props;
  const gt = useGT();
  const resolve = useMessages();
  const navigation = useNavigation();
  const runQuery = useEnvironmentQuery(
    serverEnvironment.pipelineRunLive({ environmentId, input: { runId: props.runId } }),
  );
  const run = runQuery.data?.run ?? null;
  const { wait, waitOf, afterHours } = useStepWait(environmentId, run);
  const openThread = useOpenLinkedThread();
  const shells = useQuietThreadShells();
  const { busy, perform } = usePipelineRunCommands(run);

  const canContinue = useAtomValue(
    serverEnvironment.continuePipelineRun.permissionAtom(environmentId),
  );
  const canRetry = useAtomValue(serverEnvironment.retryPipelineStep.permissionAtom(environmentId));
  const canSkip = useAtomValue(serverEnvironment.skipPipelineStep.permissionAtom(environmentId));
  const canCancel = useAtomValue(serverEnvironment.cancelPipelineRun.permissionAtom(environmentId));
  const continueRun = useAtomCommand(serverEnvironment.continuePipelineRun, {
    label: "pipeline continue",
    reportFailure: false,
  });
  const retryStep = useAtomCommand(serverEnvironment.retryPipelineStep, {
    label: "pipeline retry step",
    reportFailure: false,
  });
  const skipStep = useAtomCommand(serverEnvironment.skipPipelineStep, {
    label: "pipeline skip step",
    reportFailure: false,
  });
  const cancelRun = useAtomCommand(serverEnvironment.cancelPipelineRun, {
    label: "pipeline cancel",
    reportFailure: false,
  });

  const wrap = (children: ReactNode) => (
    <View
      className="border-b border-border-subtle px-4 pb-2"
      style={{ paddingTop: props.topInset }}
    >
      <View
        className="w-full gap-2 self-center rounded-[20px] border border-border-subtle bg-card-alt"
        style={{ maxWidth: props.contentMaxWidth }}
      >
        {children}
      </View>
    </View>
  );

  if (run === null) {
    return wrap(
      <View className="gap-3 p-4">
        <Text textRole="body" className="text-foreground-muted">
          {runQuery.error ?? gt("Loading pipeline…")}
        </Text>
        {runQuery.error !== null ? (
          <Button label={gt("Try again")} onPress={runQuery.refresh} />
        ) : null}
      </View>,
    );
  }

  const actions = availablePipelineActions(run);
  const stepIndex = run.currentStepIndex;
  const tone = runTone(run, wait, resolve);
  const stepInput = { runId: run.id, stepIndex };
  const currentStepName = stepName(run, Math.min(stepIndex, run.steps.length - 1), resolve);
  const actionsVisible = actions.continue || actions.retry || actions.skip || actions.cancel;
  const needsYou = pipelineRunNeedsYou(
    run,
    pipelineRunStepShells(shells, environmentId, run.id),
    resolveThreadListV2Status,
    waitOf,
    afterHours,
    resolve,
  );
  const needsYouThreadId = needsYou?.threadId ?? null;

  return wrap(
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt("Show pipeline steps")}
        onPress={() =>
          navigation.navigate("PipelineRun", {
            environmentId: String(environmentId),
            runId: String(run.id),
          })
        }
        className="gap-1 px-4 pt-3 active:opacity-70"
      >
        <View className="flex-row items-center justify-between gap-3">
          <Text
            textRole="body"
            className="min-w-0 shrink font-t3-bold text-foreground"
            numberOfLines={1}
          >
            {run.definition.name}
          </Text>
          <View className="flex-row items-center gap-2">
            <StatusPill {...tone} size="compact" />
            <SymbolView name="chevron.right" size={13} tintColorClassName="accent-icon-muted" />
          </View>
        </View>
        <Text textRole="footnote" className="text-foreground-secondary" numberOfLines={1}>
          {runProgressLabel(run, resolve)} · {currentStepName} ·{" "}
          {pipelineRunStateLabel(run, wait, resolve)}
        </Text>
      </Pressable>
      {needsYou !== null ? (
        <View className="flex-row flex-wrap items-center gap-2 px-4">
          <Text textRole="footnote" className="min-w-0 flex-1 font-t3-medium text-foreground">
            {needsYou.text}
          </Text>
          {needsYouThreadId !== null ? (
            <Button
              label={gt("Open {name}", { name: needsYou.stepName })}
              onPress={() =>
                openThread({
                  environmentId: String(environmentId),
                  threadId: String(needsYouThreadId),
                })
              }
            />
          ) : null}
        </View>
      ) : null}
      {run.error ? (
        <Text textRole="footnote" className="px-4 text-danger-text">
          {run.error}
        </Text>
      ) : null}
      {actionsVisible ? (
        <View className="flex-row flex-wrap items-center gap-2 px-4">
          {actions.continue ? (
            <Button
              label={gt("Continue", { $context: "verb, resumes a paused pipeline" })}
              tone="primary"
              accessibilityHint={gt("Runs {name}", { name: currentStepName })}
              disabled={!canContinue || busy !== null}
              loading={busy === "continue"}
              onPress={() =>
                void perform("continue", gt("Could not continue the pipeline"), () =>
                  continueRun({ environmentId, input: stepInput }),
                )
              }
            />
          ) : null}
          {actions.retry ? (
            <Button
              label={gt("Retry step")}
              accessibilityHint={gt("Runs {name} again", { name: currentStepName })}
              disabled={!canRetry || busy !== null}
              loading={busy === "retry"}
              onPress={() => {
                const retry = (restoreWorkspace: boolean) =>
                  void perform("retry", gt("Could not retry the step"), () =>
                    retryStep({
                      environmentId,
                      input: restoreWorkspace ? { ...stepInput, restoreWorkspace } : stepInput,
                    }),
                  );
                if (run.steps[stepIndex]?.canRestoreWorkspace !== true) {
                  retry(false);
                  return;
                }
                Dialog.alert(
                  gt("Retry {name}", { name: currentStepName }),
                  gt(
                    "Retry from step start undoes this step's file changes, then runs it again. Commits stay on the branch.",
                  ),
                  [
                    { text: gt("Retry from step start"), onPress: () => retry(true) },
                    { text: gt("Retry with current files"), onPress: () => retry(false) },
                    {
                      text: gt("Cancel", { $context: "dismiss a dialog" }),
                      style: "cancel",
                    },
                  ],
                );
              }}
            />
          ) : null}
          {actions.skip ? (
            <Button
              label={gt("Skip step")}
              accessibilityHint={gt("Moves past {name} without running it", {
                name: currentStepName,
              })}
              disabled={!canSkip || busy !== null}
              loading={busy === "skip"}
              onPress={() =>
                void perform("skip", gt("Could not skip the step"), () =>
                  skipStep({ environmentId, input: stepInput }),
                )
              }
            />
          ) : null}
          {actions.cancel ? (
            <Button
              label={gt("Cancel run")}
              tone="text"
              disabled={!canCancel || busy !== null}
              loading={busy === "cancel"}
              onPress={() =>
                Dialog.confirm({
                  title: gt("Cancel this pipeline?"),
                  message: gt(
                    "The current step is stopped and the remaining steps will not run. Finished steps keep their threads.",
                  ),
                  confirmText: gt("Cancel run"),
                  cancelText: gt("Keep running"),
                  destructive: true,
                  onConfirm: () =>
                    void perform("cancel", gt("Could not cancel the pipeline"), () =>
                      cancelRun({ environmentId, input: { runId: run.id } }),
                    ),
                })
              }
            />
          ) : null}
        </View>
      ) : null}
      <View className="h-1" />
    </>,
  );
}

/** The Run sheet's body: the run's steps, then its starting prompt and attachments. */
export function PipelineRunDetails(props: {
  readonly environmentId: EnvironmentId;
  readonly run: PipelineRun;
  /** Opens a step's thread; the sheet closes itself first. */
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const { environmentId, run } = props;
  const gt = useGT();
  const navigation = useNavigation();
  const { wait, waitOf, afterHours } = useStepWait(environmentId, run);
  const shells = useQuietThreadShells();
  const resolve = useMessages();
  const { busy, perform } = usePipelineRunCommands(run);
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [previewFile, setPreviewFile] = useState<FilePreviewSource | null>(null);
  const canRevise = useAtomValue(
    serverEnvironment.revisePipelineStep.permissionAtom(environmentId),
  );
  const canSetPause = useAtomValue(
    serverEnvironment.setPipelineStepPauseBefore.permissionAtom(environmentId),
  );
  const setPauseBefore = useAtomCommand(serverEnvironment.setPipelineStepPauseBefore, {
    label: "pipeline pause before",
    reportFailure: false,
  });

  const actions = availablePipelineActions(run);
  const stepIndex = run.currentStepIndex;
  const startingText = composerContextProse(run.input);
  // Image and file chips only bind the attachments listed above them.
  const contextChips = run.contextChips.filter(
    (chip) => chip.kind !== "image" && chip.kind !== "file",
  );
  const needsYou = pipelineRunNeedsYou(
    run,
    pipelineRunStepShells(shells, environmentId, run.id),
    resolveThreadListV2Status,
    waitOf,
    afterHours,
    resolve,
  );

  return (
    <View className="gap-3">
      {run.steps.map((step) => (
        <PipelineStepRow
          key={step.stepId}
          environmentId={environmentId}
          run={run}
          step={step}
          wait={step.index === stepIndex ? wait : null}
          current={step.index === stepIndex && run.status !== "completed"}
          needsYou={needsYou?.threadId != null && needsYou.stepIndex === step.index}
          pauseBeforeEditable={
            canSetPause && actions.canTogglePauseBefore(step.index) && busy === null
          }
          canSendFeedback={canRevise && actions.revise(step.index)}
          onOpenThread={props.onOpenThread}
          onSendFeedback={() =>
            navigation.navigate("PipelineFeedback", {
              environmentId: String(environmentId),
              runId: String(run.id),
              stepIndex: step.index,
            })
          }
          onTogglePauseBefore={(pauseBefore) =>
            void perform(`pause:${step.stepId}`, gt("Could not update the pipeline"), () =>
              setPauseBefore({
                environmentId,
                input: { runId: run.id, stepId: step.stepId, pauseBefore },
              }),
            )
          }
        />
      ))}
      <View className="gap-2 pt-2">
        {startingText.length > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              promptExpanded ? gt("Collapse starting prompt") : gt("Expand starting prompt")
            }
            onPress={() => setPromptExpanded((value) => !value)}
            className="gap-1 px-1 active:opacity-70"
          >
            <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
              <T>Starting prompt</T>
            </Text>
            <Text
              textRole="body"
              className="text-foreground"
              numberOfLines={promptExpanded ? undefined : 6}
              selectable={promptExpanded}
            >
              {startingText}
            </Text>
          </Pressable>
        ) : (
          <Text textRole="footnote" className="px-1 font-t3-medium text-foreground-muted">
            <T>Starting prompt</T>
          </Text>
        )}
        {run.attachments.length > 0 ? (
          <StartingAttachments
            attachments={run.attachments}
            environmentId={environmentId}
            onPressPreview={setPreviewFile}
          />
        ) : null}
        {contextChips.length > 0 ? (
          <View className="flex-row flex-wrap gap-1.5 px-1">
            {contextChips.map((chip) => (
              <View key={chip.contextId} className="rounded-full bg-subtle px-2.5 py-1">
                <Text textRole="footnote" className="text-foreground-muted" numberOfLines={1}>
                  {chip.label}
                </Text>
              </View>
            ))}
          </View>
        ) : null}
      </View>
      <FilePreviewModal source={previewFile} onRequestClose={() => setPreviewFile(null)} />
    </View>
  );
}

function PipelineStepRow(props: {
  readonly environmentId: EnvironmentId;
  readonly run: PipelineRun;
  readonly step: PipelineRun["steps"][number];
  /** What the step's thread waits on after ending its turn without a handoff. */
  readonly wait: PipelineStepWait | null;
  readonly current: boolean;
  /** The step the run's "needs you" line points at. */
  readonly needsYou: boolean;
  readonly pauseBeforeEditable: boolean;
  readonly canSendFeedback: boolean;
  readonly onSendFeedback: () => void;
  readonly onOpenThread: (
    threadId: NonNullable<PipelineRun["steps"][number]["childThreadId"]>,
  ) => void;
  readonly onTogglePauseBefore: (pauseBefore: boolean) => void;
}) {
  const { run, step } = props;
  const gt = useGT();
  const resolve = useMessages();
  const definition = run.definition.steps[step.index];
  const name = stepName(run, step.index, resolve);
  const [outputExpanded, setOutputExpanded] = useState(false);
  const childThreadId = step.childThreadId;
  const childShell = useQuietThreadShell(
    childThreadId === null ? null : { environmentId: props.environmentId, threadId: childThreadId },
  );
  // A wake turn runs the step again, so it reads as running whatever work is still pending.
  const awaitsHandoff =
    step.status === "running" &&
    pipelineStepAwaitsHandoff(run, step.index) &&
    childShell?.runtime?.activeRunId == null;
  const tone = props.needsYou
    ? ATTENTION_TONE
    : awaitsHandoff && props.wait !== null
      ? STEP_TONES.muted
      : STEP_TONES[pipelineStepTone(step.status)];
  const statusLabel =
    awaitsHandoff && props.wait !== null
      ? pipelineStepWaitLabel(props.wait, resolve)
      : props.needsYou && awaitsHandoff
        ? gt("No handoff", { $context: "pipeline step status" })
        : pipelineStepStatusLabel(step, resolve);
  const revisions = stepRevisions(run, step.index);
  const needsInput = childShell?.runtime?.status === "waiting";
  const details = [
    definition ? formatModelSlugName(definition.modelSelection.model) : null,
    step.attempt > 1 ? gt("Attempt {attempt}", { attempt: step.attempt }) : null,
  ].filter((detail): detail is string => detail !== null);

  const header = (
    <View className="gap-1">
      <View className="flex-row items-center justify-between gap-3">
        <Text
          textRole="body"
          className="min-w-0 shrink font-t3-medium text-foreground"
          numberOfLines={2}
        >
          {step.index + 1}. {name}
        </Text>
        <StatusPill label={statusLabel} {...tone} size="compact" />
      </View>
      {details.length > 0 ? (
        <Text textRole="footnote" className="text-foreground-muted" numberOfLines={1}>
          {details.join(" · ")}
        </Text>
      ) : null}
      {needsInput ? (
        <Text textRole="footnote" className="text-warning-text">
          <T>Waiting for your input in this step</T>
        </Text>
      ) : null}
    </View>
  );

  return (
    <View
      className={
        props.current
          ? "gap-3 rounded-[20px] border border-border bg-card-alt p-4"
          : "gap-3 rounded-[20px] border border-border-subtle bg-card-alt p-4"
      }
    >
      {childThreadId === null ? (
        header
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt("Open {name} thread", { name })}
          onPress={() => props.onOpenThread(childThreadId)}
          className="flex-row items-center gap-2 active:opacity-70"
        >
          <View className="min-w-0 flex-1">{header}</View>
          <SymbolView name="chevron.right" size={14} tintColorClassName="accent-icon-muted" />
        </Pressable>
      )}
      {step.error ? (
        <Text textRole="footnote" className="text-danger-text" selectable>
          {step.error}
        </Text>
      ) : null}
      {step.outputPreview ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={outputExpanded ? gt("Collapse output") : gt("Expand output")}
          onPress={() => setOutputExpanded((expanded) => !expanded)}
          className="gap-1 active:opacity-70"
        >
          <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
            {outputExpanded ? gt("Output") : gt("Output preview")}
          </Text>
          <Text
            textRole="footnote"
            className="text-foreground-secondary"
            numberOfLines={outputExpanded ? undefined : 4}
            selectable={outputExpanded}
          >
            {step.outputPreview}
          </Text>
        </Pressable>
      ) : null}
      {revisions.length > 0 ? (
        <View className="gap-2">
          <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
            <T context="heading, feedback sent to a pipeline step">Feedback</T>
          </Text>
          {revisions.map((revision) => (
            <View
              key={`${revision.createdAt}:${revision.author}`}
              className="gap-1 border-l-2 border-border pl-3"
            >
              <Text textRole="footnote" className="font-t3-medium text-foreground-secondary">
                {pipelineRevisionAuthorLabel(revision.author, resolve)} ·{" "}
                {formatMessageTime(revision.createdAt)}
              </Text>
              {revision.quote ? (
                <Text textRole="footnote" className="text-foreground-muted" numberOfLines={2}>
                  “{revision.quote}”
                </Text>
              ) : null}
              <Text textRole="footnote" className="text-foreground-secondary" selectable>
                {revision.feedback}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
      {props.canSendFeedback ? (
        <View className="flex-row">
          <Button
            label={gt("Send feedback")}
            tone="secondary"
            icon="text.bubble"
            accessibilityHint={gt("Later steps redo their work after {name}", { name })}
            onPress={props.onSendFeedback}
          />
        </View>
      ) : null}
      {props.pauseBeforeEditable || step.pauseBefore ? (
        <View className="flex-row items-center justify-between gap-3">
          <Text textRole="footnote" className="text-foreground-secondary">
            <T>Pause before this step</T>
          </Text>
          <ThemedSwitch
            accessibilityLabel={gt("Pause before {name}", { name })}
            value={step.pauseBefore}
            disabled={!props.pauseBeforeEditable}
            onValueChange={props.onTogglePauseBefore}
          />
        </View>
      ) : null}
    </View>
  );
}

/**
 * Opens the coordinator over a step thread when the step's agent hands the user's request to it.
 * Renders nothing; only a call seen in flight while this thread is on screen counts.
 */
export function PipelineEscalationWatcher(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly runId: PipelineRunId;
}) {
  const runQuery = useEnvironmentQuery(
    serverEnvironment.pipelineRunLive({
      environmentId: props.environmentId,
      input: { runId: props.runId },
    }),
  );
  const navigation = useNavigation();
  // Covered stack screens stay mounted; only the screen in front may open the sheet.
  const focused = useIsFocused();
  const turnItems = useQuietThreadVisibleTurnItems({
    environmentId: props.environmentId,
    threadId: props.threadId,
  });
  const [watchEscalation] = useState(createPipelineEscalationWatcher);
  const parentThreadId = runQuery.data?.run.parentThreadId ?? null;
  const threadKey = focused ? `${props.environmentId}:${props.threadId}` : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the coordinator sheet when the step's agent hands the user's request to it, a live event from the thread's stream
  useEffect(() => {
    if (watchEscalation(threadKey, turnItems) && parentThreadId !== null) {
      navigation.navigate("PipelineCoordinator", {
        environmentId: String(props.environmentId),
        threadId: String(parentThreadId),
      });
    }
  }, [watchEscalation, threadKey, turnItems, parentThreadId, props.environmentId, navigation]);
  return null;
}

/** Shown above a step thread's composer: names its place in the run and links to the parent. */
export function PipelineStepParentBar(props: {
  readonly environmentId: EnvironmentId;
  readonly runId: PipelineRunId;
  readonly stepId: string;
}) {
  const runQuery = useEnvironmentQuery(
    serverEnvironment.pipelineRunLive({
      environmentId: props.environmentId,
      input: { runId: props.runId },
    }),
  );
  const gt = useGT();
  const resolve = useMessages();
  const openThread = useOpenLinkedThread();
  const navigation = useNavigation();
  const run = runQuery.data?.run ?? null;
  const parentShell = useQuietThreadShell(
    run === null ? null : { environmentId: props.environmentId, threadId: run.parentThreadId },
  );
  const coordinatorUnread = parentShell !== null && threadHasUnseenCompletion(parentShell);
  const position = run === null ? null : pipelineStepPosition(run, props.stepId, resolve);
  const label =
    position === null
      ? gt("Pipeline")
      : gt("Pipeline · step {number}/{total}", {
          number: position.number,
          total: position.total,
        });

  return (
    <View className="flex-row items-center gap-2 rounded-[20px] border border-border-subtle bg-card-alt py-2 pe-2 ps-4">
      <View accessible accessibilityLabel={label} className="min-w-0 flex-1 gap-0.5">
        <Text numberOfLines={1} className="font-t3-bold text-sm text-foreground">
          {label}
        </Text>
        {position === null ? null : (
          <Text numberOfLines={1} className="font-sans text-xs text-foreground-secondary">
            {position.name}
          </Text>
        )}
      </View>
      {run === null ? null : (
        <>
          <View>
            <Button
              label={gt("Coordinator", { $context: "pipeline coordinator agent" })}
              tone="secondary"
              accessibilityHint={
                coordinatorUnread
                  ? gt("The coordinator replied")
                  : gt("Chat with the pipeline coordinator")
              }
              onPress={() =>
                navigation.navigate("PipelineCoordinator", {
                  environmentId: String(props.environmentId),
                  threadId: String(run.parentThreadId),
                })
              }
            />
            {coordinatorUnread ? (
              <View
                pointerEvents="none"
                accessibilityElementsHidden
                className="absolute right-0 top-0 size-2.5 rounded-full bg-update"
              />
            ) : null}
          </View>
          <Button
            label={gt("Open", { $context: "verb, opens a pipeline" })}
            tone="text"
            accessibilityLabel={gt("Open pipeline")}
            onPress={() =>
              openThread({
                environmentId: String(props.environmentId),
                threadId: String(run.parentThreadId),
              })
            }
          />
        </>
      )}
    </View>
  );
}
