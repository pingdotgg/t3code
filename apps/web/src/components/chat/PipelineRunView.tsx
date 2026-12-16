import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { composerContextProse } from "@t3tools/shared/composerContextReferences";
import {
  availablePipelineActions,
  pipelineFeedingStep,
  pipelineAwaitingHandoffThreadId,
  pipelineRevisionAuthorLabel,
  pipelineRunNeedsYou,
  pipelineRunStatusLabel,
  pipelineStepAwaitsHandoff,
  stepName,
} from "@t3tools/client-runtime/pipeline-run-presentation";
import { pipelineRunStepShells } from "@t3tools/client-runtime/state/pipeline-nesting";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type PipelineRun,
  type PipelineRunResult,
  type PipelineRunStep,
  type PipelineRunStepStatus,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import {
  BanIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  CircleDashedIcon,
  ChevronRightIcon,
  CircleDotIcon,
  ExternalLinkIcon,
  ListIcon,
  MessageSquareIcon,
  PauseIcon,
  RotateCcwIcon,
  SkipForwardIcon,
  SquareIcon,
  XCircleIcon,
  type LucideIcon,
} from "lucide-react";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { useRightPanelStore } from "../../rightPanelStore";
import { useClientSettings } from "../../hooks/useSettings";
import { useStepWait } from "../../hooks/useStepWait";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { useEnvironmentQuery } from "../../state/query";
import { useQuietThreadShell, useQuietThreadShells } from "../../state/entities";
import { resolveThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { cn } from "../../lib/utils";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import ChatMarkdown from "../ChatMarkdown";
import { PipelineStartAttachments } from "./PipelineStartAttachments";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";
import type { ChatFileAttachment } from "../../types";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuTrigger } from "../ui/menu";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { JiraAgentRunIndicator } from "../jiraAgent/JiraAgentIndicator";
import { LinearAgentRunIndicator } from "../linearAgent/LinearAgentIndicator";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Switch } from "../ui/switch";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { AgentElapsed } from "./AgentElapsed";
import { PipelineFeedbackDialog } from "./PipelineFeedbackDialog";
import {
  newerPipelineRun,
  pipelineChildLiveState,
  pipelineStepModelLabel,
  pipelineStepStatusDisplay,
} from "./PipelineRunView.logic";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";

const STEP_STATUS_ICON: Record<PipelineRunStepStatus, { Icon: LucideIcon; className: string }> = {
  pending: { Icon: CircleDashedIcon, className: "text-muted-foreground/60" },
  // A static glyph on purpose: a spinning icon would repaint continuously.
  running: { Icon: CircleDotIcon, className: "text-info" },
  completed: { Icon: CheckCircle2Icon, className: "text-success" },
  failed: { Icon: XCircleIcon, className: "text-destructive" },
  stopped: { Icon: SquareIcon, className: "text-warning" },
  skipped: { Icon: SkipForwardIcon, className: "text-muted-foreground" },
  cancelled: { Icon: BanIcon, className: "text-muted-foreground" },
};

function reportFailure(title: string, error: unknown) {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description: error instanceof Error ? error.message : String(error),
    }),
  );
}

function useOpenThread(environmentId: EnvironmentId) {
  const navigate = useNavigate();
  return (threadId: ThreadId) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
    });
  };
}

/** Each view keeps the freshest run and runs one command at a time: the run changes shape under every action. */
function usePipelineRunCommands(liveRun: PipelineRun) {
  // The command's own result is the freshest run until the subscription catches up, so the
  // buttons never render from the pre-command state once the lock releases.
  const [commandRun, setCommandRun] = useState<PipelineRun | null>(null);
  const [inFlight, setInFlight] = useState<string | null>(null);
  const perform = async (
    key: string,
    failureTitle: string,
    execute: () => Promise<AtomCommandResult<PipelineRunResult, unknown>>,
  ) => {
    if (inFlight !== null) return;
    setInFlight(key);
    const result = await execute();
    setInFlight(null);
    if (result._tag === "Success") {
      setCommandRun(result.value.run);
    } else if (!isAtomCommandInterrupted(result)) {
      reportFailure(failureTitle, squashAtomCommandFailure(result));
    }
  };
  return {
    run: newerPipelineRun(liveRun, commandRun),
    busy: inFlight !== null,
    perform,
    setCommandRun,
  };
}

/**
 * The run's status and next actions, one line above the coordinator chat on the parent thread.
 * Its prompt and steps live in the right panel's Run tab.
 */
export function PipelineRunView(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly runId: PipelineRun["id"];
}) {
  const query = useEnvironmentQuery(
    serverEnvironment.pipelineRunLive({
      environmentId: props.environmentId,
      input: { runId: props.runId },
    }),
  );
  const run = query.data?.run ?? null;
  const gt = useGT();
  return (
    <div
      className="shrink-0 border-b border-border/60 px-3 sm:px-4"
      data-testid="pipeline-run-view"
    >
      {run === null ? (
        <p className="chat-content-lane py-2 text-sm text-muted-foreground">
          {query.error ?? gt`Loading pipeline run...`}
        </p>
      ) : (
        <PipelineRunStatusBar
          environmentId={props.environmentId}
          threadRef={props.threadRef}
          liveRun={run}
        />
      )}
    </div>
  );
}

function PipelineRunStatusBar(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly liveRun: PipelineRun;
}) {
  const { environmentId } = props;
  const gt = useGT();
  const m = useMessages();
  const openThread = useOpenThread(environmentId);
  const { run, busy, perform } = usePipelineRunCommands(props.liveRun);
  const statusLabel = useRunStatusLabel(environmentId, run);
  const actions = availablePipelineActions(run);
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

  const stepAction = { runId: run.id, stepIndex: run.currentStepIndex };
  const currentName = stepName(run, run.currentStepIndex, m);
  const canRestoreFiles = run.steps[run.currentStepIndex]?.canRestoreWorkspace === true;
  const retryCurrent = (restoreWorkspace: boolean) =>
    void perform("retry", gt`Could not retry step`, () =>
      retryStep({
        environmentId,
        input: restoreWorkspace ? { ...stepAction, restoreWorkspace } : stepAction,
      }),
    );

  const confirmCancel = async () => {
    if (busy) return;
    const message = gt`Cancel "${{ name: run.definition.name }}"?\nThe running step is stopped. You can retry or skip it afterwards.`;
    const confirmed =
      (await requestConfirmDialog(message, { variant: "destructive" })) ?? window.confirm(message);
    if (!confirmed) return;
    await perform("cancel", gt`Could not cancel pipeline`, () =>
      cancelRun({ environmentId, input: { runId: run.id } }),
    );
  };

  const shells = useQuietThreadShells();
  const { waitOf, stuckAfterHours } = useStepWait(environmentId);
  const needsYou = pipelineRunNeedsYou(
    run,
    pipelineRunStepShells(shells, environmentId, run.id),
    resolveThreadListStatus,
    waitOf,
    stuckAfterHours,
    m,
  );
  const needsYouThreadId = needsYou?.threadId ?? null;
  return (
    <>
      <div className="chat-content-lane flex flex-wrap items-center gap-x-2 gap-y-1.5 py-1.5">
        <p className="m-0 flex min-w-0 grow items-baseline gap-1.5 text-sm">
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  className="flex shrink-0 cursor-pointer items-center gap-1.5 self-center font-medium text-foreground hover:text-foreground/80"
                  onClick={() =>
                    useRightPanelStore.getState().open(props.threadRef, "pipeline-run")
                  }
                />
              }
            >
              <ListIcon aria-hidden className="size-3.5 text-muted-foreground" />
              {run.definition.name}
            </TooltipTrigger>
            <TooltipPopup>
              <T>Show the run's steps and prompt</T>
            </TooltipPopup>
          </Tooltip>
          <span
            className={cn(
              "min-w-0 truncate",
              needsYou === null ? "text-muted-foreground" : "font-medium text-foreground",
            )}
            data-testid={needsYou === null ? undefined : "pipeline-needs-you"}
          >
            {needsYou?.text ?? statusLabel}
          </span>
        </p>
        <LinearAgentRunIndicator environmentId={environmentId} runId={run.id} />
        <JiraAgentRunIndicator environmentId={environmentId} runId={run.id} />
        {needsYouThreadId !== null && needsYou !== null ? (
          <Button size="xs" variant="outline" onClick={() => openThread(needsYouThreadId)}>
            <T>
              Open <Var>{needsYou.stepName}</Var>
            </T>
          </Button>
        ) : null}
        {actions.continue ? (
          <Button
            size="xs"
            disabled={busy || !canContinue}
            onClick={() =>
              void perform("continue", gt`Could not continue pipeline`, () =>
                continueRun({ environmentId, input: stepAction }),
              )
            }
          >
            {run.pauseReason === "awaiting_handoff"
              ? gt`Continue with last message`
              : gt({ context: "verb, resumes a paused pipeline" })`Continue`}
          </Button>
        ) : null}
        {actions.retry && canRestoreFiles ? (
          <Menu>
            <MenuTrigger
              render={<Button size="xs" variant="outline" disabled={busy || !canRetry} />}
            >
              <T>
                Retry <Var>{currentName}</Var>
              </T>
              <ChevronDownIcon className="size-3.5" />
            </MenuTrigger>
            <MenuPopup align="start" className="max-w-72">
              <MenuItem className="items-start" onClick={() => retryCurrent(true)}>
                <span className="flex min-w-0 flex-col gap-0.5">
                  <MenuItemLabel>
                    <T>Retry from step start</T>
                  </MenuItemLabel>
                  <span className="text-xs text-muted-foreground">
                    <T>
                      Undo this step's file changes, then run it again. Commits stay on the branch.
                    </T>
                  </span>
                </span>
              </MenuItem>
              <MenuItem onClick={() => retryCurrent(false)}>
                <MenuItemLabel>
                  <T>Retry with current files</T>
                </MenuItemLabel>
              </MenuItem>
            </MenuPopup>
          </Menu>
        ) : actions.retry ? (
          <Button
            size="xs"
            variant="outline"
            disabled={busy || !canRetry}
            onClick={() => retryCurrent(false)}
          >
            <T>
              Retry <Var>{currentName}</Var>
            </T>
          </Button>
        ) : null}
        {actions.skip ? (
          <Button
            size="xs"
            variant="outline"
            disabled={busy || !canSkip}
            onClick={() =>
              void perform("skip", gt`Could not skip step`, () =>
                skipStep({ environmentId, input: stepAction }),
              )
            }
          >
            <T>
              Skip <Var>{currentName}</Var>
            </T>
          </Button>
        ) : null}
        {actions.cancel ? (
          <Button
            size="xs"
            variant="destructive-outline"
            disabled={busy || !canCancel}
            onClick={() => void confirmCancel()}
          >
            <T>Cancel run</T>
          </Button>
        ) : null}
      </div>
      {run.error ? (
        <p className="chat-content-lane pb-2 text-sm text-destructive-foreground" role="alert">
          {run.error}
        </p>
      ) : null}
    </>
  );
}

/** The Run tab: the run's starting prompt and its steps, for any thread of the run. */
export function PipelineRunPanel(props: {
  readonly threadRef: ScopedThreadRef;
  readonly cwd: string | undefined;
  readonly onImageExpand: (preview: ExpandedImagePreview) => void;
  readonly onFileOpen: (attachment: ChatFileAttachment) => void;
}) {
  const { environmentId } = props.threadRef;
  const gt = useGT();
  const runId = useQuietThreadShell(props.threadRef)?.pipeline?.runId ?? null;
  const query = useEnvironmentQuery(
    runId === null ? null : serverEnvironment.pipelineRunLive({ environmentId, input: { runId } }),
  );
  const run = query.data?.run ?? null;
  if (run === null) {
    return (
      <p className="p-4 text-sm text-muted-foreground">
        {query.error ?? gt`Loading pipeline run...`}
      </p>
    );
  }
  return (
    <PipelineRunPanelBody
      environmentId={environmentId}
      liveRun={run}
      cwd={props.cwd}
      onImageExpand={props.onImageExpand}
      onFileOpen={props.onFileOpen}
    />
  );
}

function PipelineRunPanelBody(props: {
  readonly environmentId: EnvironmentId;
  readonly liveRun: PipelineRun;
  readonly cwd: string | undefined;
  readonly onImageExpand: (preview: ExpandedImagePreview) => void;
  readonly onFileOpen: (attachment: ChatFileAttachment) => void;
}) {
  const { environmentId } = props;
  const gt = useGT();
  const m = useMessages();
  const { run, busy, perform, setCommandRun } = usePipelineRunCommands(props.liveRun);
  const statusLabel = useRunStatusLabel(environmentId, run);
  const [promptOpen, setPromptOpen] = useState(true);
  // A step the user has not toggled is open only while it is the current one.
  const [openOverrides, setOpenOverrides] = useState<Readonly<Record<string, boolean>>>({});
  // The chips show apart from the text, so each inline marker reads as its label.
  const startingText = composerContextProse(run.input);
  const actions = availablePipelineActions(run);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const providerEntries = deriveProviderInstanceEntries(providers);
  const canRerun = useAtomValue(
    serverEnvironment.rerunPipelineFromStep.permissionAtom(environmentId),
  );
  const canSetPause = useAtomValue(
    serverEnvironment.setPipelineStepPauseBefore.permissionAtom(environmentId),
  );
  const canRevise = useAtomValue(
    serverEnvironment.revisePipelineStep.permissionAtom(environmentId),
  );
  const rerunFromStep = useAtomCommand(serverEnvironment.rerunPipelineFromStep, {
    label: "pipeline rerun from step",
    reportFailure: false,
  });
  const setPauseBefore = useAtomCommand(serverEnvironment.setPipelineStepPauseBefore, {
    label: "pipeline pause before",
    reportFailure: false,
  });
  const [feedbackStepIndex, setFeedbackStepIndex] = useState<number | null>(null);
  const { waitOf } = useStepWait(environmentId);

  const confirmRerun = async (stepIndex: number) => {
    if (busy) return;
    const message = gt`Rerun from "${{ name: stepName(run, stepIndex, m) }}"?\nThis step and every step after it run again. Earlier steps keep their results.`;
    const confirmed = (await requestConfirmDialog(message)) ?? window.confirm(message);
    if (!confirmed) return;
    await perform(`rerun:${stepIndex}`, gt`Could not rerun step`, () =>
      rerunFromStep({ environmentId, input: { runId: run.id, stepIndex } }),
    );
  };

  const finished = run.steps.filter((step) => step.status === "completed").length;
  return (
    <div className="min-h-0 flex-1 overflow-y-auto" data-testid="pipeline-run-panel">
      <div className="flex flex-col gap-3 p-3">
        <div className="flex min-w-0 flex-col px-2">
          <span className="truncate text-sm font-medium text-foreground">
            {run.definition.name}
          </span>
          <span className="truncate text-xs text-muted-foreground">{statusLabel}</span>
        </div>

        <section aria-label={gt`Pipeline steps`} className="flex flex-col gap-1">
          <div className="flex items-center gap-2 px-2 text-xs font-medium text-muted-foreground">
            <span className="flex-1">
              <T>Steps</T>
            </span>
            <span className="tabular-nums">
              {finished}/{run.steps.length}
            </span>
          </div>
          <ol className="m-0 flex list-none flex-col gap-0.5 p-0">
            {run.steps.map((step) => {
              const isCurrent = step.index === run.currentStepIndex && run.status !== "completed";
              const open = openOverrides[step.stepId] ?? isCurrent;
              return (
                <PipelineStepRow
                  key={step.index}
                  environmentId={environmentId}
                  run={run}
                  step={step}
                  isCurrent={isCurrent}
                  open={open}
                  onToggle={() =>
                    setOpenOverrides((current) => ({ ...current, [step.stepId]: !open }))
                  }
                  waitOf={waitOf}
                  providerEntries={providerEntries}
                  cwd={props.cwd}
                  canTogglePauseBefore={
                    canSetPause &&
                    !busy &&
                    step.status === "pending" &&
                    actions.canTogglePauseBefore(step.index)
                  }
                  canRerun={canRerun && !busy && actions.rerunFrom(step.index)}
                  onRerun={() => void confirmRerun(step.index)}
                  canSendFeedback={canRevise && !busy && actions.revise(step.index)}
                  onSendFeedback={() => setFeedbackStepIndex(step.index)}
                  onPauseBeforeChange={(pauseBefore) =>
                    void perform(`pause:${step.index}`, gt`Could not update pause`, () =>
                      setPauseBefore({
                        environmentId,
                        input: { runId: run.id, stepId: step.stepId, pauseBefore },
                      }),
                    )
                  }
                />
              );
            })}
          </ol>
        </section>

        <section aria-label={gt`Starting prompt`} className="flex flex-col gap-1.5">
          <CollapsibleSectionHeader
            expanded={promptOpen}
            onClick={() => setPromptOpen((open) => !open)}
          >
            <T>Starting prompt</T>
          </CollapsibleSectionHeader>
          {promptOpen ? (
            <div className="flex flex-col items-start gap-1.5 px-2">
              <PipelineStartAttachments
                environmentId={environmentId}
                attachments={run.attachments}
                contextChips={run.contextChips}
                onImageExpand={props.onImageExpand}
                onFileOpen={props.onFileOpen}
              />
              {startingText.length > 0 ? (
                <div className="w-full min-w-0 rounded-xl bg-message px-3 py-2 text-sm text-message-foreground">
                  <ChatMarkdown
                    text={startingText}
                    cwd={props.cwd}
                    environmentId={environmentId}
                    isStreaming={false}
                    headingLevelOffset={3}
                  />
                </div>
              ) : null}
            </div>
          ) : null}
        </section>
      </div>
      {feedbackStepIndex === null ? null : (
        <PipelineFeedbackDialog
          environmentId={environmentId}
          run={run}
          stepIndex={feedbackStepIndex}
          onClose={() => setFeedbackStepIndex(null)}
          onRevised={setCommandRun}
        />
      )}
    </div>
  );
}

/** Between steps the run reads `running` with the next step still `pending`. */
function useRunStatusLabel(environmentId: EnvironmentId, run: PipelineRun | null): string | null {
  const m = useMessages();
  const feeding = run === null ? null : pipelineFeedingStep(run, m);
  const shell = useQuietThreadShell(
    feeding === null ? null : scopeThreadRef(environmentId, feeding.childThreadId),
  );
  const awaitingChildId = pipelineAwaitingHandoffThreadId(run);
  const awaitingShell = useQuietThreadShell(
    awaitingChildId === null ? null : scopeThreadRef(environmentId, awaitingChildId),
  );
  const { waitOf, stuckAfterHours } = useStepWait(environmentId);
  if (run === null) return null;
  return pipelineRunStatusLabel(
    run,
    feeding !== null && pipelineChildLiveState(shell) === "working",
    waitOf(awaitingShell),
    stuckAfterHours,
    m,
  );
}

function PipelineStepRow(props: {
  readonly environmentId: EnvironmentId;
  readonly run: PipelineRun;
  readonly step: PipelineRunStep;
  readonly isCurrent: boolean;
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly waitOf: ReturnType<typeof useStepWait>["waitOf"];
  readonly providerEntries: ReturnType<typeof deriveProviderInstanceEntries>;
  readonly cwd: string | undefined;
  readonly canTogglePauseBefore: boolean;
  readonly onPauseBeforeChange: (pauseBefore: boolean) => void;
  readonly canRerun: boolean;
  readonly onRerun: () => void;
  readonly canSendFeedback: boolean;
  readonly onSendFeedback: () => void;
}) {
  const { environmentId, run, step, isCurrent, open } = props;
  const gt = useGT();
  const m = useMessages();
  const name = stepName(run, step.index, m);
  const openThread = useOpenThread(environmentId);
  const definitionStep = run.definition.steps[step.index];
  const shell = useQuietThreadShell(
    step.childThreadId === null ? null : scopeThreadRef(environmentId, step.childThreadId),
  );
  const liveState = pipelineChildLiveState(shell);
  const { Icon, className: iconClassName } = STEP_STATUS_ICON[step.status];
  const model =
    definitionStep === undefined
      ? null
      : pipelineStepModelLabel(definitionStep.modelSelection, props.providerEntries);
  const status = pipelineStepStatusDisplay(
    step,
    liveState,
    pipelineStepAwaitsHandoff(run, step.index),
    props.waitOf(shell),
    isCurrent && run.status === "paused",
    m,
  );
  const childThreadId = step.childThreadId;

  return (
    <li
      className={cn("flex flex-col rounded-lg", isCurrent && "bg-card")}
      aria-current={isCurrent ? "step" : undefined}
    >
      <button
        type="button"
        aria-expanded={open}
        className="flex min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-start hover:bg-accent"
        onClick={props.onToggle}
      >
        <Icon aria-hidden className={cn("size-4 shrink-0", iconClassName)} />
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{name}</span>
        {step.pauseBefore && step.status === "pending" ? (
          <PauseIcon aria-label={gt`Pauses before this step`} className="size-3 shrink-0" />
        ) : null}
        {step.attempt > 1 ? (
          <Badge variant="outline" size="sm">
            <T>
              Attempt <Var>{step.attempt}</Var>
            </T>
          </Badge>
        ) : null}
        <span
          className={cn(
            "shrink-0 text-xs text-muted-foreground",
            status.tone === "working" && "text-info-foreground",
            status.tone === "attention" && "text-warning-foreground",
          )}
        >
          {status.label}
        </span>
        {step.startedAt ? (
          <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
            <AgentElapsed
              agent={{
                status: step.status === "running" ? "running" : "completed",
                startedAt: step.startedAt,
                completedAt: step.completedAt,
              }}
            />
          </span>
        ) : null}
        <ChevronRightIcon
          aria-hidden
          className={cn("size-3.5 shrink-0 text-muted-foreground", open && "rotate-90")}
        />
      </button>

      {open ? (
        <div className="flex flex-col gap-2 ps-8 pe-2 pb-2">
          {model === null ? null : (
            <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
              {model.entry ? (
                <ProviderInstanceIcon
                  driverKind={model.entry.driverKind}
                  displayName={model.entry.displayName}
                  accentColor={model.entry.accentColor}
                  acpRegistryAgentId={model.entry.acpRegistryAgentId}
                  acpRegistryIconUrl={model.entry.acpRegistryIconUrl}
                  className="size-3.5 shrink-0"
                  iconClassName="size-3.5"
                />
              ) : null}
              <span className="min-w-0 truncate">{model.model}</span>
              {model.effort === null ? null : <span className="shrink-0">{model.effort}</span>}
            </div>
          )}

          {step.error ? (
            <p className="text-xs text-destructive-foreground" role="alert">
              {step.error}
            </p>
          ) : null}

          {step.outputPreview ? (
            <div className="rounded-md bg-muted px-2.5 py-2 text-sm">
              <ChatMarkdown
                text={step.outputPreview}
                cwd={props.cwd}
                environmentId={environmentId}
                isStreaming={false}
                headingLevelOffset={3}
              />
            </div>
          ) : null}

          <PipelineStepFeedback run={run} stepIndex={step.index} />

          {childThreadId !== null ||
          step.status === "pending" ||
          props.canRerun ||
          props.canSendFeedback ? (
            <div className="flex flex-wrap items-center gap-1">
              {childThreadId === null ? null : (
                <Button
                  size="xs"
                  variant="ghost-muted"
                  aria-label={gt`Open thread for ${{ name }}`}
                  onClick={() => openThread(childThreadId)}
                >
                  <ExternalLinkIcon className="size-3" />
                  <T>Open thread</T>
                </Button>
              )}
              {props.canSendFeedback ? (
                <Button
                  size="xs"
                  variant="ghost-muted"
                  aria-label={gt`Send feedback to ${{ name }}`}
                  onClick={props.onSendFeedback}
                >
                  <MessageSquareIcon className="size-3" />
                  <T>Send feedback…</T>
                </Button>
              ) : null}
              {props.canRerun ? (
                <Button
                  size="xs"
                  variant="ghost-muted"
                  aria-label={gt`Rerun from ${{ name }}`}
                  onClick={props.onRerun}
                >
                  <RotateCcwIcon className="size-3" />
                  <T>Rerun from here</T>
                </Button>
              ) : null}
              {step.status === "pending" ? (
                <label className="ms-auto flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                  <T>Pause before</T>
                  <Switch
                    size="sm"
                    checked={step.pauseBefore}
                    disabled={!props.canTogglePauseBefore}
                    onCheckedChange={(checked) => props.onPauseBeforeChange(checked)}
                    aria-label={gt`Pause before ${{ name }}`}
                  />
                </label>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

/** Why this step reran: the feedback sent to it, newest last. */
function PipelineStepFeedback(props: { readonly run: PipelineRun; readonly stepIndex: number }) {
  const [open, setOpen] = useState(false);
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const revisions = props.run.revisions.filter(
    (revision) => revision.stepIndex === props.stepIndex,
  );
  if (revisions.length === 0) return null;
  return (
    <div>
      <CollapsibleSectionHeader
        expanded={open}
        aria-label={
          open
            ? gt`Collapse feedback on ${{ name: stepName(props.run, props.stepIndex, m) }}`
            : gt`Expand feedback on ${{ name: stepName(props.run, props.stepIndex, m) }}`
        }
        onClick={() => setOpen((value) => !value)}
      >
        {gt`Feedback (${{ count: revisions.length }})`}
      </CollapsibleSectionHeader>
      {open ? (
        <ul className="m-0 flex list-none flex-col gap-2 px-2 pb-1 text-sm">
          {revisions.map((revision) => (
            <li key={revision.createdAt} className="flex flex-col gap-1">
              <span className="text-xs text-muted-foreground">
                {pipelineRevisionAuthorLabel(revision.author, m)} ·{" "}
                <time dateTime={revision.createdAt}>
                  {formatDayAwareTimestamp(revision.createdAt, timestampFormat)}
                </time>
              </span>
              {revision.quote ? (
                <blockquote className="m-0 border-s-2 border-border ps-2 text-xs text-muted-foreground">
                  {revision.quote}
                </blockquote>
              ) : null}
              <p className="m-0 whitespace-pre-wrap">{revision.feedback}</p>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
