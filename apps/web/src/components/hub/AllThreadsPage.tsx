import { useAtomValue } from "@effect/atom-react";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { isBotsProject, isBotThreadId } from "@t3tools/client-runtime/state/projects";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { effectiveSnoozed, threadWokeAt } from "@t3tools/client-runtime/state/thread-settled";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import { resolveThreadListRowStatus } from "@t3tools/client-runtime/state/thread-status";
import {
  THREAD_STATUS_GROUP_LABELS,
  THREAD_STATUS_GROUPS,
  threadStatusGroup,
  type ThreadStatusGroup,
} from "@t3tools/client-runtime/state/thread-status-groups";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { isElectron } from "../../env";
import { useNowMinute } from "../../hooks/useNowMinute";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { useQuietThreadShells, useServerConfigs } from "../../state/entities";
import { useEnvironmentIdentities } from "../../state/environments";
import { textDirection } from "../../textDirection";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useUiStateStore } from "../../uiStateStore";
import { useProjectLookups } from "../CommandPaletteLookups";
import { ProjectFavicon } from "../ProjectFavicon";
import { sidebarProviderEntriesAtom } from "../Sidebar";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";
import {
  RelativeTimeLabel,
  resolveSidebarThreadStatus,
  SidebarProviderStack,
  ThreadTopStatusLabel,
  type SidebarProviderEntry,
} from "../sidebar/SidebarThreadRow";
import { Button } from "../ui/button";
import { SidebarInset } from "../ui/sidebar";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { WorkspacePageHeader } from "../WorkspacePageHeader";

type Filter = "all" | ThreadStatusGroup;

const PAGE_SIZE = 100;
const EMPTY_PROVIDER_ENTRIES: ReadonlyMap<string, SidebarProviderEntry> = new Map();

const threadKeyOf = (thread: EnvironmentThreadShell) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

function AllThreadsRow({
  thread,
  lastVisitedAt,
  now,
  projectLookups,
  fallbackProjects,
  environmentLabel,
  providerEntryByInstanceId,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly lastVisitedAt: string | undefined;
  readonly now: string;
  readonly projectLookups: ReturnType<typeof useProjectLookups>;
  readonly fallbackProjects: ReadonlyArray<EnvironmentProject>;
  readonly environmentLabel: string | null;
  readonly providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>;
}) {
  const gt = useGT();
  const projectKey = `${thread.environmentId}:${thread.projectId}`;
  const project = projectLookups.projectByKey.get(projectKey) ?? null;
  const ref = parseScopedThreadKey(threadKeyOf(thread));
  const { status, topStatus } = resolveSidebarThreadStatus(
    thread,
    lastVisitedAt,
    threadWokeAt(thread, { now }),
    gt,
  );
  if (ref === null) return null;
  return (
    <li className="border-border border-b last:border-b-0 [contain-intrinsic-size:auto_3.75rem] [content-visibility:auto]">
      <Link
        to="/$environmentId/$threadId"
        params={buildThreadRouteParams(ref)}
        className="flex items-center gap-3 px-4 py-2.5 text-sm outline-hidden hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        {project ? (
          <ProjectFavicon
            project={project}
            fallbackProjects={fallbackProjects}
            className="size-5 shrink-0"
          />
        ) : (
          <span className="size-5 shrink-0" />
        )}
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate font-medium" dir={textDirection(thread.title)}>
            {thread.title}
          </span>
          <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground text-xs">
            {project ? (
              <span className="truncate" dir={textDirection(project.title)}>
                {project.title}
              </span>
            ) : null}
            {environmentLabel === null ? null : (
              <>
                {project ? <span aria-hidden>·</span> : null}
                <span className="truncate" dir={textDirection(environmentLabel)}>
                  {environmentLabel}
                </span>
              </>
            )}
          </span>
        </span>
        <span className="shrink-0">
          <SidebarProviderStack
            thread={thread}
            providerEntryByInstanceId={providerEntryByInstanceId}
          />
        </span>
        <span className="flex shrink-0 justify-end sm:w-32 text-muted-foreground text-xs tabular-nums">
          {topStatus ? (
            <ThreadTopStatusLabel topStatus={topStatus} status={status} thread={thread} />
          ) : (
            <RelativeTimeLabel timestamp={resolveThreadActivityTimestamp(thread)} />
          )}
        </span>
      </Link>
    </li>
  );
}

/** Every open thread across projects, machines and providers, filtered by what it needs. */
export function AllThreadsPage() {
  const gt = useGT();
  const m = useMessages();
  const [filter, setFilter] = useState<Filter>("all");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const now = useNowMinute();
  const shells = useQuietThreadShells();
  const serverConfigs = useServerConfigs();
  const projectLookups = useProjectLookups();
  const providerEntriesByEnvironment = useAtomValue(sidebarProviderEntriesAtom);
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const environments = useEnvironmentIdentities();
  const environmentLabelById = new Map(
    environments.map((environment) => [environment.environmentId, environment.label]),
  );

  const rows = shells
    .filter(
      (thread) =>
        !isBotThreadId(thread.id) &&
        thread.archivedAt === null &&
        thread.deletedAt === null &&
        thread.settledOverride !== "settled" &&
        !effectiveSnoozed(thread, { now }) &&
        isListedThreadLineage(thread.lineage),
    )
    .map((thread) => {
      const lastVisitedAt = resolveThreadLastVisitedAt(
        thread.lastVisitedAt,
        localLastVisitedAtById[threadKeyOf(thread)],
      );
      return {
        thread,
        lastVisitedAt,
        group: threadStatusGroup(resolveThreadListRowStatus({ ...thread, lastVisitedAt })),
        activityAt: Date.parse(resolveThreadActivityTimestamp(thread) ?? thread.createdAt),
      };
    })
    .sort(
      (left, right) =>
        THREAD_STATUS_GROUPS.indexOf(left.group) - THREAD_STATUS_GROUPS.indexOf(right.group) ||
        right.activityAt - left.activityAt,
    );
  const countOf = (group: ThreadStatusGroup) => rows.filter((row) => row.group === group).length;
  const shown = filter === "all" ? rows : rows.filter((row) => row.group === filter);
  const filters: ReadonlyArray<{ value: Filter; label: string; count: number }> = [
    { value: "all", label: gt({ context: "thread filter" })`All`, count: rows.length },
    ...THREAD_STATUS_GROUPS.map((group) => ({
      value: group,
      label: m(THREAD_STATUS_GROUP_LABELS[group]),
      count: countOf(group),
    })),
  ];

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <WorkspacePageHeader electron={isElectron}>
        <h1 className="truncate font-medium text-sm">
          <T>All threads</T>
        </h1>
      </WorkspacePageHeader>
      <div
        {...workspaceAreaProps("threads", 1, gt`All threads`)}
        className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both px-(--workspace-gutter) pb-8 outline-hidden"
      >
        <div className="mx-auto flex w-full max-w-4xl flex-col gap-4 pt-4">
          <div className="max-w-full overflow-x-auto">
            <ToggleGroup
              aria-label={gt`Filter threads by status`}
              value={[filter]}
              onValueChange={(next) => {
                const selected = filters.find(({ value }) => value === next[0]);
                if (!selected) return;
                setFilter(selected.value);
                setLimit(PAGE_SIZE);
              }}
            >
              {filters.map(({ value, label, count }) => (
                <ToggleGroupItem key={value} value={value}>
                  <span>{label}</span>
                  <span className="text-muted-foreground tabular-nums">{count}</span>
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </div>
          {shown.length === 0 ? (
            <p className="py-12 text-center text-muted-foreground text-sm">
              {filter === "all" ? <T>No open threads</T> : <T>No threads match this filter</T>}
            </p>
          ) : (
            <ul className="overflow-hidden rounded-xl border border-border bg-card">
              {shown.slice(0, limit).map(({ thread, lastVisitedAt }) => {
                const projectKey = `${thread.environmentId}:${thread.projectId}`;
                const fallbackProjects = (
                  projectLookups.projectIconFallbacksByKey.get(projectKey) ?? []
                ).filter(
                  (candidate) =>
                    !isBotsProject(
                      candidate,
                      serverConfigs.get(candidate.environmentId)?.botsWorkspaceRoot,
                    ),
                );
                return (
                  <AllThreadsRow
                    key={threadKeyOf(thread)}
                    thread={thread}
                    lastVisitedAt={lastVisitedAt}
                    now={now}
                    projectLookups={projectLookups}
                    fallbackProjects={fallbackProjects}
                    environmentLabel={
                      environments.length > 1
                        ? (environmentLabelById.get(thread.environmentId) ?? null)
                        : null
                    }
                    providerEntryByInstanceId={
                      providerEntriesByEnvironment.get(thread.environmentId) ??
                      EMPTY_PROVIDER_ENTRIES
                    }
                  />
                );
              })}
            </ul>
          )}
          {shown.length > limit ? (
            <div className="flex justify-center">
              <Button variant="outline" onClick={() => setLimit(limit + PAGE_SIZE)}>
                <T>Show more</T>
              </Button>
            </div>
          ) : null}
        </div>
      </div>
    </SidebarInset>
  );
}
