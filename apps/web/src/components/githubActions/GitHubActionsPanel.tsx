import { createEnvironmentRpcQueryAtomFamily } from "@t3tools/client-runtime/state/runtime";
import {
  GitHubActionsReadError,
  WS_METHODS,
  type EnvironmentId,
  type GitHubActionsReadJobLogInput,
  type GitHubActionsRun,
  type GitHubActionsRunFilter,
  type ProjectId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg, T, useGT, useMessages } from "gt-react";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useId, useState } from "react";

import type { ComposerThreadTarget } from "../../composerDraftStore";
import { connectionAtomRuntime } from "../../connection/runtime";
import { useLiveRefresh } from "../../hooks/useLiveRefresh";
import { useNowMinute } from "../../hooks/useNowMinute";
import type { MessageResolver } from "../../i18n/messages";
import { useEnvironmentQuery, type EnvironmentQueryView } from "../../state/query";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { GitHubActionsLogExcerpt } from "./GitHubActionsLogExcerpt";

const listRuns = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:github-actions:runs",
  tag: WS_METHODS.githubActionsListRuns,
  staleTimeMs: 15_000,
});

const listJobs = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:github-actions:jobs",
  tag: WS_METHODS.githubActionsListJobs,
  staleTimeMs: 15_000,
});

const readJobLog = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:github-actions:job-log",
  tag: WS_METHODS.githubActionsReadJobLog,
  idleTtlMs: 0,
});

type StatusFilter = GitHubActionsRunFilter | "all";
const STATUS_FILTERS = [
  ["all", msg("All statuses")],
  ["queued", msg("Queued")],
  ["in_progress", msg("In progress")],
  ["waiting", msg("Waiting")],
  ["success", msg("Succeeded")],
  ["failure", msg("Failed")],
  ["cancelled", msg("Cancelled")],
] as const satisfies ReadonlyArray<readonly [StatusFilter, string]>;

const STATUS_LABELS = new Map<string, string>([
  ...STATUS_FILTERS,
  ["completed", msg("Completed")],
  ["requested", msg("Requested")],
  ["pending", msg("Pending")],
  ["action_required", msg("Action required")],
  ["skipped", msg("Skipped")],
  ["timed_out", msg("Timed out")],
  ["neutral", msg("Neutral")],
  ["stale", msg("Stale")],
  ["startup_failure", msg("Startup failure")],
]);

function RunStatus(props: { status: string; conclusion: string | null }) {
  const messages = useMessages();
  const status = props.conclusion ?? props.status;
  const label = STATUS_LABELS.get(status);
  const color =
    status === "success"
      ? "bg-success"
      : status === "failure" || status === "timed_out" || status === "startup_failure"
        ? "bg-error"
        : status === "completed" || props.conclusion !== null
          ? "bg-muted-foreground/55"
          : "bg-warning";
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
      <span aria-hidden className={`size-1.5 rounded-full ${color}`} />
      {label === undefined ? status.replaceAll("_", " ") : messages(label)}
    </span>
  );
}

const READ_ERRORS = {
  unsupported: msg("GitHub Actions is unavailable for this project."),
  "sign-in": msg("Sign in to GitHub on this environment, then refresh."),
  access: msg(
    "GitHub could not provide access to these Actions results. Check repository access and Actions permissions.",
  ),
  "rate-limited": msg("GitHub's API rate limit was reached. Try again later."),
  request: msg("GitHub Actions could not be loaded. Try again."),
  "log-unavailable": msg(
    "GitHub returned no log for this job. It may have expired or be unavailable to this account.",
  ),
} satisfies Record<GitHubActionsReadError["reason"], string>;

const isActionsReadError = Schema.is(GitHubActionsReadError);

function readError(query: EnvironmentQueryView<unknown>, resolve: MessageResolver): string | null {
  return isActionsReadError(query.failure)
    ? resolve(READ_ERRORS[query.failure.reason])
    : query.error;
}

function Pagination(props: {
  page: number;
  nextPage: number | null;
  onPage: (page: number) => void;
}) {
  const gt = useGT();
  if (props.page === 1 && props.nextPage === null) return null;
  return (
    <div className="flex items-center justify-between gap-2 px-2 py-1.5">
      <Button
        variant="ghost"
        size="xs"
        disabled={props.page === 1}
        onClick={() => props.onPage(props.page - 1)}
      >
        <ArrowLeftIcon />
        <T>Previous</T>
      </Button>
      <span className="text-xs text-muted-foreground">{gt`Page ${{ n: props.page }}`}</span>
      <Button
        variant="ghost"
        size="xs"
        disabled={props.nextPage === null}
        onClick={() => {
          if (props.nextPage !== null) props.onPage(props.nextPage);
        }}
      >
        <T>Next</T>
        <ArrowRightIcon />
      </Button>
    </div>
  );
}

function RunRow(props: {
  run: GitHubActionsRun;
  nowMs: number;
  expanded: boolean;
  onToggle: () => void;
  children?: React.ReactNode;
}) {
  const gt = useGT();
  const id = useId();
  const messages = useMessages();
  const { run } = props;
  const commit = run.commit.slice(0, 7);
  const shaOrPullRequest =
    run.pullRequests.length === 0
      ? commit
      : run.pullRequests.map((number) => `#${number}`).join(", ");
  return (
    <li className="border-b border-border/60 last:border-b-0">
      <div className="flex min-w-0 items-center gap-1 pr-2">
        <button
          type="button"
          aria-expanded={props.expanded}
          aria-controls={props.expanded ? id : undefined}
          onClick={props.onToggle}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-2 py-2.5 text-left hover:bg-accent/60"
        >
          {props.expanded ? (
            <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          <span className="min-w-0 flex-1">
            <span className="flex items-baseline gap-1.5 text-sm">
              <span className="truncate font-medium">{run.name || gt`Workflow run`}</span>
              <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                #{run.number}
              </span>
            </span>
            <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
              {run.branch ? <span className="truncate">{run.branch}</span> : null}
              <span className="max-w-28 truncate">{shaOrPullRequest}</span>
              <time className="shrink-0" dateTime={run.createdAt}>
                {formatRelativeTimeLabel(run.createdAt, props.nowMs, messages)}
              </time>
              {run.attempt > 1 ? (
                <span className="shrink-0">{gt`Attempt ${{ n: run.attempt }}`}</span>
              ) : null}
            </span>
          </span>
          <RunStatus status={run.status} conclusion={run.conclusion} />
        </button>
        <Button
          variant="ghost"
          size="icon-xs"
          render={<a href={run.url} target="_blank" rel="noreferrer" />}
          aria-label={gt`Open workflow run on GitHub`}
        >
          <ExternalLinkIcon />
        </Button>
      </div>
      {props.expanded ? <div id={id}>{props.children}</div> : null}
    </li>
  );
}

function isActive(item: { status: string; conclusion: string | null }): boolean {
  return item.conclusion === null && item.status !== "completed";
}

function JobOutput(props: {
  readonly environmentId: EnvironmentId;
  readonly input: GitHubActionsReadJobLogInput;
  readonly draftTarget: ComposerThreadTarget;
  readonly jobUrl: string;
}) {
  const messages = useMessages();
  const log = useEnvironmentQuery(
    readJobLog({ environmentId: props.environmentId, input: props.input }),
    messages,
  );
  const error = readError(log, messages);
  if (error !== null) {
    return (
      <div className="flex flex-wrap items-center gap-2 px-2 py-1 text-xs text-muted-foreground">
        <p role="status">{error}</p>
        <Button variant="ghost" size="xs" onClick={log.refresh} disabled={log.isPending}>
          <T>Retry</T>
        </Button>
      </div>
    );
  }
  if (log.data === null) {
    return (
      <p role="status" className="p-2 text-xs text-muted-foreground">
        <T>Loading job output…</T>
      </p>
    );
  }
  return (
    <GitHubActionsLogExcerpt
      key={log.dataUpdatedAt}
      log={log.data}
      draftTarget={props.draftTarget}
      jobUrl={props.jobUrl}
    />
  );
}

export default function GitHubActionsPanel(props: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  repository: string;
  repositoryKey: string;
  branch: string | null;
  jobLogsSupported: boolean;
  draftTarget: ComposerThreadTarget;
}) {
  const gt = useGT();
  const messages = useMessages();
  const jobNamePrefix = useId();
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);
  const [scope, setScope] = useState<"branch" | "all">(props.branch ? "branch" : "all");
  const [status, setStatus] = useState<StatusFilter>("all");
  const [page, setPage] = useState(1);
  const [opened, setOpened] = useState<{
    runId: number;
    attempt: number;
    page: number;
    logJobId?: number;
  } | null>(null);
  const { environmentId, projectId, repositoryKey } = props;
  const branch = scope === "branch" ? props.branch : null;
  const runs = useEnvironmentQuery(
    listRuns({
      environmentId,
      input: {
        projectId,
        repositoryKey,
        ...(branch ? { branch } : {}),
        ...(status === "all" ? {} : { status }),
        page,
      },
    }),
    messages,
  );
  const run = runs.data?.runs.find(({ id }) => id === opened?.runId);
  const jobPage = run && opened?.attempt === run.attempt ? opened.page : 1;
  const jobs = useEnvironmentQuery(
    run
      ? listJobs({
          environmentId,
          input: { projectId, repositoryKey, runId: run.id, attempt: run.attempt, page: jobPage },
        })
      : null,
    messages,
  );
  const runsError = readError(runs, messages);
  const jobsError = readError(jobs, messages);
  const viewKey = JSON.stringify([environmentId, projectId, repositoryKey]);
  const refreshRuns = () => {
    if (runs.isPending) return false;
    runs.refresh();
  };
  const refreshJobs = () => {
    if (!run || jobs.isPending) return false;
    jobs.refresh();
  };
  useLiveRefresh(refreshRuns, {
    key: JSON.stringify([viewKey, branch, status, page]),
    enabled: runs.isSuccess && runs.data?.runs.some(isActive) === true,
    intervalMs: 30_000,
  });
  useLiveRefresh(refreshJobs, {
    key: JSON.stringify([viewKey, run?.id, run?.attempt, jobPage]),
    enabled:
      jobs.isSuccess &&
      run !== undefined &&
      (isActive(run) || jobs.data?.jobs.some(isActive) === true),
    intervalMs: 30_000,
  });

  const changePage = (nextPage: number) => {
    setPage(nextPage);
    setOpened(null);
  };
  const changeScope = (nextScope: "branch" | "all") => {
    setScope(nextScope);
    changePage(1);
  };

  return (
    <section aria-label={gt`GitHub Actions`} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-1.5 border-b border-border/60 px-3 py-2">
        <span className="min-w-24 flex-1 truncate text-sm font-medium">
          {runs.data?.repository ?? props.repository}
        </span>
        <Select
          value={scope}
          onValueChange={(value) => {
            if (value !== null) changeScope(value);
          }}
        >
          <SelectTrigger size="compact" variant="ghost" aria-label={gt`Branch scope`}>
            <SelectValue>{branch ? gt`Current branch` : gt`All branches`}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {props.branch ? (
              <SelectItem value="branch">
                <T>Current branch</T>
              </SelectItem>
            ) : null}
            <SelectItem value="all">
              <T>All branches</T>
            </SelectItem>
          </SelectPopup>
        </Select>
        <Select
          value={status}
          onValueChange={(value) => {
            if (value === null) return;
            setStatus(value);
            changePage(1);
          }}
        >
          <SelectTrigger size="compact" variant="ghost" aria-label={gt`Run status`}>
            <SelectValue>{messages(STATUS_LABELS.get(status) ?? msg("All statuses"))}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {STATUS_FILTERS.map(([value, label]) => (
              <SelectItem key={value} value={value}>
                {messages(label)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Refresh workflow runs`}
          disabled={runs.isPending && (run === undefined || jobs.isPending)}
          onClick={() => {
            refreshRuns();
            refreshJobs();
          }}
        >
          <RefreshCwIcon />
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2">
        {runsError !== null ? (
          <p role="status" className="p-3 text-sm text-muted-foreground">
            {runsError}
          </p>
        ) : null}
        {runs.data === null && runsError === null ? (
          <p role="status" className="p-3 text-sm text-muted-foreground">
            <T>Loading workflow runs…</T>
          </p>
        ) : null}
        {runs.data?.runs.length === 0 && runsError === null ? (
          <div className="space-y-1 p-3 text-sm text-muted-foreground">
            <p>
              <T>No workflow runs match these filters.</T>
            </p>
            {branch ? (
              <Button size="xs" variant="ghost" onClick={() => changeScope("all")}>
                <T>All branches</T>
              </Button>
            ) : null}
          </div>
        ) : null}
        {runs.data ? (
          <>
            <ul>
              {runs.data.runs.map((item) => (
                <RunRow
                  key={item.id}
                  run={item}
                  nowMs={nowMs}
                  expanded={run?.id === item.id}
                  onToggle={() =>
                    setOpened((current) =>
                      current?.runId === item.id
                        ? null
                        : {
                            runId: item.id,
                            attempt: item.attempt,
                            page: 1,
                          },
                    )
                  }
                >
                  {run?.id === item.id ? (
                    <div className="mb-2 ml-6 border-l border-border/70 pl-2">
                      {jobsError !== null ? (
                        <p role="status" className="p-2 text-xs text-muted-foreground">
                          {jobsError}
                        </p>
                      ) : null}
                      {jobs.data === null && jobsError === null ? (
                        <p role="status" className="p-2 text-xs text-muted-foreground">
                          <T>Loading jobs…</T>
                        </p>
                      ) : null}
                      {jobs.data?.jobs.length === 0 && jobsError === null ? (
                        <p className="p-2 text-xs text-muted-foreground">
                          {isActive(run) ? (
                            <T>Waiting for jobs</T>
                          ) : (
                            <T>No jobs for this attempt.</T>
                          )}
                        </p>
                      ) : null}
                      {jobs.data ? (
                        <>
                          <ul>
                            {jobs.data.jobs.map((job) => {
                              const jobNameId = `${jobNamePrefix}-${job.id}`;
                              const logOpen =
                                opened?.logJobId === job.id && opened.attempt === run.attempt;
                              const canReadLog =
                                props.jobLogsSupported &&
                                job.status === "completed" &&
                                job.conclusion !== "skipped";
                              return (
                                <li key={job.id} className="px-2 py-1.5 text-xs">
                                  <div className="flex items-center gap-2">
                                    <span id={jobNameId} className="min-w-0 flex-1 wrap-anywhere">
                                      {job.name}
                                    </span>
                                    <RunStatus status={job.status} conclusion={job.conclusion} />
                                    {canReadLog ? (
                                      <Button
                                        size="xs"
                                        variant="ghost"
                                        aria-expanded={logOpen}
                                        aria-describedby={jobNameId}
                                        onClick={() =>
                                          setOpened({
                                            runId: run.id,
                                            attempt: run.attempt,
                                            page: jobPage,
                                            ...(logOpen ? {} : { logJobId: job.id }),
                                          })
                                        }
                                      >
                                        {logOpen ? <T>Hide logs</T> : <T>View logs</T>}
                                      </Button>
                                    ) : null}
                                    {job.url ? (
                                      <Button
                                        size="icon-xs"
                                        variant="ghost"
                                        render={
                                          <a href={job.url} target="_blank" rel="noreferrer" />
                                        }
                                        aria-label={gt`Open job on GitHub`}
                                      >
                                        <ExternalLinkIcon />
                                      </Button>
                                    ) : null}
                                  </div>
                                  {canReadLog && logOpen ? (
                                    <div className="mt-1.5">
                                      <JobOutput
                                        environmentId={environmentId}
                                        input={{ projectId, repositoryKey, jobId: job.id }}
                                        draftTarget={props.draftTarget}
                                        jobUrl={job.url ?? run.url}
                                      />
                                    </div>
                                  ) : null}
                                </li>
                              );
                            })}
                          </ul>
                          <Pagination
                            page={jobPage}
                            nextPage={jobs.data.nextPage}
                            onPage={(nextPage) => {
                              setOpened({ runId: run.id, attempt: run.attempt, page: nextPage });
                            }}
                          />
                        </>
                      ) : null}
                    </div>
                  ) : null}
                </RunRow>
              ))}
            </ul>
            <Pagination page={page} nextPage={runs.data.nextPage} onPage={changePage} />
          </>
        ) : null}
      </div>
    </section>
  );
}
