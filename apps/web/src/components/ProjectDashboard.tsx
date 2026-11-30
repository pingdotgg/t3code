import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import type { DeploymentState, EnvironmentId, ProjectId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import {
  ArrowUpRightIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotIcon,
  CircleXIcon,
  HistoryIcon,
  RadioIcon,
  RocketIcon,
  SettingsIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";

import { isElectron } from "../env";
import { useClientSettings } from "../hooks/useSettings";
import type { SidebarProjectSnapshot } from "../sidebarProjectGrouping";
import { useDeploymentList } from "../state/deployments";
import {
  useAllEnvironmentShellsBootstrapped,
  useDelegatedUnderParent,
  useQuietThreadShells,
  useServerConfigs,
} from "../state/entities";
import { usePullRequestList } from "../state/pullRequests";
import { formatDateTimeTimestamp } from "../timestampFormat";
import type { SidebarThreadSummary } from "../types";
import { filterSidebarV2VisibleThreads, resolveSidebarRowStatus } from "./Sidebar.logic";
import { PullRequestChecksPopover } from "./pullRequest/PullRequestChecksPopover";
import { PullRequestGlyph } from "./pullRequest/pullRequestIcons";
import { PullRequestReviewDecisionGlyph } from "./pullRequest/pullRequestPresentation";
import { pullRequestPanelReference } from "./pullRequest/usePullRequestDetail";
import { useSettingsProjectGroups } from "./settings/useSettingsProjectGroups";
import { WorkspacePageContainer } from "./WorkspacePageContainer";
import { WorkspacePageHeader } from "./WorkspacePageHeader";
import { Button } from "./ui/button";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import { SidebarInset } from "./ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

type DashboardRow = {
  thread: SidebarThreadSummary;
  description: string;
  activity: string | null;
  state: string | null;
};

const INITIAL_THREAD_COUNT = 6;

export function ProjectDashboard({ projectKey }: { projectKey: string }) {
  const groups = useSettingsProjectGroups();
  const bootstrapped = useAllEnvironmentShellsBootstrapped();
  const group = groups.find((candidate) => candidate.projectKey === projectKey);

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden">
      <WorkspacePageHeader electron={isElectron} className="border-b border-border/60">
        <span className="min-w-0 flex-1 truncate text-sm font-medium">
          <T>Project overview</T>
        </span>
        {group ? (
          <div className="[-webkit-app-region:no-drag]">
            <Button
              variant="ghost-muted"
              size="sm"
              render={<Link to="/projects/$projectKey" params={{ projectKey }} />}
            >
              <SettingsIcon aria-hidden />
              <T>Project settings</T>
            </Button>
          </div>
        ) : null}
      </WorkspacePageHeader>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <WorkspacePageContainer width="wide" className="gap-8 sm:pt-9">
          {group ? (
            <ProjectActivity group={group} />
          ) : (
            <p className="text-sm text-muted-foreground" role="status">
              {bootstrapped ? <T>This project is no longer available.</T> : <T>Loading project…</T>}
            </p>
          )}
        </WorkspacePageContainer>
      </div>
    </SidebarInset>
  );
}

function ProjectActivity({ group }: { group: SidebarProjectSnapshot }) {
  const gt = useGT();
  const bootstrapped = useAllEnvironmentShellsBootstrapped();
  const threads = useQuietThreadShells();
  const delegatedUnderParent = useDelegatedUnderParent();
  const membersByKey = new Map(
    group.memberProjects.map((member) => [`${member.environmentId}:${member.id}`, member]),
  );
  const visibleThreads = filterSidebarV2VisibleThreads(
    threads,
    new Set(membersByKey.keys()),
    delegatedUnderParent,
  );
  const attentionLabels = {
    approval: gt("Approval needed"),
    input: gt("Input needed"),
    request: gt("Guest request"),
    failed: gt("Run failed"),
    limited: gt("Usage limit reached"),
  };
  const attention: DashboardRow[] = [];
  const active: DashboardRow[] = [];
  const recent: DashboardRow[] = [];

  const ordered = visibleThreads
    .map((thread) => ({ thread, activity: resolveThreadActivityTimestamp(thread) }))
    .sort(
      (a, b) =>
        Date.parse(b.activity ?? b.thread.createdAt) - Date.parse(a.activity ?? a.thread.createdAt),
    );

  for (const { thread, activity } of ordered) {
    const status = resolveSidebarRowStatus(thread);
    const member = membersByKey.get(`${thread.environmentId}:${thread.projectId}`);
    const checkout = membersByKey.size > 1 ? member?.workspaceRoot : null;
    const environment = membersByKey.size > 1 ? member?.environmentLabel : null;
    const description = [thread.branch, checkout, environment].filter(Boolean).join(" · ");
    if (
      status === "approval" ||
      status === "input" ||
      status === "request" ||
      status === "failed" ||
      status === "limited"
    ) {
      attention.push({ thread, activity, description, state: attentionLabels[status] });
    } else if (threadRuntimeIsActive(thread.runtime)) {
      const state =
        status === "preparing"
          ? gt("Preparing")
          : status === "waiting"
            ? gt("Waiting on a thread")
            : gt("Working");
      active.push({ thread, activity, description, state });
    } else {
      const state = thread.latestRun?.status === "completed" ? gt("Run completed") : null;
      recent.push({ thread, activity, description, state });
    }
  }

  const subtitle =
    membersByKey.size === 1
      ? group.workspaceRoot
      : gt("{count} linked checkouts", { count: membersByKey.size });
  return (
    <>
      <div className="space-y-2">
        <h1 className="text-2xl font-semibold tracking-tight break-words sm:text-3xl">
          {group.displayName}
        </h1>
        <Tooltip>
          <TooltipTrigger render={<p className="truncate text-sm text-muted-foreground" />}>
            {subtitle}
          </TooltipTrigger>
          <TooltipPopup side="top">{subtitle}</TooltipPopup>
        </Tooltip>
      </div>
      {!bootstrapped && visibleThreads.length === 0 ? (
        <p role="status" className="text-sm text-muted-foreground">
          <T>Loading threads…</T>
        </p>
      ) : (
        <div className="grid items-start gap-6 lg:grid-cols-2">
          <div className="grid gap-6">
            <DashboardSection
              title={gt("Needs attention")}
              emptyText={gt("No threads need your attention.")}
              icon={CircleAlertIcon}
              rows={attention}
            />
            <DashboardSection
              title={gt("In progress")}
              emptyText={gt("No agents are working in this project.")}
              icon={RadioIcon}
              rows={active}
            />
          </div>
          <div className="grid gap-6">
            <DashboardSection
              title={gt("Recent threads")}
              emptyText={gt("No recent threads to review.")}
              icon={HistoryIcon}
              rows={recent}
            />
            <DashboardPullRequests group={group} />
            <DashboardDeployments group={group} />
          </div>
        </div>
      )}
    </>
  );
}

function DashboardSection({
  title,
  emptyText,
  icon: Icon,
  rows,
}: {
  title: string;
  emptyText: string;
  icon: typeof HistoryIcon;
  rows: readonly DashboardRow[];
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [expanded, setExpanded] = useState(false);
  const visibleRows = expanded ? rows : rows.slice(0, INITIAL_THREAD_COUNT);

  return (
    <section className="min-w-0 overflow-hidden rounded-xl border border-border/70 bg-card">
      <h2 className="flex items-center gap-2 px-4 py-3.5 text-sm font-medium">
        <Icon aria-hidden className="size-4 text-muted-foreground" />
        {title}
        <span className="ml-auto text-xs text-muted-foreground tabular-nums">{rows.length}</span>
      </h2>
      {rows.length === 0 ? (
        <p className="border-t border-border/60 px-4 py-4 text-sm text-muted-foreground">
          {emptyText}
        </p>
      ) : (
        <ul className="divide-y divide-border/60 border-t border-border/60">
          {visibleRows.map(({ thread, state, description, activity }) => (
            <li key={`${thread.environmentId}:${thread.id}`}>
              <Link
                to="/$environmentId/$threadId"
                params={{ environmentId: thread.environmentId, threadId: thread.id }}
                className="flex items-center gap-3 px-4 py-3 hover:bg-muted/55 focus-visible:bg-muted/55 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
              >
                <div className="min-w-0 flex-1">
                  <Tooltip>
                    <TooltipTrigger render={<div className="truncate text-sm font-medium" />}>
                      {thread.title}
                    </TooltipTrigger>
                    <TooltipPopup side="top">{thread.title}</TooltipPopup>
                  </Tooltip>
                  {description ? (
                    <Tooltip>
                      <TooltipTrigger
                        render={<div className="truncate text-xs text-muted-foreground" />}
                      >
                        {description}
                      </TooltipTrigger>
                      <TooltipPopup side="top">{description}</TooltipPopup>
                    </Tooltip>
                  ) : null}
                </div>
                <div className="shrink-0 text-end text-xs text-muted-foreground">
                  {state ? <div className="font-medium text-foreground/85">{state}</div> : null}
                  {activity ? (
                    <time dateTime={activity}>
                      {formatDateTimeTimestamp(activity, timestampFormat)}
                    </time>
                  ) : null}
                </div>
                <ArrowUpRightIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              </Link>
            </li>
          ))}
        </ul>
      )}
      {rows.length > INITIAL_THREAD_COUNT ? (
        <div className="border-t border-border/60 px-2 py-1.5">
          <Button
            variant="ghost-muted"
            size="sm"
            onClick={() => setExpanded(!expanded)}
            aria-expanded={expanded}
          >
            {expanded ? (
              <T>Show fewer threads</T>
            ) : (
              gt("Show all {count} threads", { count: rows.length })
            )}
          </Button>
        </div>
      ) : null}
    </section>
  );
}

const PULL_REQUEST_LIMIT = 10;

function DashboardPullRequests({ group }: { group: SidebarProjectSnapshot }) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [expanded, setExpanded] = useState(false);
  const projectIdsByEnvironment = new Map<EnvironmentId, ProjectId[]>();
  for (const member of group.memberProjects) {
    const projectIds = projectIdsByEnvironment.get(member.environmentId) ?? [];
    projectIds.push(member.id);
    projectIdsByEnvironment.set(member.environmentId, projectIds);
  }
  const targets = [...projectIdsByEnvironment].map(([environmentId, projectIds]) => ({
    environmentId,
    input: {
      state: "open" as const,
      projectIds,
      limit: PULL_REQUEST_LIMIT,
    },
  }));
  const pullRequests = usePullRequestList(targets);
  const entries = pullRequests.data?.entries ?? [];
  const visibleRows = expanded ? entries : entries.slice(0, INITIAL_THREAD_COUNT);

  return (
    <section className="min-w-0 overflow-hidden rounded-xl border border-border/70 bg-card">
      <h2 className="flex items-center gap-2 px-4 py-3.5 text-sm font-medium">
        <PullRequestGlyph.pullRequest aria-hidden className="size-4 text-muted-foreground" />
        {gt("Open pull requests")}
        <span className="ml-auto text-xs text-muted-foreground tabular-nums">{entries.length}</span>
      </h2>
      {pullRequests.isPending && pullRequests.data === null ? (
        <p
          role="status"
          className="border-t border-border/60 px-4 py-4 text-sm text-muted-foreground"
        >
          <T>Loading pull requests…</T>
        </p>
      ) : pullRequests.error !== null && pullRequests.data === null ? (
        <div className="flex items-center justify-between gap-3 border-t border-border/60 px-4 py-4">
          <p className="text-sm text-muted-foreground">
            <T>Couldn't load pull requests.</T>
          </p>
          <Button variant="outline" size="sm" onClick={() => pullRequests.retry()}>
            <T>Retry</T>
          </Button>
        </div>
      ) : entries.length === 0 ? (
        <p className="border-t border-border/60 px-4 py-4 text-sm text-muted-foreground">
          <T>No open pull requests.</T>
        </p>
      ) : (
        <ul className="divide-y divide-border/60 border-t border-border/60">
          {visibleRows.map((entry) => (
            <li key={`${entry.environmentId}:${entry.projectId}:${entry.number}`}>
              <a
                href={entry.url}
                target="_blank"
                rel="noreferrer"
                className="flex items-center gap-3 px-4 py-3 hover:bg-muted/55 focus-visible:bg-muted/55 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
              >
                <div className="min-w-0 flex-1">
                  <Tooltip>
                    <TooltipTrigger render={<div className="truncate text-sm font-medium" />}>
                      #{entry.number} {entry.title}
                    </TooltipTrigger>
                    <TooltipPopup side="top">
                      #{entry.number} {entry.title}
                    </TooltipPopup>
                  </Tooltip>
                  <Tooltip>
                    <TooltipTrigger
                      render={<div className="truncate text-xs text-muted-foreground" />}
                    >
                      {entry.repository} · {entry.headBranch} → {entry.baseBranch}
                    </TooltipTrigger>
                    <TooltipPopup side="top">
                      {entry.repository} · {entry.headBranch} → {entry.baseBranch}
                    </TooltipPopup>
                  </Tooltip>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {entry.checksState === undefined ? null : (
                    <PullRequestChecksPopover
                      checksState={entry.checksState}
                      environmentId={entry.environmentId}
                      reference={{
                        ...pullRequestPanelReference({
                          ...entry,
                          host: entry.host.toLowerCase(),
                        }),
                        allowStale: false,
                      }}
                    />
                  )}
                  {entry.reviewDecision === undefined ? null : (
                    <PullRequestReviewDecisionGlyph decision={entry.reviewDecision} />
                  )}
                </div>
                <div className="shrink-0 text-end text-xs text-muted-foreground">
                  <time dateTime={entry.updatedAt}>
                    {formatDateTimeTimestamp(entry.updatedAt, timestampFormat)}
                  </time>
                </div>
                <ArrowUpRightIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              </a>
            </li>
          ))}
        </ul>
      )}
      {entries.length > INITIAL_THREAD_COUNT ? (
        <div className="border-t border-border/60 px-2 py-1.5">
          <Button
            variant="ghost-muted"
            size="sm"
            onClick={() => setExpanded(!expanded)}
            aria-expanded={expanded}
          >
            {expanded ? (
              <T>Show fewer pull requests</T>
            ) : (
              gt("Show all {count} pull requests", { count: entries.length })
            )}
          </Button>
        </div>
      ) : null}
    </section>
  );
}

const DEPLOYMENT_LIMIT = 10;

const DEPLOYMENT_STATE_PRESENTATION = {
  pending: {
    Icon: CircleDotIcon,
    toneClassName: "text-amber-600 dark:text-amber-400/90",
  },
  in_progress: {
    Icon: CircleDotIcon,
    toneClassName: "text-amber-600 dark:text-amber-400/90",
  },
  success: {
    Icon: CircleCheckIcon,
    toneClassName: "text-emerald-600 dark:text-emerald-300/90",
  },
  failure: {
    Icon: CircleXIcon,
    toneClassName: "text-destructive",
  },
  inactive: {
    Icon: CircleDashedIcon,
    toneClassName: "text-muted-foreground/70",
  },
} as const satisfies Record<
  DeploymentState,
  { Icon: typeof CircleCheckIcon; toneClassName: string }
>;

function deploymentStateLabel(state: DeploymentState, gt: ReturnType<typeof useGT>): string {
  switch (state) {
    case "pending":
      return gt("Pending");
    case "in_progress":
      return gt("In progress");
    case "success":
      return gt("Successful");
    case "failure":
      return gt("Failed");
    case "inactive":
      return gt("Inactive");
  }
}

function DashboardDeployments({ group }: { group: SidebarProjectSnapshot }) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const configs = useServerConfigs();
  const [expanded, setExpanded] = useState(false);
  const projectIdsByEnvironment = new Map<EnvironmentId, ProjectId[]>();
  for (const member of group.memberProjects) {
    const projectIds = projectIdsByEnvironment.get(member.environmentId) ?? [];
    projectIds.push(member.id);
    projectIdsByEnvironment.set(member.environmentId, projectIds);
  }
  // Older servers answer no deployments listing; the section stays hidden there.
  const targets = [...projectIdsByEnvironment]
    .filter(
      ([environmentId]) =>
        configs.get(environmentId)?.environment.capabilities.deployments === true,
    )
    .map(([environmentId, projectIds]) => ({
      environmentId,
      input: { projectIds, limit: DEPLOYMENT_LIMIT },
    }));
  const deployments = useDeploymentList(targets);
  if (targets.length === 0) return null;
  const entries = deployments.answers
    .flatMap(([, result]) => result.entries)
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  const visibleRows = expanded ? entries : entries.slice(0, INITIAL_THREAD_COUNT);

  return (
    <section className="min-w-0 overflow-hidden rounded-xl border border-border/70 bg-card">
      <h2 className="flex items-center gap-2 px-4 py-3.5 text-sm font-medium">
        <RocketIcon aria-hidden className="size-4 text-muted-foreground" />
        {gt("Recent deployments")}
        <span className="ml-auto text-xs text-muted-foreground tabular-nums">{entries.length}</span>
      </h2>
      {deployments.isPending && deployments.answers.length === 0 ? (
        <p
          role="status"
          className="border-t border-border/60 px-4 py-4 text-sm text-muted-foreground"
        >
          <T>Loading deployments…</T>
        </p>
      ) : deployments.error !== null && deployments.answers.length === 0 ? (
        <div className="flex items-center justify-between gap-3 border-t border-border/60 px-4 py-4">
          <p className="text-sm text-muted-foreground">
            <T>Couldn't load deployments.</T>
          </p>
          <Button variant="outline" size="sm" onClick={() => deployments.retry()}>
            <T>Retry</T>
          </Button>
        </div>
      ) : entries.length === 0 ? (
        <p className="border-t border-border/60 px-4 py-4 text-sm text-muted-foreground">
          <T>No recent deployments.</T>
        </p>
      ) : (
        <ul className="divide-y divide-border/60 border-t border-border/60">
          {visibleRows.map((entry) => {
            const state = DEPLOYMENT_STATE_PRESENTATION[entry.state];
            const label = deploymentStateLabel(entry.state, gt);
            const source = `${entry.repository} · ${entry.ref ?? entry.sha.slice(0, 7)}`;
            return (
              <li key={`${entry.projectId}:${entry.id}`}>
                <a
                  href={entry.url}
                  target="_blank"
                  rel="noreferrer"
                  className="flex items-center gap-3 px-4 py-3 hover:bg-muted/55 focus-visible:bg-muted/55 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                >
                  <div className="min-w-0 flex-1">
                    <Tooltip>
                      <TooltipTrigger render={<div className="truncate text-sm font-medium" />}>
                        {entry.environment}
                      </TooltipTrigger>
                      <TooltipPopup side="top">{entry.environment}</TooltipPopup>
                    </Tooltip>
                    <Tooltip>
                      <TooltipTrigger
                        render={<div className="truncate text-xs text-muted-foreground" />}
                      >
                        {source}
                      </TooltipTrigger>
                      <TooltipPopup side="top">{source}</TooltipPopup>
                    </Tooltip>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <SharedTooltipTrigger
                      render={<span className="inline-flex shrink-0" />}
                      label={label}
                    >
                      <state.Icon aria-hidden className={cn("size-3.5", state.toneClassName)} />
                      <span className="sr-only">{label}</span>
                    </SharedTooltipTrigger>
                  </div>
                  <div className="shrink-0 text-end text-xs text-muted-foreground">
                    <time dateTime={entry.updatedAt}>
                      {formatDateTimeTimestamp(entry.updatedAt, timestampFormat)}
                    </time>
                  </div>
                  <ArrowUpRightIcon
                    aria-hidden
                    className="size-3.5 shrink-0 text-muted-foreground"
                  />
                </a>
              </li>
            );
          })}
        </ul>
      )}
      {entries.length > INITIAL_THREAD_COUNT ? (
        <div className="border-t border-border/60 px-2 py-1.5">
          <Button
            variant="ghost-muted"
            size="sm"
            onClick={() => setExpanded(!expanded)}
            aria-expanded={expanded}
          >
            {expanded ? (
              <T>Show fewer deployments</T>
            ) : (
              gt("Show all {count} deployments", { count: entries.length })
            )}
          </Button>
        </div>
      ) : null}
    </section>
  );
}
