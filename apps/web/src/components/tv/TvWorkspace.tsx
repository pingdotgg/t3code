import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedProjectKey,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import { getDescriptorStringValue, isReasoningSelect } from "@t3tools/client-runtime/model-traits";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { deriveActiveSteps } from "@t3tools/client-runtime/state/orchestration-v2-projection";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  DEFAULT_SERVER_SETTINGS,
  isListedThreadLineage,
  type ModelSelection,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { resolveNewThreadEnvMode, resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { useGT, T, useMessages } from "gt-react";
import { useTvPreferences } from "./tvPreferences";
import {
  ArchiveIcon,
  CalendarClockIcon,
  ChevronsUpDownIcon,
  MicIcon,
  SendIcon,
  SquareIcon,
} from "lucide-react";
import { useRef, useState } from "react";
import { useOpenThreadFamily } from "../ThreadRouteView";
import { ActiveStepsBar } from "../chat/ActiveStepsBar";
import { GenerationSpeedBadge } from "../chat/GenerationSpeedBadge";
import { ThreadAutomationsPanel } from "../chat/ThreadAutomationsPanel";
import { VoiceInputSetup } from "../chat/VoiceInputSetup";
import { useEnvironmentSpeechInput } from "~/speech/useEnvironmentSpeechInput";
import { useStableCallback } from "~/hooks/useStableCallback";
import {
  readComposerDraftPrompt,
  useComposerDraftStore,
  useComposerThreadDraft,
} from "~/composerDraftStore";
import { useT3ProjectFileState } from "~/hooks/useT3ProjectFileScripts";
import {
  useProjects,
  useQuietThreadShell,
  useQuietThreadProjection,
  useThreadStatus,
  useQuietThreadShells,
  useHiddenThreadKeys,
} from "~/state/entities";
import { useConnectedEnvironmentIds, useEnvironmentProviders } from "~/state/environments";
import { useArchivedThreadSnapshots } from "~/lib/archivedThreadsState";
import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useEnvironmentScope } from "~/state/session";
import { serverEnvironment } from "~/state/server";
import { environmentThreadDetails, threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { resolveProjectDefaultProviderModelSelection } from "~/providerInstances";
import { cn, newMessageId, newThreadId } from "~/lib/utils";
import { useEnvironmentQuery } from "~/state/query";
import { vcsEnvironment } from "~/state/vcs";
import { DEFAULT_INTERACTION_MODE } from "~/types";
import { ensureWorktreeLayoutApproved } from "~/worktreeLayoutApproval";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { TvButton, TV_FIELD, TV_GLASS, TV_MUTED, TvModal } from "./TvControls";
import { TvModelPickerModal } from "./TvModelPickerModal";
import { TvApprovalCard, TvQuestionCard } from "./TvPendingRequests";
import { TvThreadDetailsPanel } from "./TvThreadDetailsPanel";
import { TvTimeline } from "./TvTimeline";
import { TvThreadCard, TvThreadList, tvThreadOrder } from "./TvThreadList";
import { ProjectFavicon } from "../ProjectFavicon";

const WORKING = new Set(["queued", "preparing", "starting", "running", "waiting"]);
const QUICK_PROMPTS = [
  "Continue with the next steps.",
  "Summarize the conclusions only.",
  "Run the relevant tests.",
] as const;

export function TvWorkspace({ selected }: { selected?: ScopedThreadRef }) {
  const gt = useGT();
  const navigate = useNavigate();
  const projects = useProjects();
  const allThreads = useQuietThreadShells();
  const hidden = useHiddenThreadKeys();
  const connectedIds = useConnectedEnvironmentIds();
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [loadArchive, setLoadArchive] = useState(false);
  const archive = useArchivedThreadSnapshots(loadArchive ? connectedIds : []);
  const archived = archive.snapshots.flatMap(({ environmentId, snapshot }) =>
    snapshot.threads
      .filter((thread) => isListedThreadLineage(thread.lineage) && !thread.deletedAt)
      .map((thread) => presentThreadShell(environmentId, thread)),
  );
  const [projectPicker, setProjectPicker] = useState(false);
  const [draft, setDraft] = useState<{ project: EnvironmentProject; ref: ScopedThreadRef } | null>(
    null,
  );
  const listed = allThreads.filter(
    (thread) =>
      isListedThreadLineage(thread.lineage) &&
      !thread.deletedAt &&
      !thread.archivedAt &&
      !hidden.has(threadKey(scopeThreadRef(thread.environmentId, thread.id))),
  );
  const { active, settled } = tvThreadOrder(listed);
  const routeRef = selected && !hidden.has(threadKey(selected)) ? selected : null;
  const first = active[0];
  const ref =
    draft?.ref ?? routeRef ?? (first ? scopeThreadRef(first.environmentId, first.id) : null);
  const shell = useQuietThreadShell(draft ? null : ref);
  const status = useThreadStatus(draft ? null : ref);
  useOpenThreadFamily(draft ? null : ref, shell === null);
  const automationQuery = useEnvironmentQuery(
    ref
      ? serverEnvironment.scheduledTasksLive({ environmentId: ref.environmentId, input: {} })
      : null,
    useMessages(),
  );
  const [automations, setAutomations] = useState(false);
  const project =
    draft?.project ??
    projects.find(
      (entry) => entry.environmentId === ref?.environmentId && entry.id === shell?.projectId,
    ) ??
    null;
  const availableProjects = projects.filter((entry) => !entry.archivedAt);

  const draftOwner = useRef<string | null>(null);
  function startDraft(target: EnvironmentProject) {
    const ref = scopeThreadRef(target.environmentId, newThreadId());
    draftOwner.current = scopedThreadKey(ref);
    setDraft({ project: target, ref });
    setProjectPicker(false);
  }
  function discardDraft() {
    draftOwner.current = null;
    setDraft(null);
  }
  async function promoteDraft(thread: ScopedThreadRef) {
    const key = scopedThreadKey(thread);
    if (draftOwner.current !== key) return;
    await navigate({
      to: "/tv/$environmentId/$threadId",
      params: { environmentId: thread.environmentId, threadId: thread.threadId },
      replace: true,
    });
    if (draftOwner.current === key) discardDraft();
  }

  return (
    <div className="flex min-w-0 flex-1 gap-3">
      <aside
        className={`${TV_GLASS} flex w-[clamp(12rem,20vw,31rem)] shrink-0 flex-col overflow-hidden`}
      >
        <TvThreadList
          projects={projects}
          active={active}
          settled={settled}
          allThreads={allThreads}
          selected={draft ? null : ref}
          draftProject={draft?.project}
          onSelect={discardDraft}
          onNew={availableProjects.length ? () => setProjectPicker(true) : undefined}
        />
        <footer className="flex shrink-0 gap-1 border-t border-(--silk-soft-edge) p-2">
          <TvButton
            compact
            aria-label={gt("Archived threads")}
            title={
              loadArchive && !archive.isLoading && !archive.error
                ? gt("Archived ({count})", { count: archived.length })
                : gt("Archived threads")
            }
            onClick={() => {
              setLoadArchive(true);
              setArchiveOpen(true);
            }}
          >
            <ArchiveIcon className="size-4" aria-hidden="true" />
          </TvButton>
          <TvButton
            compact
            disabled={!shell}
            className="min-w-0 flex-1 justify-start"
            onClick={() => setAutomations(true)}
          >
            <CalendarClockIcon className="size-4" />
            {gt("Scheduled ({count})", {
              count:
                automationQuery.data?.tasks.filter((task) => task.threadId === ref?.threadId)
                  .length ?? 0,
            })}
          </TvButton>
        </footer>
      </aside>
      {ref && (draft || shell) ? (
        <TvStage
          key={scopedThreadKey(ref)}
          thread={ref}
          shell={shell}
          project={project}
          allThreads={allThreads}
          onPromoted={promoteDraft}
          onDiscard={discardDraft}
        />
      ) : (
        <section className={`${TV_GLASS} grid min-w-0 flex-1 place-items-center p-6 text-center`}>
          <div>
            <h1 className="mb-2 text-3xl font-semibold">
              <T>TV workspace</T>
            </h1>
            <p className={TV_MUTED}>
              {ref && status !== "deleted"
                ? gt("Waiting for the thread from its host…")
                : gt("Select a thread or start a new one.")}
            </p>
          </div>
        </section>
      )}
      {projectPicker ? (
        <TvModal title={gt("Choose a project")} open onOpenChange={setProjectPicker}>
          <div className="grid min-h-0 gap-2 overflow-auto p-4">
            {availableProjects.map((entry) => (
              <TvProjectOption
                key={scopedProjectKey(scopeProjectRef(entry.environmentId, entry.id))}
                project={entry}
                onPick={startDraft}
              />
            ))}
          </div>
        </TvModal>
      ) : null}
      {archiveOpen ? (
        <TvModal title={gt("Archived threads")} open onOpenChange={setArchiveOpen}>
          <div className="grid min-h-0 gap-2 overflow-auto p-4">
            {archive.isLoading ? (
              <p role="status">
                <T>Loading archived threads…</T>
              </p>
            ) : null}
            {archive.error ? (
              <p role="alert" className="text-(--silk-rose)">
                {archive.error}
              </p>
            ) : null}
            {!archive.isLoading && !archive.error && archived.length === 0 ? (
              <p className={TV_MUTED}>
                <T>No archived threads</T>
              </p>
            ) : null}
            {archived.map((thread) => (
              <TvThreadCard
                key={scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))}
                thread={thread}
                project={projects.find(
                  (entry) =>
                    entry.environmentId === thread.environmentId && entry.id === thread.projectId,
                )}
                selected={ref?.environmentId === thread.environmentId && ref.threadId === thread.id}
                settled
                onSelect={() => {
                  discardDraft();
                  setArchiveOpen(false);
                }}
              />
            ))}
          </div>
        </TvModal>
      ) : null}
      {automations && ref ? (
        <TvModal title={gt("Scheduled tasks")} open onOpenChange={setAutomations}>
          <div className="min-h-0 overflow-auto p-4">
            {automationQuery.data?.tasks.some((task) => task.threadId === ref.threadId) ? (
              <ThreadAutomationsPanel environmentId={ref.environmentId} threadId={ref.threadId} />
            ) : (
              <p className={TV_MUTED}>
                <T>No scheduled tasks for this thread</T>
              </p>
            )}
          </div>
        </TvModal>
      ) : null}
    </div>
  );
}

function TvProjectOption({
  project,
  onPick,
}: {
  project: EnvironmentProject;
  onPick: (project: EnvironmentProject) => void;
}) {
  const allowed = useEnvironmentScope(project.environmentId, AuthOrchestrationOperateScope);
  return (
    <TvButton disabled={!allowed} className="flex-col items-start" onClick={() => onPick(project)}>
      <span className="flex min-w-0 items-center gap-2">
        <ProjectFavicon project={project} className="size-5" />
        <span className="truncate">{project.title}</span>
      </span>
      <span className={`${TV_MUTED} max-w-full truncate font-mono text-sm`}>
        {project.workspaceRoot}
      </span>
    </TvButton>
  );
}

function TvStage({
  thread,
  shell,
  project,
  allThreads,
  onPromoted,
  onDiscard,
}: {
  thread: ScopedThreadRef;
  shell: EnvironmentThreadShell | null;
  project: EnvironmentProject | null;
  allThreads: readonly EnvironmentThreadShell[];
  onPromoted: (thread: ScopedThreadRef) => Promise<void>;
  onDiscard: () => void;
}) {
  const gt = useGT();
  const canOperate = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const providers = useEnvironmentProviders().get(thread.environmentId) ?? [];
  const config = useAtomValue(serverEnvironment.configValueAtom(thread.environmentId));
  const serverSettings = config?.settings ?? DEFAULT_SERVER_SETTINGS;
  const projectFile = useT3ProjectFileState(
    thread.environmentId,
    shell ? null : (project?.workspaceRoot ?? null),
  );
  const resolvedSettings = resolveProjectSettings(
    serverSettings,
    project?.id ?? null,
    project,
    projectFile.file,
  );
  const projectSettings = resolvedSettings.settings;
  const envMode = resolveNewThreadEnvMode({
    projectSettings: resolvedSettings,
    workspaceRoot: project?.workspaceRoot ?? null,
    newProjectsRoot: config?.newProjectsRoot,
    projectHasThreads: allThreads.some(
      (entry) => entry.projectId === project?.id && entry.environmentId === thread.environmentId,
    ),
  });
  const checkout = useEnvironmentQuery(
    !shell && project && envMode === "worktree"
      ? vcsEnvironment.status({
          environmentId: thread.environmentId,
          input: { cwd: project.workspaceRoot },
        })
      : null,
  );
  const [picked, setPicked] = useState<ModelSelection | null>(null);
  const selection =
    picked ??
    shell?.modelSelection ??
    projectSettings.defaultModelSelection ??
    resolveProjectDefaultProviderModelSelection(providers, serverSettings, project?.id ?? null);
  const provider = providers.find((entry) => entry.instanceId === selection?.instanceId);
  const model = provider?.models.find((entry) => entry.slug === selection?.model);
  const effort = model?.capabilities?.optionDescriptors?.find(isReasoningSelect);
  const effortLabel = effort?.options.find(
    (option) => option.id === getDescriptorStringValue(effort, selection),
  )?.label;
  const [details, setDetails] = useState(true);
  const [picker, setPicker] = useState(false);
  const [voiceHint, setVoiceHint] = useState(false);
  const [newThreadPrompt, setNewThreadPrompt] = useState("");
  const savedPrompt = useComposerThreadDraft(thread).prompt;
  const prompt = shell ? savedPrompt : newThreadPrompt;
  function setPrompt(text: string) {
    if (shell) useComposerDraftStore.getState().setPrompt(thread, text);
    else setNewThreadPrompt(text);
  }
  const [{ quickReplies }] = useTvPreferences();
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn);
  const stop = useOrchestrationCommand(threadEnvironment.interruptTurn);
  const updateMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata);
  const requests = useAtomValue(environmentThreadDetails.pendingRequestsAtom(thread));
  const projection = useQuietThreadProjection(shell ? thread : null)?.projection;
  const working = shell !== null && WORKING.has(shell.source.status);
  const workingRunId = working
    ? (shell.runtime?.activeRunId ?? shell.latestRun?.runId ?? null)
    : null;
  const progress = deriveActiveSteps(
    projection?.visibleTurnItems ?? [],
    workingRunId,
    projection?.runs ?? [],
  );
  const generation = workingRunId ? { thread, runId: workingRunId } : null;
  const approval = requests?.approvals[0];
  const question = requests?.userInputs[0];
  const modelLabel = model?.name ?? selection?.model ?? gt("Choose model");

  const voice = useEnvironmentSpeechInput({
    environmentId: thread.environmentId,
    projectId: project?.id,
    projectName: project?.title,
    ownerKey: `tv:${scopedThreadKey(thread)}`,
    disabled: !canOperate || !!approval || !!question,
    offerSetup: false,
    readDraft: useStableCallback(() => ({
      text: prompt,
      selection: {
        start: input.current?.selectionStart ?? prompt.length,
        end: input.current?.selectionEnd ?? prompt.length,
      },
    })),
    commitDraft: useStableCallback((text) => setPrompt(text)),
  });
  const prepareWorktree =
    !shell && project && envMode === "worktree" && checkout.data?.isRepo && checkout.data.refName
      ? {
          projectCwd: project.workspaceRoot,
          baseBranch: checkout.data.refName,
          requireWorktree: true,
          startFromOrigin: projectSettings.newWorktreesStartFromOrigin,
        }
      : null;

  async function send(draftText: string) {
    const text = draftText.trim();
    if (
      !text ||
      !canOperate ||
      !selection ||
      !project ||
      sending ||
      approval ||
      question ||
      checkout.isPending
    )
      return;
    if (!shell && (!config || projectFile.status === "loading")) return;
    if (!shell && checkout.error) {
      setSendError(checkout.error);
      return;
    }
    if (!shell && envMode === "worktree" && checkout.data?.isRepo && !prepareWorktree) {
      setSendError(gt("A worktree needs a checked-out base branch."));
      return;
    }
    setSendError(null);
    setSending(true);
    if (prepareWorktree) {
      const approval = await ensureWorktreeLayoutApproved({
        environmentId: thread.environmentId,
        projectId: project.id,
        projectTitle: project.title,
      });
      if (!input.current || approval.status !== "proceed") {
        setSending(false);
        if (approval.status === "blocked") setSendError(approval.message);
        return;
      }
    }
    const runtimeMode = shell?.runtimeMode ?? projectSettings.defaultRuntimeMode;
    const interactionMode = shell?.interactionMode ?? DEFAULT_INTERACTION_MODE;
    const result = await startTurn({
      environmentId: thread.environmentId,
      input: {
        threadId: thread.threadId,
        message: { messageId: newMessageId(), role: "user", text, attachments: [] },
        modelSelection: selection,
        runtimeMode,
        interactionMode,
        ...(shell
          ? {}
          : {
              titleSeed: text,
              bootstrap: {
                createThread: {
                  projectId: project.id,
                  title: text.slice(0, 100),
                  modelSelection: selection,
                  runtimeMode,
                  interactionMode,
                  branch: null,
                  worktreePath: null,
                  createdAt: new Date().toISOString(),
                },
                ...(prepareWorktree ? { prepareWorktree, runSetupScript: true } : {}),
              },
            }),
      },
    });
    setSending(false);
    if (result._tag === "Success") {
      if (!shell || readComposerDraftPrompt(thread) === prompt) setPrompt("");
      if (!shell && input.current) await onPromoted(thread);
    } else if (result._tag === "Failure") {
      setSendError(
        thrownErrorMessage(squashAtomCommandFailure(result)) ?? gt("Could not send the message."),
      );
    }
  }

  const submit = useStableCallback((text: string) => void send(text));

  async function apply(next: ModelSelection) {
    if (!canOperate) return false;
    if (!shell) {
      setPicked(next);
      return true;
    }
    const result = await updateMetadata({
      environmentId: thread.environmentId,
      input: { threadId: thread.threadId, modelSelection: next },
    });
    return result._tag === "Success";
  }

  return (
    <>
      <section
        className="flex min-h-0 min-w-0 flex-1 flex-col gap-2"
        aria-label={gt("Current thread")}
      >
        <header className="px-1">
          <p className="flex min-w-0 items-center gap-2 text-tv-small text-(--silk-violet)">
            {project ? <ProjectFavicon project={project} className="size-5" /> : null}
            <span className="truncate">
              {project?.title}
              {shell?.branch ? ` / ${shell.branch}` : ""}
            </span>
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="min-w-0 flex-1 truncate text-tv-title font-semibold">
              {shell?.title ?? gt("New thread")}
            </h1>
            {shell ? (
              <TvButton aria-expanded={details} onClick={() => setDetails(!details)}>
                {details ? <T>Hide details</T> : <T>Show details</T>}
              </TvButton>
            ) : (
              <TvButton disabled={sending} onClick={onDiscard}>
                <T>Discard draft</T>
              </TvButton>
            )}
          </div>
        </header>
        <TvTimeline
          thread={shell ? thread : null}
          cwd={shell?.worktreePath ?? project?.workspaceRoot}
        />
        {progress || approval || question ? (
          <div
            className={cn(
              "grid max-h-[35%] shrink-0 items-start gap-2 overflow-auto overscroll-contain",
              progress &&
                (approval || question) &&
                "2xl:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]",
            )}
          >
            {progress ? (
              <ActiveStepsBar
                size="tv"
                progress={progress}
                activeWorkStartedAt={shell?.latestRun?.startedAt ?? null}
                environmentId={thread.environmentId}
                generation={generation}
              />
            ) : null}
            {approval ? (
              <TvApprovalCard
                key={approval.requestId}
                thread={thread}
                request={approval}
                canOperate={canOperate}
              />
            ) : null}
            {question ? (
              <TvQuestionCard
                key={question.requestId}
                thread={thread}
                request={question}
                canOperate={canOperate}
              />
            ) : null}
          </div>
        ) : null}
        <footer
          className={`${TV_GLASS} shrink-0 space-y-2 p-2.5`}
          aria-label={gt("Touch commands")}
        >
          {sendError ? (
            <p role="alert" className="text-(--silk-rose)">
              {sendError}
            </p>
          ) : null}
          {voiceHint ? (
            <p role="status" className={TV_MUTED}>
              <T>Use the microphone on your TV keyboard if it supports dictation.</T>
            </p>
          ) : null}
          {voice.preview || voice.state.error ? (
            <p role="status" className={TV_MUTED}>
              {voice.preview ? (
                <>
                  {voice.preview.committed}{" "}
                  <span className="opacity-70">{voice.preview.tentative}</span>
                </>
              ) : (
                voice.state.error
              )}
            </p>
          ) : null}
          <form
            className="flex items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              voice.submitAfterDictation(submit);
            }}
          >
            <TvButton
              aria-label={gt("Voice input")}
              aria-pressed={voice.state.phase === "recording"}
              disabled={voice.preparing || sending || !canOperate}
              onClick={() => {
                if (voice.state.phase === "recording") void voice.stop();
                else if (voice.available && !voice.blocksSubmission) void voice.start();
                else if (!voice.blocksSubmission) {
                  setVoiceHint(!voiceHint);
                  input.current?.focus();
                }
              }}
            >
              <MicIcon className="size-5" />
            </TvButton>
            <textarea
              ref={input}
              className={cn(TV_FIELD, "flex-1 resize-none")}
              rows={1}
              aria-label={gt("Enter a prompt")}
              placeholder={gt("Enter a prompt")}
              value={prompt}
              readOnly={voice.freezesEditor || sending}
              onChange={(event) => setPrompt(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  voice.submitAfterDictation(submit);
                }
              }}
            />
            <TvButton
              type="submit"
              silk
              disabled={
                (!prompt.trim() && !voice.blocksSubmission) ||
                !canOperate ||
                !selection ||
                sending ||
                checkout.isPending ||
                (!shell && (!config || projectFile.status === "loading")) ||
                !!approval ||
                !!question
              }
            >
              <SendIcon className="size-4" />
              <T>Send</T>
            </TvButton>
            {generation && !progress?.isWorking ? (
              <GenerationSpeedBadge {...generation} size="tv" />
            ) : null}
            {working ? (
              <TvButton
                disabled={!canOperate}
                onClick={() =>
                  void stop({
                    environmentId: thread.environmentId,
                    input: { threadId: thread.threadId },
                  })
                }
              >
                <SquareIcon className="size-4" />
                <T>Stop task</T>
              </TvButton>
            ) : null}
          </form>
          <div className="flex items-center gap-2 text-tv-small">
            <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto overscroll-x-contain p-0.5">
              <span className={`${TV_MUTED} shrink-0 whitespace-nowrap max-2xl:sr-only`}>
                <T>Quick commands</T>
              </span>
              {(
                quickReplies?.map((reply) => ({ label: reply, prompt: reply })) ?? [
                  { label: gt("Continue"), prompt: QUICK_PROMPTS[0] },
                  { label: gt("Just the conclusions"), prompt: QUICK_PROMPTS[1] },
                  { label: gt("Run tests"), prompt: QUICK_PROMPTS[2] },
                ]
              ).map(({ label, prompt }) => (
                <TvButton
                  key={prompt}
                  compact
                  className="shrink-0 whitespace-nowrap"
                  disabled={
                    !canOperate || sending || voice.freezesEditor || !!approval || !!question
                  }
                  onClick={() => {
                    setPrompt(prompt);
                    input.current?.focus();
                  }}
                >
                  {label}
                </TvButton>
              ))}
            </div>
            <TvButton
              compact
              className="max-w-[42%] min-w-0"
              disabled={!canOperate}
              onClick={() => setPicker(true)}
            >
              <span className="truncate">
                {[provider?.displayName ?? provider?.driver, modelLabel, effortLabel]
                  .filter((value) => typeof value === "string" && value)
                  .join(" · ")}
              </span>
              <ChevronsUpDownIcon className="size-4 shrink-0" />
            </TvButton>
          </div>
        </footer>
      </section>
      {details && shell && project ? (
        <TvThreadDetailsPanel
          thread={thread}
          shell={shell}
          project={project}
          allThreads={allThreads}
          provider={provider}
          subagentTasks={projection?.subagents ?? []}
        />
      ) : null}
      {voice.setup.open ? (
        <VoiceInputSetup
          environmentId={voice.transcriptionEnvironmentId}
          open={voice.setup.open}
          step={voice.setup.step}
          status={voice.status}
          model={voice.setup.model}
          language={voice.setup.language}
          downloading={voice.setup.downloading}
          error={voice.setup.error}
          onOpenChange={voice.setup.setOpen}
          onRetryCatalog={voice.setup.retryCatalog}
          onDownload={() => void voice.setup.download()}
          onCancelDownload={() => void voice.setup.cancelDownload()}
          onStartRecording={() => void voice.setup.startRecording()}
        />
      ) : null}
      {picker ? (
        <TvModelPickerModal
          current={selection}
          thread={thread}
          shell={shell}
          providers={providers}
          onClose={() => setPicker(false)}
          onApply={apply}
        />
      ) : null}
    </>
  );
}
