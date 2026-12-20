import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentId,
  ProviderTaskAnalyticsReport,
  ProviderTaskAnalyticsTask,
} from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { formatCount, formatPercent, formatTokens } from "@t3tools/shared/usageFormat";
import { Link } from "@tanstack/react-router";
import { T, part, plural, useGT, useLocale, useMessages } from "gt-react";
import { useState, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { buildThreadRouteParams } from "../../threadRoutes";
import { RelativeTime } from "../RelativeTime";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Skeleton } from "../ui/skeleton";
import { BobalyticsSpendChart } from "./BobalyticsSpendChart";
import {
  contextFill,
  deriveBobalytics,
  formatCoins,
  rankTools,
  type BobalyticsProject,
  type BobalyticsRange,
} from "./bobalytics.logic";

const SUMMARY_TILES = ["cost", "tasks", "turns", "replies", "toolCalls", "toolMs"] as const;
const TASK_PAGE_SIZE = 25;
const TOOL_PAGE_SIZE = 15;
const PROJECT_PAGE_SIZE = 8;

const SECTION_HEADING = "text-sm font-medium text-foreground";
const HEAD_ROW = "border-b border-border text-right text-xs text-muted-foreground";
const BODY_ROW =
  "border-b border-border/50 text-right whitespace-nowrap text-muted-foreground tabular-nums transition-colors hover:bg-muted/50";

export function BobalyticsOverview({
  report,
  environmentId,
  range,
  hour12,
}: {
  readonly report: ProviderTaskAnalyticsReport;
  readonly environmentId: EnvironmentId;
  readonly range: BobalyticsRange;
  readonly hour12: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const [taskLimit, setTaskLimit] = useState(TASK_PAGE_SIZE);
  const [showAllTools, setShowAllTools] = useState(false);
  const [showAllProjects, setShowAllProjects] = useState(false);
  const timeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const view = deriveBobalytics(report, range, timeZone);
  const tools = rankTools(report.tools);
  const shownTasks = view.tasks.slice(0, taskLimit);
  const shownTools = showAllTools ? tools : tools.slice(0, TOOL_PAGE_SIZE);
  const shownProjects = showAllProjects ? view.projects : view.projects.slice(0, PROJECT_PAGE_SIZE);
  const { costUnit } = report;
  const hourly = view.window.resolution === "hour";
  const omitted = formatCount(report.omittedTasks, locale);
  const turnsLabel = gt({ context: "count of agent turns" })`Turns`;

  return (
    <div className="flex flex-col gap-8">
      <SummaryTiles
        tiles={[
          {
            key: "cost",
            label: gt`${{ unit: costUnit }} spent`,
            value: formatCoins(view.summary.cost, locale),
          },
          { key: "tasks", label: gt`Tasks`, value: formatCount(view.summary.tasks, locale) },
          {
            key: "turns",
            label: turnsLabel,
            value: formatCount(view.summary.turns, locale),
          },
          {
            key: "replies",
            label: gt({ context: "count of model replies" })`Replies`,
            value: formatCount(view.summary.replies, locale),
          },
          {
            key: "toolCalls",
            label: gt`Tool calls`,
            value: formatCount(view.summary.toolCalls, locale),
          },
          {
            key: "toolMs",
            label: gt`Time in tools`,
            value: formatDuration(view.summary.toolMs, m),
          },
        ]}
      />

      <section className="flex min-w-0 flex-col gap-3">
        <h2 className={SECTION_HEADING}>
          {hourly ? gt`${{ unit: costUnit }} per hour` : gt`${{ unit: costUnit }} per day`}
        </h2>
        <BobalyticsSpendChart
          columns={view.columns}
          window={view.window}
          costUnit={costUnit}
          referenceTime={new Date(report.generatedAt).toISOString()}
          hour12={hour12}
        />
      </section>

      <section className="flex min-w-0 flex-col gap-2">
        <h2 className={SECTION_HEADING}>
          <T>By project</T>
        </h2>
        <table className="w-full text-sm">
          <thead>
            <tr className={HEAD_ROW}>
              <th className="w-full py-2 pl-2 text-left font-normal">
                <T>Project</T>
              </th>
              <th className="py-2 pl-6 font-normal">{gt`Tasks`}</th>
              <th className="hidden py-2 pl-6 font-normal sm:table-cell">{turnsLabel}</th>
              <th className="py-2 pl-6 font-normal">{costUnit}</th>
              <th className="py-2 pr-2 pl-6 font-normal">
                <T context="column heading, percentage share">Share</T>
              </th>
            </tr>
          </thead>
          <tbody>
            {view.projects.length === 0 ? (
              <EmptyRow columns={5} />
            ) : (
              shownProjects.map((project) => (
                <ProjectRow key={project.workspace} project={project} />
              ))
            )}
          </tbody>
        </table>
        <TableFooter
          note={null}
          action={
            view.projects.length > PROJECT_PAGE_SIZE ? (
              <Button
                size="xs"
                variant="ghost"
                aria-expanded={showAllProjects}
                onClick={() => setShowAllProjects(!showAllProjects)}
              >
                {showAllProjects ? gt`Show less` : gt`Show more`}
              </Button>
            ) : null
          }
        />
      </section>

      <section className="flex min-w-0 flex-col gap-2">
        <h2 className={SECTION_HEADING}>{gt`Threads`}</h2>
        <div
          className="overflow-x-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          role="region"
          aria-label={gt`Threads`}
          tabIndex={0}
        >
          <table className="w-full min-w-xl text-sm">
            <thead>
              <tr className={HEAD_ROW}>
                <th className="w-full py-2 pl-2 text-left font-normal">
                  <T>Thread</T>
                </th>
                <th className="hidden py-2 pl-6 text-left font-normal md:table-cell">
                  <T context="column heading, the agent mode a task ran in">Mode</T>
                </th>
                <th className="py-2 pl-6 font-normal">{costUnit}</th>
                <th className="py-2 pl-6 font-normal">
                  <T context="column heading, how full the model's context window is">Context</T>
                </th>
                <th className="hidden py-2 pl-6 font-normal sm:table-cell">{turnsLabel}</th>
                <th className="hidden py-2 pl-6 font-normal sm:table-cell">{gt`Tool calls`}</th>
                <th className="py-2 pr-2 pl-6 font-normal">
                  <T context="column heading, when a task last changed">Updated</T>
                </th>
              </tr>
            </thead>
            <tbody>
              {shownTasks.length === 0 ? (
                <EmptyRow columns={7} />
              ) : (
                shownTasks.map((task) => (
                  <TaskRow key={task.id} task={task} environmentId={environmentId} />
                ))
              )}
            </tbody>
          </table>
        </div>
        <TableFooter
          note={
            report.omittedTasks > 0
              ? gt`${plural(
                  { count: report.omittedTasks },
                  {
                    one: part`${{ omitted }} older task is not included.`,
                    other: part`${{ omitted }} older tasks are not included.`,
                  },
                )}`
              : null
          }
          action={
            view.tasks.length > taskLimit ? (
              <Button
                size="xs"
                variant="ghost"
                onClick={() => setTaskLimit(taskLimit + TASK_PAGE_SIZE * 2)}
              >
                {gt`Show more`}
              </Button>
            ) : null
          }
        />
      </section>

      <section className="flex min-w-0 flex-col gap-2">
        <div className="flex items-baseline justify-between gap-3">
          <h2 className={SECTION_HEADING}>
            <T>Tools</T>
          </h2>
          {/* The provider reports tools as one total, so the range above cannot narrow them. */}
          <span className="text-xs text-muted-foreground">
            <T>All time</T>
          </span>
        </div>
        <table className="w-full text-sm">
          <thead>
            <tr className={HEAD_ROW}>
              <th className="w-full py-2 pl-2 text-left font-normal">
                <T context="column heading, the name of a tool an agent called">Tool</T>
              </th>
              <th className="py-2 pl-6 font-normal">
                <T context="column heading, number of tool calls">Calls</T>
              </th>
              <th className="py-2 pl-6 font-normal">{gt`Failures`}</th>
              <th className="py-2 pr-2 pl-6 font-normal">
                <T context="column heading, total time spent in a tool">Time</T>
              </th>
            </tr>
          </thead>
          <tbody>
            {shownTools.length === 0 ? (
              <EmptyRow columns={4} />
            ) : (
              shownTools.map((tool) => (
                <tr key={tool.name} className={BODY_ROW}>
                  <td className="w-full max-w-0 py-2 pl-2 text-left">
                    <span className="block truncate font-mono text-xs text-foreground">
                      {tool.name}
                    </span>
                  </td>
                  <td className="py-2 pl-6 text-foreground">{formatCount(tool.calls, locale)}</td>
                  <td className={cn("py-2 pl-6", tool.failures > 0 && "text-foreground")}>
                    {formatCount(tool.failures, locale)}
                  </td>
                  <td className="py-2 pr-2 pl-6">{formatDuration(tool.ms, m)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
        <TableFooter
          note={null}
          action={
            tools.length > TOOL_PAGE_SIZE ? (
              <Button
                size="xs"
                variant="ghost"
                aria-expanded={showAllTools}
                onClick={() => setShowAllTools(!showAllTools)}
              >
                {showAllTools ? gt`Show less` : gt`Show more`}
              </Button>
            ) : null
          }
        />
      </section>
    </div>
  );
}

function SummaryTiles({
  tiles,
}: {
  readonly tiles: readonly {
    readonly key: (typeof SUMMARY_TILES)[number];
    readonly label: ReactNode;
    readonly value: ReactNode;
  }[];
}) {
  return (
    <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border bg-border sm:grid-cols-3 lg:grid-cols-6">
      {tiles.map((tile, index) => (
        <div
          key={tile.key}
          className={cn(
            "relative flex min-w-0 flex-col gap-1 bg-background px-3 pt-3 pb-2.5",
            // Marks the figure the chart's bars add up to, in the bars' own color.
            index === 0 &&
              "before:absolute before:inset-x-0 before:top-0 before:h-0.5 before:bg-primary",
          )}
        >
          <dt className="truncate text-xs/4 text-muted-foreground">{tile.label}</dt>
          <dd className="truncate text-xl/7 font-medium text-foreground tabular-nums">
            {tile.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function ProjectRow({ project }: { readonly project: BobalyticsProject }) {
  const locale = useLocale();
  return (
    <tr className={BODY_ROW}>
      <td className="w-full max-w-0 py-2.5 pl-2 text-left">
        <SharedTooltipTrigger
          render={<span className="block w-fit max-w-full truncate text-foreground" />}
          label={project.workspace}
          side="top"
          align="start"
        >
          {project.name}
        </SharedTooltipTrigger>
        <div aria-hidden className="mt-1.5 h-0.5 max-w-48 rounded-full bg-muted">
          <div
            className="h-full rounded-full bg-primary"
            style={{ width: `${project.share * 100}%` }}
          />
        </div>
      </td>
      <td className="py-2.5 pl-6">{formatCount(project.tasks, locale)}</td>
      <td className="hidden py-2.5 pl-6 sm:table-cell">{formatCount(project.turns, locale)}</td>
      <td className="py-2.5 pl-6 text-foreground">{formatCoins(project.cost, locale)}</td>
      <td className="py-2.5 pr-2 pl-6">{formatPercent(project.share, 0, locale)}</td>
    </tr>
  );
}

function TaskRow({
  task,
  environmentId,
}: {
  readonly task: ProviderTaskAnalyticsTask;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const locale = useLocale();
  const title = task.title.trim() || gt`Untitled thread`;
  const fill = contextFill(task);
  return (
    <tr className={BODY_ROW}>
      <td className="w-full max-w-0 py-2.5 pl-2 text-left">
        <div className="flex min-w-0 items-center gap-2">
          {task.threadId === undefined ? (
            <span className="truncate text-foreground">{title}</span>
          ) : (
            <Link
              to="/$environmentId/$threadId"
              params={buildThreadRouteParams(scopeThreadRef(environmentId, task.threadId))}
              className="truncate rounded-xs text-foreground underline-offset-2 outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            >
              {title}
            </Link>
          )}
          {task.origin === "provider" ? (
            <Badge size="sm" variant="outline">
              Bob Shell
            </Badge>
          ) : null}
          {task.failed ? (
            <Badge size="sm" variant="error">
              <T context="status of an agent task">Failed</T>
            </Badge>
          ) : null}
        </div>
      </td>
      <td className="hidden py-2.5 pl-6 text-left md:table-cell">{task.mode ?? ""}</td>
      <td className="py-2.5 pl-6 text-foreground">{formatCoins(task.cost, locale)}</td>
      <td className="py-2.5 pl-6">
        {fill === null ? null : (
          <SharedTooltipTrigger
            render={<div className="ms-auto flex w-24 items-center gap-2" />}
            label={gt`${{ used: formatTokens(task.contextTokens, locale) }} of ${{ window: formatTokens(task.contextWindow ?? 0, locale) }} tokens`}
          >
            <span aria-hidden className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-muted">
              <span
                className="block h-full rounded-full bg-muted-foreground"
                style={{ width: `${fill * 100}%` }}
              />
            </span>
            <span className="w-9 shrink-0 text-xs">{formatPercent(fill, 0, locale)}</span>
          </SharedTooltipTrigger>
        )}
      </td>
      <td className="hidden py-2.5 pl-6 sm:table-cell">{formatCount(task.turns, locale)}</td>
      <td className="hidden py-2.5 pl-6 sm:table-cell">{formatCount(task.toolCalls, locale)}</td>
      <td className="py-2.5 pr-2 pl-6">
        <RelativeTime timestamp={new Date(task.updatedAt).toISOString()} />
      </td>
    </tr>
  );
}

function EmptyRow({ columns }: { readonly columns: number }) {
  return (
    <tr>
      <td colSpan={columns} className="py-6 text-center text-sm text-muted-foreground">
        <T>No activity in this window.</T>
      </td>
    </tr>
  );
}

function TableFooter({
  note,
  action,
}: {
  readonly note: string | null;
  readonly action: ReactNode;
}) {
  if (note === null && action === null) return null;
  return (
    <div className="flex items-center justify-between gap-3 pl-2">
      <span className="text-xs text-muted-foreground">{note}</span>
      {action}
    </div>
  );
}

export function BobalyticsSkeleton() {
  return (
    <div aria-busy className="flex flex-col gap-8">
      <SummaryTiles
        tiles={SUMMARY_TILES.map((key) => ({
          key,
          label: <Skeleton className="my-0.5 h-3 w-20" />,
          value: <Skeleton className="my-1 h-5 w-16" />,
        }))}
      />
      <section className="flex flex-col gap-3">
        <Skeleton className="h-5 w-32" />
        <div className="flex flex-col gap-1">
          <Skeleton className="ml-16 h-56" />
          <Skeleton className="ml-16 h-3.5" />
        </div>
      </section>
      {[28, 64, 44].map((height) => (
        <section key={height} className="flex flex-col gap-2">
          <Skeleton className="h-5 w-24" />
          <Skeleton style={{ height: `${height * 0.25}rem` }} />
        </section>
      ))}
    </div>
  );
}
