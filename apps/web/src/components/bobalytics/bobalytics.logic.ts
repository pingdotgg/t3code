import type {
  ProviderTaskAnalyticsReport,
  ProviderTaskAnalyticsTask,
  ProviderTaskAnalyticsTool,
} from "@t3tools/contracts";
import { enumerateDays } from "@t3tools/shared/usageFormat";

export const BOBALYTICS_RANGES = ["24h", "7d", "30d", "all"] as const;
export type BobalyticsRange = (typeof BOBALYTICS_RANGES)[number];

const HOUR_MS = 3_600_000;
const RANGE_DAYS = { "7d": 7, "30d": 30 } as const;
// "All" on a young install would otherwise draw one or two very wide bars.
const ALL_RANGE_MIN_DAYS = 7;

export interface BobalyticsWindow {
  readonly resolution: "hour" | "day";
  /** Oldest first: hour starts as ISO instants, or calendar days as `YYYY-MM-DD`. */
  readonly periods: readonly string[];
  readonly timeZone: string;
}

export interface BobalyticsColumn {
  readonly period: string;
  readonly cost: number;
  readonly replies: number;
}

export interface BobalyticsSummary {
  readonly cost: number;
  readonly replies: number;
  readonly tasks: number;
  readonly turns: number;
  readonly toolCalls: number;
  readonly toolMs: number;
}

export interface BobalyticsProject {
  readonly workspace: string;
  readonly name: string;
  readonly tasks: number;
  readonly turns: number;
  readonly cost: number;
  /** This folder's part of the cost of every task in the window, 0 to 1. */
  readonly share: number;
}

export interface BobalyticsView {
  readonly window: BobalyticsWindow;
  readonly columns: readonly BobalyticsColumn[];
  readonly summary: BobalyticsSummary;
  readonly projects: readonly BobalyticsProject[];
  /** Newest first. */
  readonly tasks: readonly ProviderTaskAnalyticsTask[];
}

type ReportData = Pick<ProviderTaskAnalyticsReport, "generatedAt" | "spend" | "tasks">;

const dayFormatters = new Map<string, Intl.DateTimeFormat>();

function dayKey(time: number, timeZone: string): string {
  let formatter = dayFormatters.get(timeZone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    dayFormatters.set(timeZone, formatter);
  }
  return formatter.format(time);
}

// Calendar arithmetic in UTC: subtracting fixed milliseconds lands on the wrong day across DST.
function shiftDay(day: string, days: number): string {
  const [year = 0, month = 1, dayOfMonth = 1] = day.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, dayOfMonth + days)).toISOString().slice(0, 10);
}

function periodKey(window: BobalyticsWindow, time: number): string {
  return window.resolution === "hour"
    ? new Date(Math.floor(time / HOUR_MS) * HOUR_MS).toISOString()
    : dayKey(time, window.timeZone);
}

/** The window ends at the moment the report was read, so a cached report keeps its own "now". */
function bobalyticsWindow(
  report: ReportData,
  range: BobalyticsRange,
  timeZone: string,
): BobalyticsWindow {
  if (range === "24h") {
    const lastHour = Math.floor(report.generatedAt / HOUR_MS) * HOUR_MS;
    return {
      resolution: "hour",
      periods: Array.from({ length: 24 }, (_, index) =>
        new Date(lastHour - (23 - index) * HOUR_MS).toISOString(),
      ),
      timeZone,
    };
  }
  const untilDay = dayKey(report.generatedAt, timeZone);
  const days = (count: number) => shiftDay(untilDay, -(count - 1));
  if (range !== "all") {
    return {
      resolution: "day",
      periods: enumerateDays(days(RANGE_DAYS[range]), untilDay),
      timeZone,
    };
  }
  const earliest = Math.min(
    report.generatedAt,
    ...report.spend.map((bucket) => bucket.hour),
    ...report.tasks.map((task) => task.updatedAt),
  );
  const earliestDay = dayKey(earliest, timeZone);
  const minimumDay = days(ALL_RANGE_MIN_DAYS);
  return {
    resolution: "day",
    periods: enumerateDays(earliestDay < minimumDay ? earliestDay : minimumDay, untilDay),
    timeZone,
  };
}

function workspaceName(workspace: string): string {
  return (
    workspace
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .at(-1) || workspace
  );
}

function rollUpProjects(tasks: readonly ProviderTaskAnalyticsTask[]): readonly BobalyticsProject[] {
  const totals = new Map<string, { tasks: number; turns: number; cost: number }>();
  for (const task of tasks) {
    const total = totals.get(task.workspace) ?? { tasks: 0, turns: 0, cost: 0 };
    totals.set(task.workspace, {
      tasks: total.tasks + 1,
      turns: total.turns + task.turns,
      cost: total.cost + task.cost,
    });
  }
  const cost = tasks.reduce((sum, task) => sum + task.cost, 0);
  return [...totals]
    .map(([workspace, total]) => ({
      workspace,
      name: workspaceName(workspace),
      ...total,
      share: cost > 0 ? total.cost / cost : 0,
    }))
    .toSorted(
      (a, b) => b.cost - a.cost || b.tasks - a.tasks || a.workspace.localeCompare(b.workspace),
    );
}

/**
 * Spend and replies carry their own hour, so they are counted by when they happened. A task
 * carries only totals, so a task counts in full once it was updated inside the window.
 */
export function deriveBobalytics(
  report: ReportData,
  range: BobalyticsRange,
  timeZone: string,
): BobalyticsView {
  const window = bobalyticsWindow(report, range, timeZone);
  const first = window.periods[0] ?? "";
  const buckets = new Map<string, { cost: number; replies: number }>();
  for (const bucket of report.spend) {
    const period = periodKey(window, bucket.hour);
    if (period < first) continue;
    const total = buckets.get(period) ?? { cost: 0, replies: 0 };
    buckets.set(period, {
      cost: total.cost + bucket.cost,
      replies: total.replies + bucket.replies,
    });
  }
  const tasks = report.tasks
    .filter((task) => periodKey(window, task.updatedAt) >= first)
    .toSorted((a, b) => b.updatedAt - a.updatedAt);
  const spent = [...buckets.values()];
  return {
    window,
    columns: window.periods.map((period) => ({
      period,
      cost: buckets.get(period)?.cost ?? 0,
      replies: buckets.get(period)?.replies ?? 0,
    })),
    summary: {
      cost: spent.reduce((sum, bucket) => sum + bucket.cost, 0),
      replies: spent.reduce((sum, bucket) => sum + bucket.replies, 0),
      tasks: tasks.length,
      turns: tasks.reduce((sum, task) => sum + task.turns, 0),
      toolCalls: tasks.reduce((sum, task) => sum + task.toolCalls, 0),
      toolMs: tasks.reduce((sum, task) => sum + task.toolMs, 0),
    },
    projects: rollUpProjects(tasks),
    tasks,
  };
}

export function rankTools(
  tools: readonly ProviderTaskAnalyticsTool[],
): readonly ProviderTaskAnalyticsTool[] {
  return tools.toSorted((a, b) => b.calls - a.calls || a.name.localeCompare(b.name));
}

/** How full a task's context is, 0 to 1, or null when the provider did not report a window. */
export function contextFill(
  task: Pick<ProviderTaskAnalyticsTask, "contextTokens" | "contextWindow">,
): number | null {
  if (task.contextWindow === null || task.contextWindow <= 0) return null;
  return Math.min(1, Math.max(0, task.contextTokens / task.contextWindow));
}

const coinFormatters = new Map<string, Intl.NumberFormat>();

/** A plain two-decimal figure: the unit is its own, so it never takes a currency symbol. */
export function formatCoins(value: number, locale?: string): string {
  const intlLocale = locale === undefined || locale === "en" ? "en-US" : locale;
  let formatter = coinFormatters.get(intlLocale);
  if (formatter === undefined) {
    formatter = new Intl.NumberFormat(intlLocale, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    coinFormatters.set(intlLocale, formatter);
  }
  return value > 0 && value < 0.005 ? `<${formatter.format(0.01)}` : formatter.format(value);
}
