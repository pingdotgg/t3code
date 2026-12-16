import { useAtomValue } from "@effect/atom-react";
import {
  availablePipelineActions,
  pipelineRevisionAuthorLabel,
  pipelineRunNeedsYou,
  pipelineRunStateLabel,
  pipelineStepAwaitsHandoff,
  pipelineStepStatusLabel,
  pipelineStepWaitLabel,
  stepName,
} from "@t3tools/client-runtime/pipeline-run-presentation";
import {
  pipelineRunStepShells,
  type PipelineStepWait,
} from "@t3tools/client-runtime/state/pipeline-nesting";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { resolveThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import { type EnvironmentId, type PipelineRun, PipelineRunId, ThreadId } from "@t3tools/contracts";
import { composerContextProse } from "@t3tools/shared/composerContextReferences";
import { themeColorWithAlpha } from "@t3tools/shared/mobileTheme";
import { formatModelSlugName } from "@t3tools/shared/model";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { type ReactNode, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { JiraAgentThreadBar } from "../jiraAgent/JiraAgentIndicator.tsx";
import { LinearAgentThreadBar } from "../linearAgent/LinearAgentIndicator.tsx";
import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import {
  usePipelineRun,
  usePipelineRunCommands,
  usePipelineStepWait,
} from "../../state/pipelineRuns.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { confirm, showAlert } from "../../ui/uikit.ts";
import { Switch } from "../settings/controls.tsx";
import {
  pipelineRunProgressLabel,
  pipelineRunTone,
  pipelineStepTone,
  type PipelineStepTone,
  stepRevisions,
} from "./pipelineRunView.ts";
import { formatMessageTime } from "./Timeline.tsx";

const NO_SHELL_ATOM = Atom.make(null);

function toneColors(theme: Theme, tone: PipelineStepTone) {
  switch (tone) {
    case "active":
      return { text: theme.primary, background: themeColorWithAlpha(theme.primary, 0.14) };
    case "success":
      return { text: theme.online, background: themeColorWithAlpha(theme.online, 0.14) };
    case "danger":
      return { text: theme.danger, background: themeColorWithAlpha(theme.dangerBackground, 0.15) };
    case "attention":
      return { text: theme.warningForeground, background: theme.warningBackground };
    default:
      return { text: theme.secondary, background: theme.subtle };
  }
}

/** apps/mobile's compact StatusPill, in a pipeline tone. */
export function PipelineStatusPill(props: {
  readonly label: string;
  readonly tone: PipelineStepTone;
}) {
  const theme = useTheme();
  const colors = toneColors(theme, props.tone);
  return (
    <View
      layout={{ paddingLeft: 8, paddingRight: 8, paddingTop: 2, paddingBottom: 2 }}
      style={{ background: colors.background, cornerRadius: 10 }}
    >
      <Text
        fontSize={11}
        fontWeight="medium"
        color={colors.text}
        numberOfLines={1}
        iosRenderer="core-text"
      >
        {props.label}
      </Text>
    </View>
  );
}

/** Text set off by a rule on its leading edge, like a blockquote. */
export function QuoteBlock(props: { readonly children: ReactNode }) {
  const theme = useTheme();
  return (
    <View layout={{ flexDirection: "row", gap: 12 }}>
      <View layout={{ width: 2, alignSelf: "stretch" }} style={{ background: theme.border }} />
      <View layout={{ flex: 1, minWidth: 0, gap: 4 }}>{props.children}</View>
    </View>
  );
}

/** Opens a thread of the run in place of the sheet, so back navigation still works. */
function useReplaceWithThread() {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  return (environmentId: EnvironmentId, threadId: ThreadId) =>
    navigation.replace("Thread", { environmentId, threadId, title: "", subtitle: "" });
}

/**
 * apps/mobile's PipelineRunSheet with its run panel's controls: the run's status and actions,
 * its steps, then its starting prompt.
 */
export function PipelineRunSheet() {
  const theme = useTheme();
  const m = useMessages();
  const params = useRoute().params as DetailRoutes["PipelineRun"];
  const environmentId = params.environmentId;
  const { run, error } = usePipelineRun(environmentId, PipelineRunId.make(params.runId));
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.sheet }}>
      <NavigationBar
        title={{
          text: run?.definition.name ?? m(msg("Pipeline")),
          ...(run === null ? {} : { subtitle: pipelineRunProgressLabel(run, m) }),
        }}
      />
      <LinearAgentThreadBar
        environmentId={environmentId}
        threadId={null}
        runId={PipelineRunId.make(params.runId)}
      />
      <JiraAgentThreadBar
        environmentId={environmentId}
        threadId={null}
        runId={PipelineRunId.make(params.runId)}
      />
      {run === null ? (
        <ScrollPage paddingTop={16} paddingHorizontal={20} background={theme.sheet}>
          <Text key="loading" fontSize={14} color={theme.muted}>
            {error ?? m(msg("Loading pipeline…"))}
          </Text>
        </ScrollPage>
      ) : (
        <PipelineRunDetails environmentId={environmentId} run={run} />
      )}
    </View>
  );
}

function PipelineRunDetails(props: {
  readonly environmentId: EnvironmentId;
  readonly run: PipelineRun;
}) {
  const { environmentId, run } = props;
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const openThread = useReplaceWithThread();
  const { wait, waitOf, afterHours } = usePipelineStepWait(environmentId, run);
  const shells = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const { busy, perform } = usePipelineRunCommands(run);
  const [promptExpanded, setPromptExpanded] = useState(false);
  const canContinue = useAtomValue(
    serverEnvironment.continuePipelineRun.permissionAtom(environmentId),
  );
  const canRetry = useAtomValue(serverEnvironment.retryPipelineStep.permissionAtom(environmentId));
  const canSkip = useAtomValue(serverEnvironment.skipPipelineStep.permissionAtom(environmentId));
  const canCancel = useAtomValue(serverEnvironment.cancelPipelineRun.permissionAtom(environmentId));
  const canRerun = useAtomValue(
    serverEnvironment.rerunPipelineFromStep.permissionAtom(environmentId),
  );
  const canRevise = useAtomValue(
    serverEnvironment.revisePipelineStep.permissionAtom(environmentId),
  );
  const canSetPause = useAtomValue(
    serverEnvironment.setPipelineStepPauseBefore.permissionAtom(environmentId),
  );

  const actions = availablePipelineActions(run);
  const stepIndex = run.currentStepIndex;
  const stepInput = { environmentId, input: { runId: run.id, stepIndex } };
  const currentStepName = stepName(run, Math.min(stepIndex, run.steps.length - 1), m);
  const tone = pipelineRunTone(run, wait, m);
  const needsYou = pipelineRunNeedsYou(
    run,
    pipelineRunStepShells(shells, environmentId, run.id),
    resolveThreadListStatus,
    waitOf,
    afterHours,
    m,
  );
  const needsYouThreadId = needsYou?.threadId ?? null;
  const startingText = composerContextProse(run.input);
  // Attachments are named here; the run's own thread shows them in full.
  const chips = [
    ...run.attachments.map((attachment) => ({ key: attachment.id, label: attachment.name })),
    ...run.contextChips
      .filter((chip) => chip.kind !== "image" && chip.kind !== "file")
      .map((chip) => ({ key: chip.contextId, label: chip.label })),
  ];

  const retry = async () => {
    const send = (restoreWorkspace: boolean) =>
      void perform("retry", mNow(msg("Could not retry the step")), () =>
        runAtomCommand(
          appAtomRegistry,
          serverEnvironment.retryPipelineStep,
          restoreWorkspace
            ? { ...stepInput, input: { ...stepInput.input, restoreWorkspace } }
            : stepInput,
          { reportFailure: false },
        ),
      );
    if (run.steps[stepIndex]?.canRestoreWorkspace !== true) {
      send(false);
      return;
    }
    const choice = await showAlert(
      mNow(msg`Retry ${{ name: currentStepName }}`),
      mNow(
        msg(
          "Retry from step start undoes this step's file changes, then runs it again. Commits stay on the branch.",
        ),
      ),
      [
        { title: mNow(msg("Retry from step start")) },
        { title: mNow(msg("Retry with current files")) },
        { title: mNow(msg({ context: "dismiss a dialog" })`Cancel`), style: "cancel" },
      ],
    );
    if (choice === 0) send(true);
    else if (choice === 1) send(false);
  };

  const cancelRun = async () => {
    // Not `confirm`: its native "Cancel" would sit beside "Cancel run".
    const choice = await showAlert(
      mNow(msg("Cancel this pipeline?")),
      mNow(
        msg(
          "The current step is stopped and the remaining steps will not run. Finished steps keep their threads.",
        ),
      ),
      [
        { title: mNow(msg("Keep running")), style: "cancel" },
        { title: mNow(msg("Cancel run")), style: "destructive" },
      ],
    );
    if (choice !== 1) return;
    void perform("cancel", mNow(msg("Could not cancel the pipeline")), () =>
      runAtomCommand(
        appAtomRegistry,
        serverEnvironment.cancelPipelineRun,
        { environmentId, input: { runId: run.id } },
        { reportFailure: false },
      ),
    );
  };

  const rerunFrom = async (index: number) => {
    const confirmed = await confirm({
      title: mNow(msg`Rerun from "${{ name: stepName(run, index, mNow) }}"?`),
      message: mNow(
        msg("This step and every step after it run again. Earlier steps keep their results."),
      ),
      confirmText: mNow(msg("Rerun from here")),
    });
    if (!confirmed) return;
    void perform(`rerun:${index}`, mNow(msg("Could not rerun step")), () =>
      runAtomCommand(
        appAtomRegistry,
        serverEnvironment.rerunPipelineFromStep,
        { environmentId, input: { runId: run.id, stepIndex: index } },
        { reportFailure: false },
      ),
    );
  };

  return (
    <ScrollPage
      gap={12}
      paddingTop={12}
      paddingBottom={24}
      paddingHorizontal={16}
      background={theme.sheet}
    >
      <View key="summary" layout={{ gap: 8, paddingLeft: 4, paddingRight: 4 }}>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text
            fontSize={14}
            color={theme.secondary}
            numberOfLines={1}
            iosRenderer="label"
            layout={{ flex: 1, minWidth: 0 }}
          >
            {`${currentStepName} · ${pipelineRunStateLabel(run, wait, m)}`}
          </Text>
          <PipelineStatusPill label={tone.label} tone={tone.tone} />
        </View>
        {needsYou === null ? null : (
          <View layout={{ gap: 8, alignItems: "flex-start" }}>
            <Text fontSize={14} fontWeight="medium" color={theme.foreground} numberOfLines={0}>
              {needsYou.text}
            </Text>
            {needsYouThreadId === null ? null : (
              <Button
                compact
                tone="secondary"
                label={m(msg`Open ${{ name: needsYou.stepName }}`)}
                onPress={() => openThread(environmentId, needsYouThreadId)}
              />
            )}
          </View>
        )}
        {run.error ? (
          <Text fontSize={13} color={theme.danger} numberOfLines={0}>
            {run.error}
          </Text>
        ) : null}
        {actions.continue || actions.retry || actions.skip || actions.cancel ? (
          <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8, paddingTop: 4 }}>
            {actions.continue ? (
              <Button
                compact
                tone="primary"
                label={m(msg({ context: "verb, resumes a paused pipeline" })`Continue`)}
                disabled={!canContinue || busy !== null}
                onPress={() =>
                  void perform("continue", mNow(msg("Could not continue the pipeline")), () =>
                    runAtomCommand(
                      appAtomRegistry,
                      serverEnvironment.continuePipelineRun,
                      stepInput,
                      { reportFailure: false },
                    ),
                  )
                }
              />
            ) : null}
            {actions.retry ? (
              <Button
                compact
                tone="secondary"
                label={m(msg("Retry step"))}
                disabled={!canRetry || busy !== null}
                onPress={() => void retry()}
              />
            ) : null}
            {actions.skip ? (
              <Button
                compact
                tone="secondary"
                label={m(msg("Skip step"))}
                disabled={!canSkip || busy !== null}
                onPress={() =>
                  void perform("skip", mNow(msg("Could not skip the step")), () =>
                    runAtomCommand(appAtomRegistry, serverEnvironment.skipPipelineStep, stepInput, {
                      reportFailure: false,
                    }),
                  )
                }
              />
            ) : null}
            {actions.cancel ? (
              <Button
                compact
                tone="text"
                label={m(msg("Cancel run"))}
                disabled={!canCancel || busy !== null}
                onPress={() => void cancelRun()}
              />
            ) : null}
          </View>
        ) : null}
      </View>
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
          canRerun={canRerun && busy === null && actions.rerunFrom(step.index)}
          onOpenThread={(threadId) => openThread(environmentId, threadId)}
          onSendFeedback={() =>
            navigation.push("PipelineFeedback", {
              environmentId,
              runId: run.id,
              stepIndex: step.index,
            })
          }
          onRerun={() => void rerunFrom(step.index)}
          onTogglePauseBefore={(pauseBefore) =>
            void perform(`pause:${step.stepId}`, mNow(msg("Could not update the pipeline")), () =>
              runAtomCommand(
                appAtomRegistry,
                serverEnvironment.setPipelineStepPauseBefore,
                { environmentId, input: { runId: run.id, stepId: step.stepId, pauseBefore } },
                { reportFailure: false },
              ),
            )
          }
        />
      ))}
      <View key="prompt" layout={{ gap: 6, paddingLeft: 4, paddingRight: 4, paddingTop: 8 }}>
        <Text fontSize={13} fontWeight="medium" color={theme.muted}>
          {m(msg("Starting prompt"))}
        </Text>
        {startingText.length > 0 ? (
          <Pressable onPress={() => setPromptExpanded((value) => !value)}>
            <Text fontSize={15} color={theme.foreground} numberOfLines={promptExpanded ? 0 : 6}>
              {startingText}
            </Text>
          </Pressable>
        ) : null}
        {chips.length === 0 ? null : (
          <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {chips.map((chip) => (
              <View
                key={chip.key}
                layout={{ paddingLeft: 10, paddingRight: 10, paddingTop: 4, paddingBottom: 4 }}
                style={{ background: theme.subtle, cornerRadius: 12 }}
              >
                <Text fontSize={12} color={theme.muted} numberOfLines={1} iosRenderer="core-text">
                  {chip.label}
                </Text>
              </View>
            ))}
          </View>
        )}
      </View>
    </ScrollPage>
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
  readonly canRerun: boolean;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly onSendFeedback: () => void;
  readonly onRerun: () => void;
  readonly onTogglePauseBefore: (pauseBefore: boolean) => void;
}) {
  const { run, step } = props;
  const theme = useTheme();
  const m = useMessages();
  const [outputExpanded, setOutputExpanded] = useState(false);
  const definition = run.definition.steps[step.index];
  const name = stepName(run, step.index, m);
  const childThreadId = step.childThreadId;
  const childShell = useAtomValue(
    childThreadId === null
      ? NO_SHELL_ATOM
      : environmentThreadShells.threadShellAtom({
          environmentId: props.environmentId,
          threadId: childThreadId,
        }),
  );
  // A wake turn runs the step again, so it reads as running whatever work is still pending.
  const awaitsHandoff =
    step.status === "running" &&
    pipelineStepAwaitsHandoff(run, step.index) &&
    childShell?.runtime?.activeRunId == null;
  const tone: PipelineStepTone = props.needsYou
    ? "attention"
    : awaitsHandoff && props.wait !== null
      ? "muted"
      : pipelineStepTone(step.status);
  const statusLabel =
    awaitsHandoff && props.wait !== null
      ? pipelineStepWaitLabel(props.wait, m)
      : props.needsYou && awaitsHandoff
        ? m(msg({ context: "pipeline step status" })`No handoff`)
        : pipelineStepStatusLabel(step, m);
  const revisions = stepRevisions(run, step.index);
  const needsInput = childShell?.runtime?.status === "waiting";
  const details = [
    definition ? formatModelSlugName(definition.modelSelection.model) : null,
    step.attempt > 1 ? m(msg`Attempt ${{ attempt: step.attempt }}`) : null,
  ].filter((detail): detail is string => detail !== null);

  const header = (
    <View layout={{ gap: 4, flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <Text
          fontSize={15}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={2}
          layout={{ flex: 1, minWidth: 0 }}
        >
          {`${step.index + 1}. ${name}`}
        </Text>
        <PipelineStatusPill label={statusLabel} tone={tone} />
      </View>
      {details.length > 0 ? (
        <Text fontSize={13} color={theme.muted} numberOfLines={1} iosRenderer="core-text">
          {details.join(" · ")}
        </Text>
      ) : null}
      {needsInput ? (
        <Text fontSize={13} color={theme.warningForeground}>
          {m(msg("Waiting for your input in this step"))}
        </Text>
      ) : null}
    </View>
  );

  return (
    <View
      key={step.stepId}
      layout={{ gap: 12, padding: 16, borderWidth: 1 }}
      style={{
        background: theme.cardAlt,
        borderColor: props.current ? theme.border : theme.borderSubtle,
        cornerRadius: 20,
      }}
    >
      {childThreadId === null ? (
        header
      ) : (
        <Pressable
          onPress={() => props.onOpenThread(childThreadId)}
          layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}
        >
          {header}
          <Icon name="chevron.right" size={14} color={theme.chevron} />
        </Pressable>
      )}
      {step.error ? (
        <Text fontSize={13} color={theme.danger} numberOfLines={0}>
          {step.error}
        </Text>
      ) : null}
      {step.outputPreview ? (
        <Pressable onPress={() => setOutputExpanded((expanded) => !expanded)} layout={{ gap: 4 }}>
          <Text fontSize={13} fontWeight="medium" color={theme.muted}>
            {outputExpanded ? m(msg("Output")) : m(msg("Output preview"))}
          </Text>
          <Text fontSize={13} color={theme.secondary} numberOfLines={outputExpanded ? 0 : 4}>
            {step.outputPreview}
          </Text>
        </Pressable>
      ) : null}
      {revisions.length > 0 ? (
        <View layout={{ gap: 8 }}>
          <Text fontSize={13} fontWeight="medium" color={theme.muted}>
            {m(msg({ context: "heading, feedback sent to a pipeline step" })`Feedback`)}
          </Text>
          {revisions.map((revision) => (
            <QuoteBlock key={`${revision.createdAt}:${revision.author}`}>
              <Text fontSize={13} fontWeight="medium" color={theme.secondary}>
                {`${pipelineRevisionAuthorLabel(revision.author, m)} · ${formatMessageTime(revision.createdAt)}`}
              </Text>
              {revision.quote ? (
                <Text fontSize={13} color={theme.muted} numberOfLines={2}>
                  {`“${revision.quote}”`}
                </Text>
              ) : null}
              <Text fontSize={13} color={theme.secondary} numberOfLines={0}>
                {revision.feedback}
              </Text>
            </QuoteBlock>
          ))}
        </View>
      ) : null}
      {props.canSendFeedback || props.canRerun ? (
        <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {props.canSendFeedback ? (
            <Button
              compact
              tone="secondary"
              icon="text.bubble"
              label={m(msg("Send feedback"))}
              onPress={props.onSendFeedback}
            />
          ) : null}
          {props.canRerun ? (
            <Button
              compact
              tone="text"
              icon="arrow.clockwise"
              label={m(msg("Rerun from here"))}
              onPress={props.onRerun}
            />
          ) : null}
        </View>
      ) : null}
      {props.pauseBeforeEditable || step.pauseBefore ? (
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
          <Text fontSize={13} color={theme.secondary} layout={{ flex: 1 }}>
            {m(msg("Pause before this step"))}
          </Text>
          <Switch
            value={step.pauseBefore}
            disabled={!props.pauseBeforeEditable}
            onChange={props.onTogglePauseBefore}
          />
        </View>
      ) : null}
    </View>
  );
}
