import { useAtomValue } from "@effect/atom-react";
import { Link, useNavigate } from "@tanstack/react-router";
import { findProjectForChangeRequest } from "@t3tools/client-runtime/change-request-links";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { visibleLinkedThreads } from "@t3tools/client-runtime/state/threads";
import { normalizeThreadPullRequestKey } from "@t3tools/client-runtime/thread-pull-requests";
import {
  AuthOrchestrationOperateScope,
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  type PullRequestRef,
  type ThreadId,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { msg, T, useGT, useMessages } from "gt-react";
import { BotIcon, LinkIcon, MessageSquareIcon } from "lucide-react";
import { useState } from "react";
import { usePullRequestLinking } from "~/hooks/usePullRequestLinking";
import { useT3ProjectFileState } from "~/hooks/useT3ProjectFileScripts";
import { cn, newMessageId, newThreadId } from "~/lib/utils";
import { resolveProjectDefaultProviderModelSelection } from "~/providerInstances";
import {
  useAnyEnvironmentHiding,
  useEnvironmentThreadRefs,
  useHiddenThreadKeys,
  useProjects,
  useVisibleThreadShells,
} from "~/state/entities";
import { useEnvironment, useEnvironmentProviders } from "~/state/environments";
import { gitEnvironment } from "~/state/git";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { DEFAULT_INTERACTION_MODE } from "~/types";
import { TV_ACTION, TV_FIELD, TV_MUTED, TvButton, TvModal } from "./TvControls";
import { tvProviderReady } from "./TvModelPickerModal";
import { TvCard, TvEmpty } from "./TvPage";
import { TvSelect } from "./TvSelect";

const INTENTS = [
  {
    id: "review",
    label: msg("Review PR"),
    prompt:
      "Review this pull request. Report actionable findings and relevant tests before changing any files.",
  },
  {
    id: "fix",
    label: msg("Fix CI and review comments"),
    prompt:
      "Investigate failing CI checks and unresolved review comments. Make targeted fixes and run the relevant tests.",
  },
  {
    id: "continue",
    label: msg("Continue work on PR"),
    prompt:
      "Inspect the current changes and outstanding work, then continue the implementation and run the relevant tests.",
  },
] as const;

export function TvPullRequestThreads({
  environmentId,
  reference,
  url,
  title,
  fromList,
}: {
  environmentId: EnvironmentId;
  reference: PullRequestRef;
  url: string;
  title: string;
  fromList: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const projects = useProjects();
  const linking = usePullRequestLinking(environmentId);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const [modal, setModal] = useState<"link" | "start" | null>(null);
  const [search, setSearch] = useState("");
  const [pendingLink, setPendingLink] = useState<ThreadId | null>(null);
  const [error, setError] = useState<string | null>(null);
  const parsed = sourceControlClients.parseChangeRequestUrl(url)?.link;
  const relation = useEnvironmentQuery(
    parsed && linking.mode === "multiple"
      ? pullRequestEnvironment.linkedThreads({
          environmentId,
          input: { ...reference, ...normalizeThreadPullRequestKey(parsed) },
        })
      : null,
  );
  const loadedRefs = useEnvironmentThreadRefs(environmentId);
  const hiddenKeys = useHiddenThreadKeys();
  const hidingAnywhere = useAnyEnvironmentHiding();
  const shells = useVisibleThreadShells(modal === "link");
  const linked = visibleLinkedThreads(
    relation.data?.threads ?? [],
    environmentId,
    loadedRefs,
    hiddenKeys,
    hidingAnywhere,
  );
  const canLink = canOperate && linking.canLink(url);
  const environmentProjects = projects.filter(
    (project) => project.environmentId === environmentId && !project.isScratch,
  );
  const matchedProject = parsed
    ? (findProjectForChangeRequest(environmentProjects, parsed) ??
      (fromList
        ? environmentProjects.find(
            (project) => project.id === reference.projectId && !project.repositoryIdentity,
          )
        : undefined))
    : undefined;
  const projectNames = new Map(environmentProjects.map((project) => [project.id, project.title]));
  const linkedIds = new Set(linked.map((thread) => thread.id));
  const query = search.trim().toLowerCase();
  const candidates = shells
    .filter(
      (thread) =>
        thread.environmentId === environmentId &&
        !linkedIds.has(thread.id) &&
        !linking.isLinked(thread, url) &&
        `${thread.title} ${projectNames.get(thread.projectId) ?? ""}`.toLowerCase().includes(query),
    )
    .sort(
      (a, b) =>
        Number(b.projectId === matchedProject?.id) - Number(a.projectId === matchedProject?.id) ||
        b.updatedAt.localeCompare(a.updatedAt),
    );

  const openThread = (threadId: ThreadId) =>
    navigate({ to: "/tv/$environmentId/$threadId", params: { environmentId, threadId } });

  async function changeLink(threadId: ThreadId, add: boolean) {
    if (
      !canLink ||
      pendingLink ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
    )
      return;
    setPendingLink(threadId);
    setError(null);
    const result = await settlePromise(() =>
      linking.changeLink(scopeThreadRef(environmentId, threadId), url, add),
    );
    setPendingLink(null);
    if (result._tag === "Failure") {
      setError(
        errorDisplayMessage(squashAtomCommandFailure(result), m) ??
          gt("Could not update the pull request link."),
      );
      return;
    }
    relation.refresh();
    if (add) {
      setModal(null);
      await openThread(threadId);
    }
  }

  if (linking.mode === "unsupported" || !parsed) return null;
  if (!canLink && linked.length === 0 && !relation.error && !relation.isPending) return null;

  return (
    <TvCard className="grid min-w-0 gap-1.5 p-2.5">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <h3 className="flex items-center gap-2 font-semibold">
          <MessageSquareIcon className="size-5 text-(--silk-violet)" aria-hidden="true" />
          <T>Linked threads / Agent handoff</T>
        </h3>
        {canLink ? (
          <div className="flex flex-wrap gap-1.5">
            <TvButton
              compact
              onClick={() => {
                setSearch("");
                setError(null);
                setModal("link");
              }}
            >
              <LinkIcon className="size-4" aria-hidden="true" />
              <T>Link existing thread</T>
            </TvButton>
            <TvButton
              compact
              disabled={environmentProjects.length === 0}
              onClick={() => {
                setError(null);
                setModal("start");
              }}
            >
              <BotIcon className="size-4" aria-hidden="true" />
              <T>Start a thread for this PR</T>
            </TvButton>
          </div>
        ) : null}
      </div>
      {linked.length ? (
        <ul className="grid max-h-24 gap-1 overflow-y-auto overscroll-contain">
          {linked.map((thread) => {
            const state = thread.archivedAt
              ? gt("Archived")
              : thread.settled
                ? gt("Settled")
                : gt("Active");
            return (
              <li key={thread.id} className="flex min-w-0 items-center gap-1.5">
                <Link
                  to="/tv/$environmentId/$threadId"
                  params={{ environmentId, threadId: thread.id }}
                  className={cn(
                    TV_ACTION,
                    "min-h-9 min-w-0 flex-1 justify-start gap-2 px-2.5 text-tv-small",
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      "size-2 shrink-0 rounded-full",
                      thread.archivedAt || thread.settled
                        ? "bg-current opacity-55"
                        : "bg-(--silk-cyan)",
                    )}
                  />
                  <span className="min-w-0 flex-1 truncate text-start">
                    {thread.title || gt("Open linked thread")}
                  </span>
                  <span className={TV_MUTED}>{state}</span>
                </Link>
                {canLink ? (
                  <TvButton
                    compact
                    disabled={pendingLink !== null}
                    aria-busy={pendingLink === thread.id}
                    onClick={() => void changeLink(thread.id, false)}
                  >
                    {pendingLink === thread.id ? <T>Updating link…</T> : <T>Unlink</T>}
                  </TvButton>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : relation.error ? (
        <TvEmpty retry={relation.refresh}>{relation.error}</TvEmpty>
      ) : (
        <p role="status" className="text-tv-small text-tv-muted">
          {relation.isPending ? <T>Loading linked threads…</T> : <T>No linked threads yet.</T>}
        </p>
      )}
      {!modal && error ? (
        <p role="alert" className="text-tv-small text-(--silk-rose)">
          {error}
        </p>
      ) : null}
      {modal === "link" ? (
        <TvModal
          open
          title={gt("Link existing thread")}
          onOpenChange={(open) => {
            if (!open && !pendingLink) setModal(null);
          }}
        >
          <div className="grid min-h-0 gap-3 overflow-y-auto overscroll-contain p-5">
            <input
              className={TV_FIELD}
              type="search"
              aria-label={gt("Search threads")}
              placeholder={gt("Search threads")}
              value={search}
              onChange={(event) => setSearch(event.currentTarget.value)}
            />
            {candidates.length ? (
              <ul className="grid gap-1.5">
                {candidates.map((thread) => (
                  <li key={thread.id}>
                    <TvButton
                      compact
                      disabled={!canLink || pendingLink !== null}
                      aria-busy={pendingLink === thread.id}
                      className="w-full justify-between text-start"
                      onClick={() => void changeLink(thread.id, true)}
                    >
                      <span className="min-w-0 truncate">{thread.title}</span>
                      <span className="shrink-0 text-tv-muted">
                        {pendingLink === thread.id
                          ? gt("Updating link…")
                          : projectNames.get(thread.projectId)}
                      </span>
                    </TvButton>
                  </li>
                ))}
              </ul>
            ) : (
              <p className={TV_MUTED}>
                <T>No matching unlinked threads.</T>
              </p>
            )}
            {error ? (
              <p role="alert" className="text-(--silk-rose)">
                {error}
              </p>
            ) : null}
          </div>
        </TvModal>
      ) : modal === "start" ? (
        <TvPullRequestStartThread
          environmentId={environmentId}
          reference={reference}
          url={url}
          title={title}
          projects={environmentProjects}
          matchedProject={matchedProject}
          canLink={canLink}
          linkThread={(threadId) =>
            linking.changeLink(scopeThreadRef(environmentId, threadId), url, true)
          }
          onLinked={relation.refresh}
          onClose={() => setModal(null)}
          openThread={openThread}
        />
      ) : null}
    </TvCard>
  );
}

function TvPullRequestStartThread({
  environmentId,
  reference,
  url,
  title,
  projects,
  matchedProject,
  canLink,
  linkThread,
  onLinked,
  onClose,
  openThread,
}: {
  environmentId: EnvironmentId;
  reference: PullRequestRef;
  url: string;
  title: string;
  projects: readonly EnvironmentProject[];
  matchedProject: EnvironmentProject | undefined;
  canLink: boolean;
  linkThread: (threadId: ThreadId) => Promise<void>;
  onLinked: () => void;
  onClose: () => void;
  openThread: (threadId: ThreadId) => Promise<void>;
}) {
  const gt = useGT();
  const m = useMessages();
  const [projectId, setProjectId] = useState(matchedProject?.id ?? null);
  const [intent, setIntent] = useState<(typeof INTENTS)[number] | null>(null);
  const [instruction, setInstruction] = useState("");
  const [threadId] = useState(newThreadId);
  const [stage, setStage] = useState<"new" | "created" | "linked">("new");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const project = projects.find((entry) => entry.id === projectId);
  const host = useEnvironment(environmentId);
  const providers = useEnvironmentProviders().get(environmentId) ?? [];
  const serverSettings = host?.serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS;
  const projectFile = useT3ProjectFileState(environmentId, project?.workspaceRoot ?? null);
  const settings = project
    ? resolveProjectSettings(serverSettings, project.id, project, projectFile.file).settings
    : null;
  const model =
    settings?.defaultModelSelection ??
    (project
      ? resolveProjectDefaultProviderModelSelection(providers, serverSettings, project.id)
      : null);
  const provider = providers.find((entry) => entry.instanceId === model?.instanceId);
  const providerReady =
    !!provider &&
    tvProviderReady(provider) &&
    provider.models.some((entry) => entry.slug === model?.model);
  const wantsPrompt = intent !== null || instruction.trim().length > 0;
  const checkoutAllowed = useAtomValue(
    gitEnvironment.preparePullRequestThread.permissionAtom(environmentId),
  );
  const useWorktree = !!project && project.id === matchedProject?.id && checkoutAllowed;
  const prepare = useAtomCommand(gitEnvironment.preparePullRequestThread, { reportFailure: false });
  const create = useOrchestrationCommand(threadEnvironment.create, { reportFailure: false });
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const canStart =
    canLink &&
    !!project &&
    !!model &&
    !!settings &&
    projectFile.status !== "loading" &&
    (!wantsPrompt || providerReady);

  async function launch() {
    if (
      !canStart ||
      !project ||
      !model ||
      !settings ||
      busy ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
    )
      return;
    setBusy(true);
    setError(null);
    const fail = (failure: unknown, fallback: string) => {
      setBusy(false);
      setError(errorDisplayMessage(failure, m) ?? fallback);
    };
    const threadTitle = `#${reference.number}: ${title}`;
    const options = {
      modelSelection: model,
      runtimeMode: settings.defaultRuntimeMode,
      interactionMode: DEFAULT_INTERACTION_MODE,
    };
    if (stage === "new") {
      let branch: string | null = null;
      let worktreePath: string | null = null;
      if (useWorktree) {
        const checkout = await prepare({
          environmentId,
          input: { cwd: project.workspaceRoot, reference: url, mode: "worktree", threadId },
        });
        if (checkout._tag === "Failure") {
          fail(
            squashAtomCommandFailure(checkout),
            gt("Could not prepare the pull request checkout."),
          );
          return;
        }
        if (!checkout.value.isOnPullRequestHead) {
          fail(
            null,
            gt("The worktree is not on the pull request head. Check for local changes and retry."),
          );
          return;
        }
        ({ branch, worktreePath } = checkout.value);
      }
      const created = await create({
        environmentId,
        input: {
          threadId,
          projectId: project.id,
          title: threadTitle,
          branch,
          worktreePath,
          ...options,
        },
      });
      if (created._tag === "Failure") {
        fail(squashAtomCommandFailure(created), gt("Could not open a thread"));
        return;
      }
      setStage("created");
    }
    if (stage !== "linked") {
      const linked = await settlePromise(() => linkThread(threadId));
      if (linked._tag === "Failure") {
        fail(squashAtomCommandFailure(linked), gt("Could not update the pull request link."));
        return;
      }
      setStage("linked");
      onLinked();
    }
    if (wantsPrompt) {
      const text = [threadTitle, url, intent?.prompt, instruction.trim()]
        .filter(Boolean)
        .join("\n\n");
      const started = await startTurn({
        environmentId,
        input: {
          threadId,
          ...options,
          message: { messageId: newMessageId(), role: "user", text, attachments: [] },
        },
      });
      if (started._tag === "Failure") {
        fail(
          squashAtomCommandFailure(started),
          gt("The thread was linked, but the agent could not start."),
        );
        return;
      }
    }
    onClose();
    await openThread(threadId);
  }

  return (
    <TvModal
      open
      title={gt("Start a thread for this PR")}
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <div className="grid min-h-0 gap-3 overflow-y-auto overscroll-contain p-5">
        <TvSelect
          label={gt("Project")}
          placeholder={gt("Choose a project")}
          value={projectId}
          disabled={busy || stage !== "new"}
          options={projects.map((entry) => ({ value: entry.id, label: entry.title }))}
          onValueChange={setProjectId}
        />
        {project && !useWorktree ? (
          <p className="text-tv-small text-tv-muted">
            <T>This thread will link to the PR without checking out its branch.</T>
          </p>
        ) : null}
        <div role="group" aria-label={gt("Agent task")} className="flex flex-wrap gap-1.5">
          {INTENTS.map((entry) => (
            <TvButton
              key={entry.id}
              compact
              disabled={busy}
              aria-pressed={intent === entry}
              onClick={() => setIntent(intent === entry ? null : entry)}
            >
              {m(entry.label)}
            </TvButton>
          ))}
        </div>
        <textarea
          className={TV_FIELD}
          rows={3}
          maxLength={12000}
          aria-label={gt("Additional instructions (optional)")}
          placeholder={gt("Additional instructions (optional)")}
          value={instruction}
          disabled={busy}
          onChange={(event) => setInstruction(event.currentTarget.value)}
        />
        {project &&
        projectFile.status !== "loading" &&
        (!model || (wantsPrompt && !providerReady)) ? (
          <p className="text-tv-small text-tv-muted">
            <T>No model is ready for this project.</T>
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="text-(--silk-rose)">
            {error}
          </p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <TvButton
            silk
            disabled={busy || !canStart}
            aria-busy={busy}
            onClick={() => void launch()}
          >
            {busy ? (
              <T>Starting thread…</T>
            ) : stage !== "new" && error ? (
              <T>Retry</T>
            ) : (
              <T>Start thread</T>
            )}
          </TvButton>
          {stage !== "new" && !busy && error ? (
            <TvButton
              onClick={() => {
                onClose();
                void openThread(threadId);
              }}
            >
              <T>Open thread</T>
            </TvButton>
          ) : null}
        </div>
      </div>
    </TvModal>
  );
}
