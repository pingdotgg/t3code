import { useNavigate } from "@tanstack/react-router";
import { getDescriptorStringValue, isReasoningSelect } from "@t3tools/client-runtime/model-traits";
import type { StartThreadTurnInput } from "@t3tools/client-runtime/operations";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  type IssueListEntry,
  threadIssueKeysEqual,
  type IssueRef,
  type ModelSelection,
  type ThreadId,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { msg, T, useGT, useMessages } from "gt-react";
import { RefreshCwIcon, BotIcon } from "lucide-react";
import { useId, useRef, useState, type ReactNode } from "react";
import { createMarkdownRenderer } from "~/components/chat/markdownRenderer";
import { useT3ProjectFileState } from "~/hooks/useT3ProjectFileScripts";
import { newMessageId, newThreadId, randomUUID } from "~/lib/utils";
import { resolveProjectDefaultProviderModelSelection } from "~/providerInstances";
import { useProjects } from "~/state/entities";
import { useEnvironment, useEnvironmentProviders, useEnvironments } from "~/state/environments";
import { issueEnvironment, useIssueList } from "~/state/issues";
import { useDebouncedValue } from "~/state/queries";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { vcsEnvironment } from "~/state/vcs";
import { DEFAULT_INTERACTION_MODE } from "~/types";
import { ensureWorktreeLayoutApproved } from "~/worktreeLayoutApproval";
import { TV_ACTION, TV_FIELD, TV_MUTED, TvButton } from "./TvControls";
import { TvModelPickerModal, tvProviderReady } from "./TvModelPickerModal";
import { TvCard, TvChangeRow, TvEmpty, TvNoHost, TvPage, tvExternalUrl } from "./TvPage";
import { ProjectFavicon } from "../ProjectFavicon";
import { TvSelect } from "./TvSelect";

const issueMarkdown = createMarkdownRenderer({
  markdown: { math: false, breaks: false, escapeHtml: true, insights: false, extensions: {} },
  components: {
    a: ({ href, children }) =>
      href ? (
        <a href={href} target="_blank" rel="noreferrer">
          {children}
        </a>
      ) : (
        <>{children}</>
      ),
    img: ({ alt }) => alt ?? null,
  },
  urlTransform: (url) => tvExternalUrl(url) ?? "",
});

function TvIssueMarkdown({ text }: { text: string }) {
  const entry = issueMarkdown.parse(text);
  const element = issueMarkdown.element(entry);
  issueMarkdown.remember(text, entry);
  return <div className="chat-markdown text-tv-small leading-relaxed text-tv-ink">{element}</div>;
}

const FILTERS = [
  { id: "open", label: msg("Open issues", { $context: "TV issue status filter" }) },
  { id: "active", label: msg("In progress") },
  { id: "closed", label: msg("Closed issues") },
] as const;

type TvIssueRow = IssueListEntry & { environmentId: EnvironmentId };
const issueKey = (issue: TvIssueRow) => JSON.stringify([issue.environmentId, issue.url]);
const projectKey = (project: EnvironmentProject) =>
  JSON.stringify([project.environmentId, project.id]);
type PendingDispatch = {
  input: StartThreadTurnInput;
  phase: "starting" | "start-failed" | "linking" | "link-failed";
};

function inProgress(issue: IssueListEntry) {
  return (
    /^(in[-_ ]progress|doing|started|in[-_ ]review)$/i.test(issue.state.name) ||
    issue.labels.some((label) => /^in[-_ ]progress$/i.test(label.name))
  );
}

export function TvIssuesPage({
  linkedIssue,
}: { linkedIssue?: { environmentId: EnvironmentId; input: IssueRef } } = {}) {
  const gt = useGT();
  const m = useMessages();
  const { environments, isReady } = useEnvironments();
  const projects = useProjects();
  const projectsByKey = new Map(
    projects.map((project) => [JSON.stringify([project.environmentId, project.id]), project]),
  );
  const [filter, setFilter] = useState<(typeof FILTERS)[number]["id"]>("open");
  const [search, setSearch] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [followLink, setFollowLink] = useState(true);
  const [executionTargets, setExecutionTargets] = useState<Record<string, string>>({});
  const [dispatches, setDispatches] = useState<Record<string, PendingDispatch>>({});
  function setDispatch(key: string, next: PendingDispatch | null) {
    setDispatches((current) => {
      if (next) return { ...current, [key]: next };
      const remaining = { ...current };
      delete remaining[key];
      return remaining;
    });
  }
  const term = useDebouncedValue(search.trim(), 300);
  const hosts = environments.filter((entry) => entry.entry.enabled);
  const targets = hosts.flatMap((environment) =>
    environment.serverConfig?.environment.capabilities.issues === true
      ? [
          {
            environmentId: environment.environmentId,
            input: {
              state: filter === "closed" ? ("closed" as const) : ("open" as const),
              limit: 50,
              ...(term ? { query: term } : {}),
            },
          },
        ]
      : [],
  );
  const list = useIssueList(targets);
  const rows = list.answers
    .flatMap(([environmentId, answer]) =>
      answer.entries.flatMap((row) =>
        filter !== "active" || inProgress(row) ? [{ ...row, environmentId }] : [],
      ),
    )
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  const target = followLink ? linkedIssue : undefined;
  const linkedRow = target
    ? rows.find(
        (row) =>
          row.environmentId === target.environmentId &&
          row.projectId === target.input.projectId &&
          threadIssueKeysEqual(row, { ...target.input, host: target.input.host ?? row.host }),
      )
    : undefined;
  const linked = useEnvironmentQuery(
    target && !linkedRow ? issueEnvironment.detail(target) : null,
    m,
  );
  const selected = target
    ? (linkedRow ??
      (linked.data ? { ...linked.data, environmentId: target.environmentId } : undefined))
    : (rows.find((row) => issueKey(row) === selectedKey) ?? rows[0]);
  const listError =
    list.error ??
    list.answers.find(([, answer]) => answer.errors.length > 0)?.[1].errors[0]?.message;

  return (
    <TvPage
      path="/tv/issues"
      title={gt("Issues and agent dispatch")}
      description={gt("Triage issues and hand work off to an agent.")}
      actions={
        <TvButton disabled={!targets.length} onClick={list.refresh}>
          <RefreshCwIcon className="size-5" aria-hidden="true" />
          <T>Refresh</T>
        </TvButton>
      }
    >
      {isReady && hosts.length === 0 ? (
        <TvNoHost />
      ) : (
        <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-[minmax(17rem,0.82fr)_minmax(0,2fr)] lg:grid-rows-[minmax(0,1fr)]">
          <TvCard className="flex min-h-0 flex-col gap-3">
            <div className="flex flex-wrap gap-2" role="group" aria-label={gt("Filter issues")}>
              {FILTERS.map((entry) => (
                <TvButton
                  key={entry.id}
                  compact
                  aria-pressed={entry.id === filter}
                  onClick={() => {
                    setFilter(entry.id);
                    setFollowLink(false);
                    setSelectedKey(null);
                  }}
                >
                  {m(entry.label)}
                </TvButton>
              ))}
            </div>
            <input
              type="search"
              className={TV_FIELD}
              maxLength={200}
              value={search}
              placeholder={gt("Search issues", { $context: "TV issue explorer" })}
              aria-label={gt("Search issues", { $context: "TV issue explorer" })}
              onChange={(event) => {
                setSearch(event.currentTarget.value);
                setFollowLink(false);
                setSelectedKey(null);
              }}
            />
            {listError ? <TvEmpty retry={list.retry}>{listError}</TvEmpty> : null}
            <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto overscroll-contain">
              {rows.length > 0 ? (
                rows.map((row) => {
                  const project = projectsByKey.get(
                    JSON.stringify([row.environmentId, row.projectId]),
                  );
                  return (
                    <TvChangeRow
                      key={issueKey(row)}
                      selected={row === selected}
                      onSelect={() => {
                        setFollowLink(false);
                        setSelectedKey(issueKey(row));
                      }}
                      details={`${row.displayKey} · ${row.projectTitle}`}
                      projectIcon={
                        project ? (
                          <ProjectFavicon project={project} className="size-[18px]" />
                        ) : null
                      }
                      status={row.state.name}
                      title={row.title}
                    >
                      {row.labels.map((label) => (
                        <span
                          key={label.name}
                          className="rounded-full border border-(--silk-glass-border) px-2 py-0.5"
                        >
                          {label.name}
                        </span>
                      ))}
                    </TvChangeRow>
                  );
                })
              ) : (
                <TvEmpty
                  pending={
                    !isReady ||
                    list.isPending ||
                    hosts.some((host) => host.connection.phase === "connecting")
                  }
                >
                  {targets.length ? (
                    <T>No issues match this view.</T>
                  ) : (
                    <T>No host is reporting issues.</T>
                  )}
                </TvEmpty>
              )}
              {list.answers.some(([, answer]) => Object.keys(answer.nextCursors).length > 0) ? (
                <p className={TV_MUTED}>
                  <T>Showing the first page. Search to narrow the list.</T>
                </p>
              ) : null}
            </div>
          </TvCard>
          {selected ? (
            <TvIssueDetail
              key={issueKey(selected)}
              row={selected}
              projects={projects}
              selectedProject={executionTargets[issueKey(selected)] ?? null}
              onSelectProject={(key) =>
                setExecutionTargets((current) => ({ ...current, [issueKey(selected)]: key }))
              }
              dispatches={dispatches}
              setDispatch={setDispatch}
            />
          ) : target ? (
            <TvEmpty pending={linked.isPending} retry={linked.refresh}>
              {linked.error ?? gt("Issue details are unavailable.")}
            </TvEmpty>
          ) : (
            <TvEmpty>
              <T>Select an issue to see its details.</T>
            </TvEmpty>
          )}
        </div>
      )}
    </TvPage>
  );
}

function TvIssueDetail({
  row,
  projects,
  selectedProject,
  onSelectProject,
  dispatches,
  setDispatch,
}: {
  row: TvIssueRow;
  projects: readonly EnvironmentProject[];
  selectedProject: string | null;
  onSelectProject: (key: string) => void;
  dispatches: Readonly<Record<string, PendingDispatch>>;
  setDispatch: (key: string, next: PendingDispatch | null) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environments } = useEnvironments();
  const reference: IssueRef = {
    projectId: row.projectId,
    tracker: row.tracker,
    host: row.host,
    scope: row.scope,
    key: row.key,
  };
  const detail = useEnvironmentQuery(
    issueEnvironment.detail({ environmentId: row.environmentId, input: reference }),
    m,
  );
  const issue = detail.data ?? row;
  const origin = projects.find(
    (project) => project.id === row.projectId && project.environmentId === row.environmentId,
  );
  const repository = origin?.repositoryIdentity;
  const candidates = projects.filter(
    (project) =>
      !project.archivedAt &&
      (project === origin ||
        (repository?.locator?.source === "git-remote" &&
          project.repositoryIdentity?.canonicalKey === repository.canonicalKey)),
  );
  const isConnected = (project: EnvironmentProject) =>
    environments.some(
      (environment) =>
        environment.environmentId === project.environmentId &&
        environment.entry.enabled &&
        environment.connection.phase === "connected",
    );
  const connected = candidates.filter(isConnected);
  const project =
    selectedProject === null
      ? origin && connected.includes(origin)
        ? origin
        : connected[0]
      : candidates.find((candidate) => projectKey(candidate) === selectedProject);
  const dispatchKey = project ? JSON.stringify([issueKey(row), projectKey(project)]) : null;
  const unavailable = selectedProject !== null && (!project || !isConnected(project));
  const url = tvExternalUrl(issue.url);
  const hostSelectId = useId();
  const options = connected.map((candidate) => ({
    value: projectKey(candidate),
    label: `${environments.find((entry) => entry.environmentId === candidate.environmentId)?.label ?? candidate.environmentId} · ${candidate.title}`,
  }));
  if (selectedProject !== null && unavailable) {
    const name = project
      ? `${environments.find((entry) => entry.environmentId === project.environmentId)?.label ?? project.environmentId} · ${project.title}`
      : "";
    options.push({
      value: selectedProject,
      label: name ? gt("{name} (unavailable)", { name }) : gt("Selected project unavailable"),
    });
  }
  const hostSelector = (
    <div className="grid min-w-0 gap-1 text-tv-small">
      <label htmlFor={hostSelectId} id={`${hostSelectId}-label`}>
        <T>Execution host and project</T>
      </label>
      <TvSelect
        id={hostSelectId}
        labelledBy={`${hostSelectId}-label`}
        value={selectedProject ?? (project ? projectKey(project) : null)}
        placeholder={gt("No connected project for this issue")}
        disabled={connected.length === 0}
        options={options}
        onValueChange={onSelectProject}
      />
    </div>
  );

  return (
    <div className="flex min-h-0 flex-col gap-3 overflow-y-auto">
      <TvCard className="flex min-h-40 flex-1 flex-col gap-2.5 overflow-y-auto overscroll-contain">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="font-mono text-tv-small text-(--silk-violet)">
            {row.displayKey} · {row.projectTitle}
          </p>
          {url ? (
            <a
              className={`${TV_ACTION} min-h-9 text-tv-small`}
              href={url}
              target="_blank"
              rel="noreferrer"
            >
              <T>Open in tracker</T>
            </a>
          ) : null}
        </div>
        <h2 className="text-tv-title font-semibold">{issue.title}</h2>
        <div className="flex flex-wrap items-center gap-2 text-tv-small">
          <span className="rounded-full bg-(--silk-surface-selected) px-3 py-1">
            {issue.state.name}
          </span>
          {issue.labels.map((label) => (
            <span
              key={label.name}
              className="rounded-full border border-(--silk-glass-border) px-3 py-1"
            >
              {label.name}
            </span>
          ))}
        </div>
        <dl className="flex flex-wrap gap-x-5 gap-y-1 text-tv-small">
          <div>
            <dt className={TV_MUTED}>
              <T>Author</T>
            </dt>
            <dd>{issue.author?.name ?? issue.author?.login ?? "–"}</dd>
          </div>
          <div>
            <dt className={TV_MUTED}>
              <T>Assignees</T>
            </dt>
            <dd>{issue.assignees.map((actor) => actor.name ?? actor.login).join(", ") || "–"}</dd>
          </div>
          <div>
            <dt className={TV_MUTED}>
              <T>Comments</T>
            </dt>
            <dd>{issue.commentCount}</dd>
          </div>
        </dl>
        <div className="flex min-h-16 flex-1 flex-col border-t border-(--silk-soft-edge) pt-2">
          <h3 className="mb-1 font-semibold">
            <T>Issue description</T>
          </h3>
          {detail.data ? (
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
              <TvIssueMarkdown text={detail.data.body || gt("No description was provided.")} />
            </div>
          ) : (
            <TvEmpty pending={detail.isPending} retry={detail.refresh}>
              {detail.error ?? gt("Issue details are unavailable.")}
            </TvEmpty>
          )}
        </div>
      </TvCard>
      <TvCard className="shrink-0 space-y-3 border-(--silk-selection-edge) bg-(image:--silk-picker-sidebar-bg) silk-hairline-top">
        <header className="flex items-center gap-2">
          <BotIcon className="size-6 text-(--silk-rose)" aria-hidden="true" />
          <h2 className="text-tv-title font-semibold">
            <T>Dispatch this issue to an agent</T>
          </h2>
        </header>
        {project && dispatchKey !== null ? (
          <TvIssueDispatch
            key={dispatchKey}
            project={project}
            issue={row}
            description={detail.data?.body}
            hostSelector={hostSelector}
            connected={!unavailable}
            pending={dispatches[dispatchKey]}
            onPending={(next) => setDispatch(dispatchKey, next)}
          />
        ) : (
          hostSelector
        )}
      </TvCard>
    </div>
  );
}

function TvIssueDispatch({
  project,
  issue,
  description,
  hostSelector,
  connected,
  pending,
  onPending,
}: {
  project: EnvironmentProject;
  issue: TvIssueRow;
  description: string | undefined;
  hostSelector: ReactNode;
  connected: boolean;
  pending: PendingDispatch | undefined;
  onPending: (next: PendingDispatch | null) => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const environmentId = project.environmentId;
  const host = useEnvironment(environmentId);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const providers = useEnvironmentProviders().get(environmentId) ?? [];
  const config = host?.serverConfig;
  const serverSettings = config?.settings ?? DEFAULT_SERVER_SETTINGS;
  const projectFile = useT3ProjectFileState(environmentId, project.workspaceRoot);
  const { settings } = resolveProjectSettings(
    serverSettings,
    project.id,
    project,
    projectFile.file,
  );
  const [worktree, setWorktree] = useState(false);
  const [selection, setSelection] = useState<ModelSelection | null>(null);
  const [picker, setPicker] = useState(false);
  const [instruction, setInstruction] = useState("");
  const [approving, setApproving] = useState(false);
  const [approvalError, setApprovalError] = useState<string | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const busy = approving || pending?.phase === "starting" || pending?.phase === "linking";
  const created = pending?.phase === "linking" || pending?.phase === "link-failed";
  const error =
    pending?.phase === "start-failed"
      ? gt("The host could not start this issue. Check the project, model and connection.")
      : pending?.phase === "link-failed"
        ? gt(
            "The thread was created, but the issue was not linked. You can retry without starting another thread.",
          )
        : approvalError;
  const checkout = useEnvironmentQuery(
    vcsEnvironment.status({ environmentId, input: { cwd: project.workspaceRoot } }),
  );
  const start = useOrchestrationCommand(threadEnvironment.startTurn);
  const link = useOrchestrationCommand(threadEnvironment.linkIssue);
  const model =
    selection ??
    settings.defaultModelSelection ??
    resolveProjectDefaultProviderModelSelection(providers, serverSettings, project.id);
  const provider = providers.find((entry) => entry.instanceId === model?.instanceId);
  const option = provider?.models.find((entry) => entry.slug === model?.model);
  const reasoning = option?.capabilities?.optionDescriptors?.find(isReasoningSelect);
  const effort = reasoning?.options.find(
    (value) => value.id === getDescriptorStringValue(reasoning, model),
  )?.label;
  const baseBranch = checkout.data?.refName;
  const canStart =
    connected &&
    canOperate &&
    !!config &&
    projectFile.status !== "loading" &&
    description !== undefined &&
    !!option &&
    !!provider &&
    tvProviderReady(provider) &&
    (!worktree || !!baseBranch);
  const canDispatch = pending ? connected && canOperate : canStart;
  const openThread = (threadId: ThreadId) =>
    navigate({ to: "/tv/$environmentId/$threadId", params: { environmentId, threadId } });

  async function linkThread(input: StartThreadTurnInput) {
    onPending({ input, phase: "linking" });
    const result = await link({
      environmentId,
      input: {
        threadId: input.threadId,
        projectId: project.id,
        tracker: issue.tracker,
        host: issue.host,
        scope: issue.scope,
        key: issue.key,
        url: issue.url,
        displayKey: issue.displayKey,
        title: issue.title,
        source: "manual",
      },
    });
    if (result._tag === "Success") {
      onPending(null);
      if (panel.current) await openThread(input.threadId);
    } else {
      onPending({ input, phase: "link-failed" });
    }
  }

  async function launchThread(input: StartThreadTurnInput) {
    onPending({ input, phase: "starting" });
    const result = await start({ environmentId, input });
    if (result._tag === "Success") await linkThread(input);
    else onPending({ input, phase: "start-failed" });
  }

  async function dispatch() {
    if (busy || !canDispatch) return;
    if (pending) {
      if (created) await linkThread(pending.input);
      else await launchThread(pending.input);
      return;
    }
    if (!canStart || !model) return;
    setApprovalError(null);
    if (worktree && baseBranch) {
      setApproving(true);
      const approval = await ensureWorktreeLayoutApproved({
        environmentId,
        projectId: project.id,
        projectTitle: project.title,
      });
      setApproving(false);
      if (approval.status !== "proceed" || !panel.current) {
        if (approval.status === "blocked") setApprovalError(approval.message);
        return;
      }
    }
    const text = [
      `Work on ${issue.displayKey}: ${issue.title}`,
      issue.url,
      description?.trim() ? `Issue description:\n${description.trim()}` : "",
      instruction.trim() ? `Additional instructions:\n${instruction.trim()}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    await launchThread({
      // A lost reply may already have committed the launch and its initial message.
      commandId: CommandId.make(randomUUID()),
      threadId: newThreadId(),
      message: { messageId: newMessageId(), role: "user", text, attachments: [] },
      modelSelection: model,
      runtimeMode: settings.defaultRuntimeMode,
      interactionMode: DEFAULT_INTERACTION_MODE,
      bootstrap: {
        createThread: {
          projectId: project.id,
          title: `${issue.displayKey}: ${issue.title}`,
          modelSelection: model,
          runtimeMode: settings.defaultRuntimeMode,
          interactionMode: DEFAULT_INTERACTION_MODE,
          branch: null,
          worktreePath: null,
          createdAt: new Date().toISOString(),
        },
        ...(worktree && baseBranch
          ? {
              prepareWorktree: {
                projectCwd: project.workspaceRoot,
                baseBranch,
                requireWorktree: true,
                startFromOrigin: settings.newWorktreesStartFromOrigin,
              },
              runSetupScript: true,
            }
          : {}),
      },
    });
  }

  return (
    <div ref={panel} className="grid gap-3">
      <div className="grid items-end gap-2 xl:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]">
        {hostSelector}
        <fieldset disabled={busy || !!pending} className="min-w-0 space-y-1 text-tv-small">
          <legend>
            <T>Workspace</T>
          </legend>
          <div className="flex flex-wrap gap-1">
            <TvButton compact aria-pressed={!worktree} onClick={() => setWorktree(false)}>
              <T>Current directory</T>
            </TvButton>
            <TvButton compact aria-pressed={worktree} onClick={() => setWorktree(true)}>
              <T>New worktree</T>
            </TvButton>
          </div>
        </fieldset>
        <TvButton
          compact
          className="min-w-0 justify-start"
          disabled={busy || !!pending || !providers.length}
          onClick={() => setPicker(true)}
        >
          <span className="truncate">
            {[provider?.displayName ?? provider?.driver, option?.name, effort]
              .filter(Boolean)
              .join(" · ") || gt("Choose model and effort")}
          </span>
        </TvButton>
      </div>
      {worktree && !baseBranch && !checkout.isPending ? (
        <p className={TV_MUTED}>
          <T>A worktree needs a checked-out base branch.</T>
        </p>
      ) : null}
      {!canOperate ? (
        <p className={TV_MUTED}>
          <T>This connection cannot start agent threads.</T>
        </p>
      ) : null}
      <form
        className="flex flex-wrap gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void dispatch();
        }}
      >
        <input
          value={instruction}
          maxLength={4000}
          disabled={busy || !!pending}
          className={`${TV_FIELD} flex-1 min-h-10 py-1`}
          aria-label={gt("Additional instructions (optional)")}
          placeholder={gt("Additional instructions (optional)")}
          onChange={(event) => setInstruction(event.currentTarget.value)}
        />
        <TvButton silk compact type="submit" disabled={busy || !canDispatch}>
          <BotIcon className="size-5" aria-hidden="true" />
          {created ? (
            <T>Retry issue link</T>
          ) : pending ? (
            <T>Retry dispatch</T>
          ) : (
            <T>Dispatch and start a thread</T>
          )}
        </TvButton>
      </form>
      {error ? (
        <p role="alert" className="text-(--silk-rose)">
          {error}
        </p>
      ) : null}
      {created && pending && !busy ? (
        <div>
          <TvButton onClick={() => void openThread(pending.input.threadId)}>
            <T>Open thread</T>
          </TvButton>
        </div>
      ) : null}
      {picker ? (
        <TvModelPickerModal
          current={model}
          shell={null}
          providers={providers}
          onClose={() => setPicker(false)}
          onApply={async (next) => {
            setSelection(next);
            return true;
          }}
        />
      ) : null}
    </div>
  );
}
