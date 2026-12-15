import { useAtomValue } from "@effect/atom-react";
import {
  draftIssueOf,
  issueLaunchBranchName,
  issueLaunchSupport,
  issueLinkInput,
  pipelineInputSummary,
  pipelineInputText,
  pipelineRunIssue,
  pipelineWorkspaceStrategy,
  type IssueLaunchWorkspace,
} from "@t3tools/client-runtime/issue-launch";
import {
  resolvePipelineSelection,
  type PipelineRef,
} from "@t3tools/client-runtime/issue-launch/pipeline-machines";
import { nextPipelineStartAttempt } from "@t3tools/client-runtime/pipeline-start";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { VcsStatusResult } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { issues } from "../../state/forge.ts";
import { preferencesAtom, savePreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import { environmentProjects, threadEnvironment } from "../../state/threads.ts";
import { vcsEnvironment } from "../../state/vcs.ts";
import { waitForThreadShell } from "../../state/waitForThreadShell.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import { dismissKeyboard, showAlert } from "../../ui/uikit.ts";
import { ForgeMarkdown } from "../forge/ForgeMarkdown.tsx";
import { issueTarget } from "./issueAccess.ts";
import { useIssueAutoMachine, useIssuePipelineMachines } from "./useIssuePipelineMachines.ts";

type SheetParams = DetailRoutes["IssuePipeline"];

const NO_STATUS = Atom.make(AsyncResult.initial<VcsStatusResult | null>()).pipe(
  Atom.withLabel("nitro:issue-pipeline:no-vcs-status"),
);

function PickerRow(props: {
  readonly label: string;
  readonly value: string;
  readonly hint?: string;
  readonly menu?: React.ReactNode;
}) {
  const theme = useTheme();
  return (
    <View>
      <View layout={{ height: 1 }} style={{ background: theme.separator }} />
      <View
        layout={{
          minHeight: 48,
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          paddingTop: 8,
          paddingBottom: 8,
        }}
      >
        <Text fontSize={14} color={theme.secondary}>
          {props.label}
        </Text>
        <View layout={{ flex: 1, minWidth: 0, alignItems: "flex-end" }}>
          <Text fontSize={14} fontWeight="medium" color={theme.foreground} numberOfLines={1}>
            {props.value}
          </Text>
          {props.hint ? (
            <Text fontSize={12} color={theme.muted} numberOfLines={1}>
              {props.hint}
            </Text>
          ) : null}
        </View>
        {props.menu === undefined ? null : (
          <Icon name="chevron.down" size={12} color={theme.iconMuted} />
        )}
        {props.menu}
      </View>
    </View>
  );
}

/**
 * apps/mobile's IssuePipelineSheet: the issue as text input for a pipeline's first step. The run
 * starts in the issue's project, or its counterpart on the machine picked, and its parent thread
 * is linked to the issue there.
 */
export function IssuePipelineSheet() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as SheetParams;
  const target = issueTarget(params);
  const { environmentId } = target;
  const detail = AsyncResult.getOrElse(useAtomValue(issues.detail(target)), () => null);
  const allProjects = useAtomValue(environmentProjects.projectsAtom);
  const issueProject =
    allProjects.find(
      (candidate) =>
        candidate.environmentId === environmentId &&
        candidate.id === (params.launchProjectId ?? target.input.projectId),
    ) ?? null;
  const attemptRef = useRef<ReturnType<typeof nextPipelineStartAttempt> | null>(null);
  const inFlight = useRef(false);

  const lastUsed = useAtomValue(preferencesAtom, (p) => p.issueLastPipelineName);
  const [pipelineChoice, setPipelineChoice] = useState<PipelineRef | null>(null);
  const [tab, setTab] = useState<"preview" | "edit">("preview");
  const [edited, setEdited] = useState<string | null>(null);
  const [resets, setResets] = useState(0);
  // The text the edit started from, so the uncontrolled input keeps its key (and focus) once typed in.
  const [editSeed, setEditSeed] = useState("");
  const [workspace, setWorkspace] = useState<IssueLaunchWorkspace>("worktree");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const machineState = useIssuePipelineMachines(environmentId, issueProject);
  const { machines } = machineState;
  const primaryPipelines = AsyncResult.getOrElse(
    useAtomValue(serverEnvironment.pipelinesLive({ environmentId, input: {} })),
    () => null,
  );
  const pipelinesResult = useAtomValue(
    serverEnvironment.pipelinesLive({ environmentId: machineState.listEnvironmentId, input: {} }),
  );
  const pipelinesData = AsyncResult.getOrElse(pipelinesResult, () => null);
  const pipelines = pipelinesData?.pipelines ?? [];
  const pipelinesFailed = pipelinesResult._tag === "Failure";
  const pipelinesKnown = pipelinesData !== null || pipelinesFailed;
  const listMachineLabel =
    machines.find((candidate) => candidate.environmentId === machineState.listEnvironmentId)
      ?.label ?? null;
  const { pipeline, unmatchedName, lastUsedId } = resolvePipelineSelection({
    pipelines,
    primaryPipelines: primaryPipelines?.pipelines ?? [],
    chosen: pipelineChoice,
    requestedId: null,
    lastUsedName: lastUsed,
  });

  const auto = useIssueAutoMachine({
    machines,
    active: machineState.effective === "auto",
    live: machineState.live,
    pipelineKnown: pipelinesKnown,
    pipeline,
    latch: machineState.latch,
  });
  const targetEnvironmentId =
    machineState.effective === "auto"
      ? auto.state.kind === "picked"
        ? auto.state.environmentId
        : null
      : machineState.effective;
  const machine =
    machines.find((candidate) => candidate.environmentId === targetEnvironmentId) ?? null;
  const project =
    machine === null
      ? null
      : (allProjects.find(
          (candidate) =>
            candidate.environmentId === machine.environmentId && candidate.id === machine.projectId,
        ) ?? null);

  const projectStatus = AsyncResult.getOrElse(
    useAtomValue<AsyncResult.AsyncResult<VcsStatusResult | null, unknown>>(
      machine !== null && project !== null && workspace === "worktree"
        ? vcsEnvironment.status({
            environmentId: machine.environmentId,
            input: { cwd: project.workspaceRoot },
          })
        : NO_STATUS,
    ),
    () => null,
  );
  const baseRef = projectStatus?.refName ?? null;

  // The machine that runs it names the branch and decides who links the run to the issue.
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const support = issueLaunchSupport(serverConfigs.get(machine?.environmentId ?? environmentId));
  const branchName = detail ? issueLaunchBranchName(detail, support) : "";
  const text = detail ? pipelineInputText({ detail, edited, branchName }) : "";
  const summary = pipelineInputSummary(text, m);
  const canStart =
    !pending && pipeline !== null && machine !== null && project !== null && summary.startable;

  const start = async () => {
    if (
      !canStart ||
      inFlight.current ||
      !detail ||
      pipeline === null ||
      project === null ||
      machine === null
    ) {
      return;
    }
    inFlight.current = true;
    dismissKeyboard();
    setPending(true);
    setError(null);
    const workspaceStrategy = pipelineWorkspaceStrategy({ workspace, baseRef, branchName });
    const attempt = (attemptRef.current = nextPipelineStartAttempt(
      attemptRef.current,
      { pipelineId: pipeline.id, projectId: project.id, input: text, workspace: workspaceStrategy },
      randomUUID,
    ));
    const runIssue = pipelineRunIssue(detail, project.id, support);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.startPipelineRun,
      {
        environmentId: machine.environmentId,
        input: {
          commandId: attempt.commandId,
          pipelineId: pipeline.id,
          projectId: project.id,
          input: text,
          workspaceStrategy,
          creationSource: "mobile",
          ...(runIssue === null ? {} : { issue: runIssue }),
        },
      },
      { reportFailure: false },
    );
    if (result._tag === "Failure") {
      inFlight.current = false;
      setPending(false);
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setError(
          failure instanceof Error ? failure.message : m(msg("Failed to start the pipeline.")),
        );
      }
      return;
    }
    const run = result.value.run;
    attemptRef.current = null;
    void savePreferences({ issueLastPipelineName: pipeline.name });
    // A server with `issueLaunch` links the run itself. Here linking is best effort and never
    // delays or blocks the launch.
    if (runIssue === null) {
      void runAtomCommand(
        appAtomRegistry,
        threadEnvironment.linkIssue,
        {
          environmentId: machine.environmentId,
          input: issueLinkInput({
            issue: draftIssueOf(detail, branchName),
            threadId: run.parentThreadId,
            projectId: project.id,
          }),
        },
        { reportFailure: false },
      ).then((linked) => {
        if (linked._tag === "Failure") {
          const failure = squashAtomCommandFailure(linked);
          void showAlert(
            mNow(msg`Could not link ${{ issue: detail.displayKey }} to the run`),
            failure instanceof Error ? failure.message : mNow(msg("The server refused it.")),
          );
        }
      });
    }
    // The thread route treats a shell that has not arrived yet as an unavailable thread.
    const shell = await waitForThreadShell(
      { environmentId: machine.environmentId, threadId: run.parentThreadId },
      5_000,
    );
    inFlight.current = false;
    setPending(false);
    // The sheet may have been swiped away during the wait; never move whatever is on top now.
    if (shell !== null && navigation.isFocused()) {
      navigation.replace("Thread", {
        environmentId: machine.environmentId,
        threadId: run.parentThreadId,
        title: run.definition.name,
        subtitle: "",
      });
    } else {
      if (navigation.isFocused()) navigation.goBack();
      void showAlert(
        mNow(msg("Pipeline started")),
        mNow(msg("The run will appear in your thread list shortly.")),
      );
    }
  };

  const machineValue =
    machineState.effective !== "auto"
      ? (machine?.label ?? m(msg("Choose a machine")))
      : auto.state.kind === "checking"
        ? m(msg("Checking machines…"))
        : auto.state.kind === "unavailable"
          ? m(msg("Auto balance unavailable. Choose a machine"))
          : m(msg`Auto balance · ${{ machine: machine?.label ?? "" }}`);
  const workspaceHint = workspace === "worktree" && branchName ? branchName : undefined;

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.sheet }}>
      <NavigationBar
        title={{
          text: m(msg("Run pipeline from issue")),
          ...(detail ? { subtitle: `${detail.displayKey} ${detail.title}` } : {}),
        }}
      />
      <ScrollPage
        gap={20}
        paddingTop={16}
        paddingBottom={24}
        paddingHorizontal={20}
        background={theme.sheet}
      >
        {detail === null ? (
          <Text key="loading" fontSize={14} color={theme.muted}>
            {m(msg("Loading the issue…"))}
          </Text>
        ) : null}
        {detail !== null ? (
          <View key="pipelines" layout={{ gap: 4 }}>
            <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
              {m(msg("Pipeline"))}
            </Text>
            {pipelines.length > 0 ? null : !pipelinesKnown ? (
              <Text fontSize={14} color={theme.muted}>
                {m(msg("Loading pipelines…"))}
              </Text>
            ) : pipelinesFailed ? (
              <Text fontSize={14} color={theme.muted}>
                {m(msg("Couldn't load pipelines."))}
              </Text>
            ) : machineState.listEnvironmentId !== environmentId && listMachineLabel !== null ? (
              <Text fontSize={14} color={theme.muted} numberOfLines={0}>
                {m(msg`No pipelines on ${{ machine: listMachineLabel }}. Choose another machine.`)}
              </Text>
            ) : (
              <Text fontSize={14} color={theme.muted} numberOfLines={0}>
                {m(msg("No pipelines yet. Create one in T3 Code on your computer."))}
              </Text>
            )}
            {pipelines.map((candidate) => {
              const selected = candidate.id === pipeline?.id;
              return (
                <Pressable
                  key={candidate.id}
                  onPress={() => setPipelineChoice(candidate)}
                  layout={{
                    minHeight: 48,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 12,
                    paddingTop: 8,
                    paddingBottom: 8,
                  }}
                >
                  <View
                    layout={{
                      width: 20,
                      height: 20,
                      alignItems: "center",
                      justifyContent: "center",
                      borderWidth: selected ? 0 : 1,
                    }}
                    style={{
                      background: selected ? theme.primary : undefined,
                      borderColor: theme.inputBorder,
                      cornerRadius: 10,
                    }}
                  >
                    {selected ? (
                      <Icon name="checkmark" size={12} color={theme.primaryForeground} />
                    ) : null}
                  </View>
                  <View layout={{ flex: 1, minWidth: 0 }}>
                    <Text
                      fontSize={14}
                      fontWeight="medium"
                      color={theme.foreground}
                      numberOfLines={1}
                    >
                      {candidate.id === lastUsedId
                        ? m(msg`${{ name: candidate.name }}  ·  Last used`)
                        : candidate.name}
                    </Text>
                    <Text fontSize={12} color={theme.muted} numberOfLines={0}>
                      {candidate.steps.map((step) => step.name).join(" → ")}
                    </Text>
                  </View>
                </Pressable>
              );
            })}
            {unmatchedName !== null && pipeline !== null ? (
              <Text fontSize={12} color={theme.muted} numberOfLines={0}>
                {listMachineLabel !== null
                  ? m(
                      msg`"${{ unmatched: unmatchedName }}" isn't on ${{ machine: listMachineLabel }}, so ${{ pipeline: pipeline.name }} is selected.`,
                    )
                  : m(
                      msg`"${{ unmatched: unmatchedName }}" isn't on this machine, so ${{ pipeline: pipeline.name }} is selected.`,
                    )}
              </Text>
            ) : null}
          </View>
        ) : null}
        {detail !== null ? (
          <View key="input" layout={{ gap: 8 }}>
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Text fontSize={14} fontWeight="medium" color={theme.foreground} layout={{ flex: 1 }}>
                {m(msg({ context: "pipeline input text" })`Input`)}
              </Text>
              {edited !== null ? (
                <Pressable
                  onPress={() => {
                    setEdited(null);
                    setResets((count) => count + 1);
                  }}
                  layout={{ paddingTop: 12, paddingBottom: 12, paddingLeft: 8 }}
                >
                  <Text fontSize={14} color={theme.primaryText}>
                    {m(msg("Reset edits"))}
                  </Text>
                </Pressable>
              ) : null}
            </View>
            <SegmentedControl
              compact
              options={[
                { value: "preview", label: m(msg({ context: "tab, rendered view" })`Preview`) },
                { value: "edit", label: m(msg({ context: "tab, edit the text" })`Edit`) },
              ]}
              selected={tab}
              onSelect={setTab}
            />
            {tab === "preview" ? (
              <View
                layout={{ maxHeight: 256, padding: 12, overflow: "hidden" }}
                style={{ background: theme.subtle, cornerRadius: 12 }}
              >
                <ForgeMarkdown text={text} />
              </View>
            ) : (
              <View
                layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 8 }}
                style={{ background: theme.subtle, cornerRadius: 12 }}
              >
                <TextInput
                  key={`${resets}:${edited === null ? text : editSeed}`}
                  multiline
                  defaultValue={text}
                  onTextChanged={(change) => {
                    if (edited === null) setEditSeed(text);
                    setEdited(change.text);
                  }}
                  layout={{ minHeight: 128, maxHeight: 256 }}
                />
              </View>
            )}
            <Text
              fontSize={12}
              color={summary.overLimit ? theme.danger : theme.muted}
              numberOfLines={0}
            >
              {m(msg`${{ size: summary.sizeLabel }} · the first step receives this as text`)}
            </Text>
          </View>
        ) : null}
        {detail !== null ? (
          <View key="where">
            {machines.length >= 2 ? (
              <PickerRow
                label={m(msg("Machine"))}
                value={machineValue}
                menu={
                  <MenuOverlay
                    accessibilityTitle={m(msg("Machine"))}
                    items={[
                      {
                        id: "auto",
                        title: m(msg("Auto balance")),
                        group: "machine",
                        on: machineState.effective === "auto",
                      },
                      ...machines.map((candidate) => ({
                        id: String(candidate.environmentId),
                        title: candidate.label,
                        group: "machine",
                        on: machineState.effective === candidate.environmentId,
                      })),
                    ]}
                    onSelect={(id) => {
                      if (id === "auto") {
                        // Choosing Auto again re-checks the machines.
                        machineState.choose("auto");
                        auto.recheck();
                        return;
                      }
                      const chosen = machines.find(
                        (candidate) => String(candidate.environmentId) === id,
                      );
                      if (chosen) machineState.choose(chosen.environmentId);
                    }}
                  />
                }
              />
            ) : null}
            <PickerRow label={m(msg("Project"))} value={project?.title ?? detail.projectTitle} />
            <PickerRow
              label={m(msg("Workspace"))}
              value={workspace === "worktree" ? m(msg("New worktree")) : m(msg("Local checkout"))}
              {...(workspaceHint === undefined ? {} : { hint: workspaceHint })}
              menu={
                <MenuOverlay
                  accessibilityTitle={m(msg("Workspace"))}
                  items={[
                    {
                      id: "worktree",
                      title: branchName
                        ? baseRef
                          ? m(
                              msg`New worktree · ${{ branch: branchName }} from ${{ base: baseRef }}`,
                            )
                          : m(msg`New worktree · ${{ branch: branchName }}`)
                        : baseRef
                          ? m(msg`New worktree from ${{ base: baseRef }}`)
                          : m(msg("New worktree")),
                      group: "workspace",
                      on: workspace === "worktree",
                    },
                    {
                      id: "local",
                      title: m(msg("Local checkout")),
                      group: "workspace",
                      on: workspace === "local",
                    },
                  ]}
                  onSelect={(id) => {
                    if (id === "worktree" || id === "local") setWorkspace(id);
                  }}
                />
              }
            />
          </View>
        ) : null}
        {detail !== null && machines.length === 0 ? (
          <Text key="no-machine" fontSize={14} color={theme.muted} numberOfLines={0}>
            {m(
              msg`No connected machine can run pipelines for ${{ project: detail.projectTitle }}.`,
            )}
          </Text>
        ) : null}
        {error !== null ? (
          <Text key="error" fontSize={14} color={theme.danger} numberOfLines={0}>
            {error}
          </Text>
        ) : null}
        {detail !== null ? (
          <Text key="note" fontSize={12} color={theme.muted} numberOfLines={0}>
            {m(msg("Steps use their own models. The run takes text only."))}
          </Text>
        ) : null}
        <Button
          key="start"
          fullWidth
          tone="primary"
          label={pending ? m(msg("Starting…")) : m(msg("Start pipeline"))}
          disabled={!canStart}
          onPress={() => void start()}
        />
      </ScrollPage>
    </View>
  );
}
