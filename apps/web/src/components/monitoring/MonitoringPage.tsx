import {
  monitoringOperationRetry,
  monitoringRefreshTimedOut,
} from "@t3tools/client-runtime/monitoring/atoms";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { type MonitoringDay, type MonitoringThreadKind } from "@t3tools/contracts";
import {
  NO_MODEL,
  breakdownByKind,
  breakdownByModel,
  breakdownByProject,
  chatFailures,
  dailyTrend,
  failureRetry,
  filterGroups,
  fixChatDatesByCode,
  missingEnvironments,
  monitoringChatKey,
  monitoringFacets,
  monitoringWindow,
  phaseTotals,
  projectKey,
  rankFindings,
  sumTimeBuckets,
  totalsOf,
  unanalyzedCounts,
  unreadableEnvironmentText,
  type MonitoringChat,
  type MonitoringChatOrder,
  type MonitoringChatsRequest,
  type MonitoringFilters as ChatFilters,
  type MonitoringOverviewView,
  type MonitoringRetry,
  type MonitoringWindow,
  type MissingEnvironments,
} from "@t3tools/client-runtime/monitoring";
import { formatDuration } from "@t3tools/shared/orchestrationTiming";
import { formatPercent, formatUsd } from "@t3tools/shared/usageFormat";
import { CircleAlertIcon, XIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { isElectron } from "../../env";
import { cn } from "../../lib/utils";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { useProjects } from "../../state/entities";
import {
  refreshMonitoring,
  refreshMonitoringThread,
  useMonitoringRefresh,
  useMonitoringChats,
  useMonitoringFixChats,
  useMonitoringOverview,
} from "../../state/monitoring";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { Skeleton } from "../ui/skeleton";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { MetricStrip } from "../MetricStrip";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import {
  MissingEnvironmentNotes,
  MONITORING_PAGE_SIZE,
  MonitoringChatList,
  RetryButton,
} from "./MonitoringChatList";
import { MonitoringFindingRanking } from "./MonitoringFindings";
import { MonitoringFixChatsSection } from "./MonitoringFixChatsSection";
import {
  CollapsibleMonitoringSection,
  MonitoringAnalysisNotes,
  MonitoringEnvironmentNotices,
  MonitoringRefreshButton,
  MonitoringSection,
} from "./MonitoringSection";
import { MonitoringBreakdownTable, MonitoringPhaseTable } from "./MonitoringTables";
import { MonitoringThreadDeepDive } from "./MonitoringThreadDetail";
import { MonitoringTimeBar } from "./MonitoringTimeBar";
import { MonitoringTrendChart } from "./MonitoringTrendChart";
import {
  NO_FILTERS,
  filtersOf,
  hasActiveFilters,
  openChatOf,
  openChatSearch,
  overviewSearchFor,
  periodDaysOf,
  type MonitoringPeriodDays,
  type TriageFilters,
} from "./monitoringSearch.logic";
import { KIND_LABEL } from "@t3tools/client-runtime/monitoring-text";
import { msg, t, tn } from "~/i18n";

const WINDOW_OPTIONS = [
  { days: 7, label: msg("7 days") },
  { days: 30, label: msg("30 days") },
  { days: 90, label: msg("90 days") },
] as const;

const ALL = "all";
const MODEL_PREFIX = "model:";

const FIRST_PAGE: MonitoringChatOrder = {
  sort: "settledAt",
  direction: "desc",
  limit: MONITORING_PAGE_SIZE,
};

const OUTLIERS = [
  {
    label: msg("Slowest"),
    sort: "lifetimeMs",
    score: (chat: MonitoringChat) => chat.summary.lifetimeMs,
    value: (chat: MonitoringChat) => formatDuration(chat.summary.lifetimeMs),
  },
  {
    label: msg("Most expensive"),
    sort: "costUsd",
    score: (chat: MonitoringChat) => chat.summary.costUsd,
    value: (chat: MonitoringChat) => formatUsd(chat.summary.costUsd),
  },
  {
    label: msg("Most failures"),
    sort: "failures",
    score: (chat: MonitoringChat) => chatFailures(chat.summary),
    value: (chat: MonitoringChat) => String(chatFailures(chat.summary)),
  },
] as const;
const OUTLIER_COUNT = 3;

/** The chat lists the overview shows: the paged list and the three outlier lists. */
function chatRequests(
  period: MonitoringWindow,
  filters: TriageFilters,
  listOrder: MonitoringChatOrder,
) {
  const scope = {
    window: { since: period.since, until: period.until },
    filters: {
      projectKey: filters.project,
      kind: filters.kind,
      model: filters.model,
    } satisfies ChatFilters,
  };
  return {
    scope,
    list: {
      ...scope,
      filters: { ...scope.filters, findingCode: filters.finding },
      order: listOrder,
      pageSize: MONITORING_PAGE_SIZE,
    } satisfies MonitoringChatsRequest,
    outliers: OUTLIERS.map((outlier): MonitoringChatsRequest => ({
      ...scope,
      order: { sort: outlier.sort, direction: "desc", limit: OUTLIER_COUNT },
      pageSize: OUTLIER_COUNT,
    })),
  };
}

export function MonitoringPage() {
  const search = useSearch({ from: "/_chat/monitoring" });
  const navigate = useNavigate();
  const days = periodDaysOf(search);
  const filters = filtersOf(search);
  // The clock is read once per choice: a new value on every render would change the query key.
  const [now, setNow] = useState(() => Date.now());
  const [listOrder, setListOrder] = useState(FIRST_PAGE);
  const period = monitoringWindow(days, now);
  const overviewInput = { days: period.days, until: period.until };
  const { view: overview, days: overviewDays, retained } = useMonitoringOverview(overviewInput);
  const requests = chatRequests(period, filters, listOrder);
  const projects = useProjects();

  const projectTitles = new Map(
    projects.map((project) => [projectKey(project.environmentId, project.id), project.title]),
  );
  const projectTitleOfKey = (key: string) => projectTitles.get(key) ?? t("Unknown project");
  const projectTitleOf = (chat: MonitoringChat) =>
    projectTitleOfKey(projectKey(chat.environmentId, chat.summary.projectId));

  const deepDive = openChatOf(search);

  const refresh = () => {
    const refreshedAt = Date.now();
    const today = monitoringWindow(days, refreshedAt);
    if (today.until === period.until) {
      return refreshMonitoring({
        overview: overviewInput,
        chats: [requests.list, ...requests.outliers],
      });
    }
    // A period left open past midnight moves to today. Its queries are new and load on their own,
    // so the refresh only reconnects environments that are down.
    setNow(refreshedAt);
    return refreshMonitoring({
      overview: { days: today.days, until: today.until },
      chats: [],
    });
  };
  const overviewRefresh = useMonitoringRefresh();
  const detailRefresh = useMonitoringRefresh(
    deepDive === null ? null : JSON.stringify([deepDive.environmentId, deepDive.threadId]),
  );
  const refreshOverview = () =>
    overviewRefresh.run(async () => (await refresh()).some(monitoringRefreshTimedOut));
  const refreshDetail = () => {
    if (deepDive !== null) {
      void detailRefresh.run(() =>
        refreshMonitoringThread(deepDive.environmentId, deepDive.threadId),
      );
    }
  };
  // A new period or scope starts the list from its first page again. It replaces the history
  // entry, so Back leaves Monitoring instead of undoing filters one at a time.
  const showOverview = (nextDays: MonitoringPeriodDays, nextFilters: TriageFilters) => {
    setListOrder({ ...listOrder, limit: MONITORING_PAGE_SIZE });
    void navigate({
      to: "/monitoring",
      search: overviewSearchFor(search, nextDays, nextFilters),
      replace: true,
      resetScroll: false,
    });
  };

  return (
    <SidebarInset
      {...workspaceAreaProps("monitoring-page", 1, t("Monitoring"))}
      role="main"
      className="@container/monitoring h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <WorkspacePageHeader
        electron={isElectron}
        className="border-b @max-[32rem]/monitoring:h-auto! @max-[32rem]/monitoring:max-h-none! @max-[32rem]/monitoring:flex-wrap @max-[32rem]/monitoring:gap-y-0"
      >
        <WorkspaceBreadcrumb
          ariaLabel={t("Monitoring breadcrumb")}
          className="flex min-h-(--workspace-topbar-height) min-w-0 items-center"
        >
          <WorkspaceBreadcrumbItem current>
            <h1>{t("Monitoring")}</h1>
          </WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>
        <div className="ms-auto flex shrink-0 items-center gap-2 @max-[32rem]/monitoring:order-last @max-[32rem]/monitoring:mb-2 @max-[32rem]/monitoring:w-full @max-[32rem]/monitoring:flex-wrap">
          <ToggleGroup
            aria-label={t("Monitoring period")}
            variant="segmented"
            value={[String(days)]}
            onValueChange={(next) => {
              const option = WINDOW_OPTIONS.find((entry) => String(entry.days) === next[0]);
              if (option) {
                setNow(Date.now());
                showOverview(option.days, filters);
              }
            }}
          >
            {WINDOW_OPTIONS.map((option) => (
              <Toggle key={option.days} value={String(option.days)}>
                {t(option.label)}
              </Toggle>
            ))}
          </ToggleGroup>
          <MonitoringRefreshButton
            refreshing={(deepDive === null ? overviewRefresh : detailRefresh).refreshing}
            timedOut={(deepDive === null ? overviewRefresh : detailRefresh).timedOut}
            onRefresh={deepDive === null ? refreshOverview : refreshDetail}
          />
        </div>
      </WorkspacePageHeader>
      <ScrollArea className="min-h-0 flex-1">
        <WorkspacePageContainer width="expanded">
          {deepDive ? (
            <MonitoringThreadDeepDive
              key={`${deepDive.environmentId}:${deepDive.threadId}`}
              environmentId={deepDive.environmentId}
              threadId={deepDive.threadId}
              refreshing={detailRefresh.refreshing}
              onRetry={refreshDetail}
            />
          ) : (
            <MonitoringOverview
              overview={overview}
              days={overviewDays}
              retained={retained}
              filters={filters}
              onFiltersChange={(next) => showOverview(days, next)}
              requests={requests}
              onListOrderChange={setListOrder}
              projectTitleOfKey={projectTitleOfKey}
              projectTitleOf={projectTitleOf}
              retry={monitoringOperationRetry(failureRetry(overview), overviewRefresh.refreshing)}
              refreshing={overviewRefresh.refreshing}
              onRetry={refreshOverview}
            />
          )}
        </WorkspacePageContainer>
      </ScrollArea>
    </SidebarInset>
  );
}

function MonitoringOverview({
  overview,
  days,
  retained,
  filters,
  onFiltersChange,
  requests,
  onListOrderChange,
  projectTitleOfKey,
  projectTitleOf,
  retry,
  onRetry,
  refreshing,
}: {
  readonly overview: MonitoringOverviewView;
  readonly days: ReadonlyArray<MonitoringDay>;
  readonly retained: boolean;
  readonly filters: TriageFilters;
  readonly onFiltersChange: (filters: TriageFilters) => void;
  readonly requests: ReturnType<typeof chatRequests>;
  readonly onListOrderChange: (order: MonitoringChatOrder) => void;
  readonly projectTitleOfKey: (key: string) => string;
  readonly projectTitleOf: (chat: MonitoringChat) => string;
  readonly retry: MonitoringRetry;
  readonly onRetry: () => void;
  readonly refreshing: boolean;
}) {
  if (overview.environments.length === 0) {
    return (
      <Empty>
        <EmptyHeader>
          <EmptyTitle>{t("No environments connected")}</EmptyTitle>
          <EmptyDescription>
            {t("Monitoring reads the chats of the environments you are connected to.")}
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  if (overview.failed) {
    return (
      <Alert variant="error">
        <CircleAlertIcon />
        <AlertTitle>{t("Could not load monitoring")}</AlertTitle>
        <AlertDescription>
          <ul className="flex flex-col gap-1">
            {overview.unreadable.map((environment) => (
              <li key={environment.environmentId} className="break-words">
                {unreadableEnvironmentText(environment)}
              </li>
            ))}
          </ul>
        </AlertDescription>
        {retry === "unavailable" ? null : (
          <AlertAction>
            <RetryButton retry={retry} onRetry={onRetry} />
          </AlertAction>
        )}
      </Alert>
    );
  }
  const missingNotices = (
    <MissingEnvironmentNotes
      missing={missingEnvironments(overview)}
      retry={retry}
      onRetry={onRetry}
    />
  );
  if (overview.isLoading) {
    return (
      // The same frame as the loaded overview, so its live region survives loading.
      <div className="flex flex-col">
        <MonitoringEnvironmentNotices>{missingNotices}</MonitoringEnvironmentNotices>
        <div className="flex flex-col gap-4" aria-busy>
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-32 w-full" />
          <Skeleton className="h-64 w-full" />
        </div>
      </div>
    );
  }

  const scoped = filterGroups(overview.groups, requests.scope.filters);
  const totals = totalsOf(scoped);
  const buckets = sumTimeBuckets(scoped);
  const ranks = rankFindings(scoped);
  const phases = phaseTotals(scoped);
  const trend = dailyTrend(scoped, { days });
  const filtered = filters.project !== null || filters.kind !== null || filters.model !== null;
  const unanalyzed = unanalyzedCounts(overview.unanalyzed, filters.project);

  return (
    <div className="flex flex-col">
      <MonitoringEnvironmentNotices>{missingNotices}</MonitoringEnvironmentNotices>
      <div className="flex flex-col gap-8">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <MonitoringFilters
            overview={overview}
            filters={filters}
            onChange={onFiltersChange}
            projectTitleOfKey={projectTitleOfKey}
          />
          <MonitoringAnalysisNotes stale={overview.stale ?? false} {...unanalyzed} />
        </div>

        {scoped.length === 0 && overview.complete ? (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>
                {filtered
                  ? t("No chats match these filters")
                  : t("No analyzed chats in this period")}
              </EmptyTitle>
              <EmptyDescription>
                {filtered
                  ? t("Clear a filter or choose a longer period.")
                  : t("Chats show up here once they settle and have been analyzed.")}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <>
            <MetricStrip
              className="grid-cols-2 md:grid-cols-3 xl:grid-cols-6"
              metrics={[
                { label: t("Chats settled"), value: String(totals.chats) },
                { label: t("Median lifetime"), value: formatDuration(totals.medianLifetimeMs) },
                { label: t("Median active time"), value: formatDuration(totals.medianActiveMs) },
                {
                  label: t("Agents working"),
                  value: formatPercent(totals.workingShare, 0),
                  hint: t("{share} waiting", { share: formatPercent(1 - totals.workingShare, 0) }),
                },
                {
                  label: t("Cost"),
                  value: formatUsd(totals.costUsd),
                  hint:
                    totals.unpricedTurns > 0
                      ? tn(totals.unpricedTurns, "{count} turn unpriced", "{count} turns unpriced")
                      : undefined,
                },
                {
                  label: t("Cache reuse"),
                  value: totals.cacheReuse === null ? "-" : formatPercent(totals.cacheReuse, 0),
                  hint: t("{failed} of {runs} runs failed", {
                    failed: totals.failedRuns,
                    runs: totals.runs,
                  }),
                },
              ]}
            />

            <div className="grid gap-8 xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] xl:items-start xl:gap-6">
              <MonitoringWeakPointsSection
                ranks={ranks}
                groups={scoped}
                days={days}
                scope={retained ? null : requests.scope}
                activeCode={filters.finding}
                onSelect={(finding) => onFiltersChange({ ...filters, finding })}
                projectTitleOfKey={projectTitleOfKey}
              />

              <MonitoringSection
                title={t("Chats")}
                // The pull keeps the button from pushing this heading below its neighbor's.
                aside={
                  <ReservedControl className="-my-1" shown={filters.finding !== null}>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => onFiltersChange({ ...filters, finding: null })}
                    >
                      <XIcon aria-hidden />
                      {t("Clear weak point filter")}
                    </Button>
                  </ReservedControl>
                }
              >
                <MonitoringChatListQuery
                  request={requests.list}
                  onOrderChange={onListOrderChange}
                  onRetry={onRetry}
                  refreshing={refreshing}
                  projectTitleOf={projectTitleOf}
                />
              </MonitoringSection>
            </div>

            <MonitoringSection title={t("Outliers")}>
              <MonitoringOutliers
                requests={requests.outliers}
                onRetry={onRetry}
                refreshing={refreshing}
                projectTitleOf={projectTitleOf}
              />
            </MonitoringSection>

            <div className="flex flex-col gap-4">
              <CollapsibleMonitoringSection
                id="time"
                title={t("Where the time goes")}
                description={t(
                  "Every chat's lifetime, from creation to settling, split by what it waited on.",
                )}
              >
                <MonitoringTimeBar buckets={buckets} />
              </CollapsibleMonitoringSection>

              <CollapsibleMonitoringSection
                id="steps"
                title={t("Steps")}
                description={t("Shell commands by what they were for.")}
              >
                <MonitoringPhaseTable phases={phases} />
              </CollapsibleMonitoringSection>

              <CollapsibleMonitoringSection id="trend" title={t("Daily trend")}>
                <MonitoringTrendChart points={trend} />
              </CollapsibleMonitoringSection>

              <CollapsibleMonitoringSection id="breakdowns" title={t("Breakdowns")}>
                <div className="flex flex-col gap-6">
                  <MonitoringBreakdownTable
                    caption={t("By project")}
                    dimension={t("Project")}
                    rows={breakdownByProject(scoped)}
                    labelOf={projectTitleOfKey}
                  />
                  <MonitoringBreakdownTable
                    caption={t("By kind")}
                    dimension={t("Kind")}
                    rows={breakdownByKind(scoped)}
                    labelOf={(key) => t(KIND_LABEL[key as MonitoringThreadKind])}
                  />
                  <MonitoringBreakdownTable
                    caption={t("By model")}
                    dimension={t("Model")}
                    rows={breakdownByModel(scoped)}
                    labelOf={(key) => (key === NO_MODEL ? t("No model") : key)}
                  />
                </div>
              </CollapsibleMonitoringSection>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function MonitoringWeakPointsSection({
  ranks,
  groups,
  days,
  scope,
  activeCode,
  onSelect,
  projectTitleOfKey,
}: {
  readonly ranks: ReturnType<typeof rankFindings>;
  readonly groups: ReturnType<typeof filterGroups>;
  readonly days: ReadonlyArray<MonitoringDay>;
  readonly scope: ReturnType<typeof chatRequests>["scope"] | null;
  readonly activeCode: TriageFilters["finding"];
  readonly onSelect: (finding: TriageFilters["finding"]) => void;
  readonly projectTitleOfKey: (key: string) => string;
}) {
  const [fixChatsLoaded, setFixChatsLoaded] = useState(false);
  if (!fixChatsLoaded) {
    return (
      <MonitoringSection
        title={t("Weak points")}
        description={t("Choose one to list only the chats it hit.")}
      >
        <MonitoringFindingRanking
          ranks={ranks}
          groups={groups}
          days={days}
          scope={scope}
          activeCode={activeCode}
          onSelect={onSelect}
        />
        <MonitoringFixChatsSection
          projectTitleOfKey={projectTitleOfKey}
          onLoaded={() => setFixChatsLoaded(true)}
        />
      </MonitoringSection>
    );
  }
  return (
    <LoadedMonitoringWeakPointsSection
      ranks={ranks}
      groups={groups}
      days={days}
      scope={scope}
      activeCode={activeCode}
      onSelect={onSelect}
      projectTitleOfKey={projectTitleOfKey}
    />
  );
}

function LoadedMonitoringWeakPointsSection({
  ranks,
  groups,
  days,
  scope,
  activeCode,
  onSelect,
  projectTitleOfKey,
}: {
  readonly ranks: ReturnType<typeof rankFindings>;
  readonly groups: ReturnType<typeof filterGroups>;
  readonly days: ReadonlyArray<MonitoringDay>;
  readonly scope: ReturnType<typeof chatRequests>["scope"] | null;
  readonly activeCode: TriageFilters["finding"];
  readonly onSelect: (finding: TriageFilters["finding"]) => void;
  readonly projectTitleOfKey: (key: string) => string;
}) {
  const fixChats = useMonitoringFixChats();
  const fixDatesByCode = fixChatDatesByCode(fixChats.fixChats);
  return (
    <MonitoringSection
      title={t("Weak points")}
      description={t("Choose one to list only the chats it hit.")}
    >
      <MonitoringFindingRanking
        ranks={ranks}
        groups={groups}
        days={days}
        scope={scope}
        activeCode={activeCode}
        fixDatesByCode={fixDatesByCode}
        onSelect={onSelect}
      />
      <MonitoringFixChatsSection projectTitleOfKey={projectTitleOfKey} initialOpen />
    </MonitoringSection>
  );
}

function MonitoringChatListQuery({
  request,
  onOrderChange,
  onRetry,
  refreshing,
  projectTitleOf,
}: {
  readonly request: MonitoringChatsRequest;
  readonly onOrderChange: (order: MonitoringChatOrder) => void;
  readonly onRetry: () => void;
  readonly refreshing: boolean;
  readonly projectTitleOf: (chat: MonitoringChat) => string;
}) {
  const { view, updating, retry, sortedBy } = useMonitoringChats(request);
  return (
    <MonitoringChatList
      view={view}
      updating={updating}
      retry={monitoringOperationRetry(retry, refreshing)}
      sortedBy={sortedBy}
      order={request.order}
      onOrderChange={onOrderChange}
      onRetry={onRetry}
      projectTitleOf={projectTitleOf}
    />
  );
}

function MonitoringOutliers({
  requests,
  onRetry,
  refreshing,
  projectTitleOf,
}: {
  readonly requests: ReadonlyArray<MonitoringChatsRequest>;
  readonly onRetry: () => void;
  readonly refreshing: boolean;
  readonly projectTitleOf: (chat: MonitoringChat) => string;
}) {
  return (
    <div className="grid gap-3 md:grid-cols-3">
      {OUTLIERS.map((outlier, index) => (
        <OutlierGroupQuery
          key={outlier.sort}
          outlier={outlier}
          request={requests[index]!}
          onRetry={onRetry}
          refreshing={refreshing}
          projectTitleOf={projectTitleOf}
        />
      ))}
    </div>
  );
}

function OutlierGroupQuery({
  outlier,
  request,
  onRetry,
  refreshing,
  projectTitleOf,
}: {
  readonly outlier: (typeof OUTLIERS)[number];
  readonly request: MonitoringChatsRequest;
  readonly onRetry: () => void;
  readonly refreshing: boolean;
  readonly projectTitleOf: (chat: MonitoringChat) => string;
}) {
  const { view, retry } = useMonitoringChats(request);
  const chats = view.chats.filter((chat) => outlier.score(chat) > 0);
  const missing = missingEnvironments(view);
  return (
    <OutlierGroup
      label={t(outlier.label)}
      stale={view.stale ?? false}
      chats={chats}
      missing={missing}
      value={outlier.value}
      retry={monitoringOperationRetry(retry, refreshing)}
      onRetry={onRetry}
      projectTitleOf={projectTitleOf}
    />
  );
}

function OutlierGroup({
  label,
  stale,
  chats,
  missing,
  value,
  retry,
  onRetry,
  projectTitleOf,
}: {
  readonly label: string;
  readonly stale: boolean;
  readonly chats: ReadonlyArray<MonitoringChat>;
  /** Environments whose chats this ranking does not include yet. */
  readonly missing: MissingEnvironments;
  readonly value: (chat: MonitoringChat) => string;
  readonly retry: MonitoringRetry;
  readonly onRetry: () => void;
  readonly projectTitleOf: (chat: MonitoringChat) => string;
}) {
  return (
    <div className="min-w-0 rounded-lg border border-border">
      <h3 className="border-b border-border px-3 py-2 text-xs font-medium text-muted-foreground">
        {label}
      </h3>
      <ul className="min-h-36 divide-y divide-border">
        {chats.map((chat) => (
          <li key={monitoringChatKey(chat)}>
            <Link
              to="/monitoring"
              search={openChatSearch(chat.environmentId, chat.summary.threadId)}
              className="flex min-w-0 items-baseline justify-between gap-3 px-3 py-2 text-sm hover:bg-accent/50"
            >
              <span className="min-w-0">
                <span className="block truncate text-foreground">{chat.summary.title}</span>
                <span className="block truncate text-xs text-muted-foreground">
                  {projectTitleOf(chat)}
                </span>
              </span>
              <span className="shrink-0 tabular-nums text-muted-foreground">{value(chat)}</span>
            </Link>
          </li>
        ))}
      </ul>
      <div
        role="status"
        className="flex h-16 items-start justify-between gap-3 overflow-y-auto px-3 py-2 text-xs text-muted-foreground"
      >
        <div className="min-w-0 break-words">
          {stale ? <p>{t("Showing previous monitoring results.")}</p> : null}
          {missing.unreadable ? (
            <p>
              {t("Could not refresh these environments: {names}", {
                names: missing.unreadable,
              })}
            </p>
          ) : null}
          {missing.waiting ? (
            <p>{t("Waiting for these environments: {names}", { names: missing.waiting })}</p>
          ) : null}
        </div>
        {missing.unreadable && retry !== "unavailable" ? (
          <RetryButton retry={retry} onRetry={onRetry} />
        ) : null}
      </div>
    </div>
  );
}

function FilterSelect({
  label,
  allLabel,
  value,
  options,
  onChange,
}: {
  readonly label: string;
  readonly allLabel: string;
  readonly value: string | null;
  readonly options: ReadonlyArray<{ readonly value: string; readonly label: string }>;
  readonly onChange: (value: string | null) => void;
}) {
  const selected = value === null ? undefined : options.find((option) => option.value === value);
  return (
    <Select
      value={value === null ? ALL : value}
      onValueChange={(next) => onChange(next === ALL || next === null ? null : String(next))}
    >
      <SelectTrigger aria-label={label} size="compact" className="w-auto min-w-0 max-w-64">
        <SelectValue>{selected ? selected.label : allLabel}</SelectValue>
      </SelectTrigger>
      <SelectPopup alignItemWithTrigger={false}>
        <SelectItem value={ALL}>{allLabel}</SelectItem>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

const including = <A,>(options: ReadonlyArray<A>, selected: A | null) =>
  selected === null || options.includes(selected) ? options : [...options, selected];

/** Keeps a control's room while it does not apply, so choosing a filter moves nothing below. */
function ReservedControl({
  shown,
  className,
  children,
}: {
  readonly shown: boolean;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  return <div className={cn("flex", !shown && "invisible", className)}>{children}</div>;
}

function MonitoringFilters({
  overview,
  filters,
  onChange,
  projectTitleOfKey,
}: {
  readonly overview: MonitoringOverviewView;
  readonly filters: TriageFilters;
  readonly onChange: (filters: TriageFilters) => void;
  readonly projectTitleOfKey: (key: string) => string;
}) {
  const facets = monitoringFacets(overview);
  // A filter from the address stays listed when this period has no chat for it.
  const projectKeys = including(facets.projectKeys, filters.project);
  const kinds = including(facets.kinds, filters.kind);
  const models = including(facets.models, filters.model);
  // The model filter is keyed by a prefixed value because the no-model bucket is the empty string.
  const modelValue = filters.model === null ? null : `${MODEL_PREFIX}${filters.model}`;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <FilterSelect
        label={t("Project")}
        allLabel={t("All projects")}
        value={filters.project}
        options={projectKeys
          .map((key) => ({ value: key, label: projectTitleOfKey(key) }))
          .toSorted((a, b) => a.label.localeCompare(b.label))}
        onChange={(project) => onChange({ ...filters, project })}
      />
      <FilterSelect
        label={t("Kind")}
        allLabel={t("All kinds")}
        value={filters.kind}
        options={kinds.map((kind) => ({ value: kind, label: t(KIND_LABEL[kind]) }))}
        onChange={(kind) => onChange({ ...filters, kind: kind as MonitoringThreadKind | null })}
      />
      <FilterSelect
        label={t("Model")}
        allLabel={t("All models")}
        value={modelValue}
        options={models
          .map((model) => ({
            value: `${MODEL_PREFIX}${model}`,
            label: model === NO_MODEL ? t("No model") : model,
          }))
          .toSorted((a, b) => a.label.localeCompare(b.label))}
        onChange={(next) =>
          onChange({ ...filters, model: next === null ? null : next.slice(MODEL_PREFIX.length) })
        }
      />
      <ReservedControl shown={hasActiveFilters(filters)}>
        <Button size="xs" variant="ghost" onClick={() => onChange(NO_FILTERS)}>
          <XIcon aria-hidden />
          {t("Clear filters")}
        </Button>
      </ReservedControl>
    </div>
  );
}
