import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import type { IssueBoard } from "@t3tools/contracts";
import { plural, part, useGT } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, TriangleAlertIcon } from "lucide-react";

import * as Schema from "effect/Schema";

import { useLocalStorage } from "~/hooks/useLocalStorage";
import { cn } from "~/lib/utils";
import { issueHistoryKey, type IssueHistoryRead } from "~/state/issueHistory";

import { typeStateCategory } from "./issueBoard.logic";
import type { IssueRowTarget } from "./IssueRow";
import { idealRemaining, sprintHealth, type CategoryOf } from "./sprintHealth.logic";
import type { ShownSprint } from "./useShownSprint";

/** The board's workflow category of a state name for an item's type. */
export function boardCategoryOf(board: IssueBoard | null): CategoryOf {
  return (item, stateName) =>
    typeStateCategory(board, {
      key: "",
      workItemType: item.workItemType,
      state: { name: stateName, category: "open" },
    });
}

const formatDay = (day: number) =>
  new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(day);

/**
 * A small panel above the board: burndown, scope added, carry-over, days left and the work at
 * risk, for the sprint the board shows. Folded or open as the viewer last left it.
 */
export function SprintHealthPanel(props: {
  readonly sprint: ShownSprint;
  readonly rows: ReadonlyArray<EnvironmentIssueEntry>;
  readonly history: IssueHistoryRead;
  readonly board: IssueBoard | null;
  readonly now: number;
  readonly status: "open" | "closed" | "all";
  readonly onSelect: (entry: IssueRowTarget) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useLocalStorage("t3.issues.sprintHealthOpen", true, Schema.Boolean);
  const sprint = props.sprint.shown;
  const health = sprintHealth({
    items: props.rows,
    historyOf: (row) => props.history.byKey.get(issueHistoryKey(row)),
    sprint,
    previous: props.sprint.previous,
    categoryOf: boardCategoryOf(props.board),
    now: props.now,
  });

  if (health === null) {
    return (
      <p className="px-1 text-xs text-muted-foreground" data-sprint-health="unavailable">
        {gt`Sprint health needs start and finish dates for ${{ sprint: sprint.name }}.`}
      </p>
    );
  }

  const daysLeftText =
    health.phase === "ended"
      ? gt`Sprint ended`
      : health.phase === "upcoming"
        ? gt`${plural(
            { count: health.daysLeft },
            {
              one: part`Not started, ${{ count: health.daysLeft }} working day`,
              other: part`Not started, ${{ count: health.daysLeft }} working days`,
            },
          )}`
        : gt`${plural(
            { count: health.daysLeft },
            {
              one: part`${{ count: health.daysLeft }} working day left`,
              other: part`${{ count: health.daysLeft }} working days left`,
            },
          )}`;
  const loading = props.history.isLoading && props.history.byKey.size === 0;
  const itemCount = (count: number) =>
    gt`${plural({ count }, { one: part`${{ count }} item`, other: part`${{ count }} items` })}`;
  const pointCount = (count: number) =>
    gt`${plural({ count }, { one: part`${{ count }} point`, other: part`${{ count }} points` })}`;
  const tally = (value: { readonly count: number; readonly points: number }) =>
    health.hasPoints
      ? gt`${{ items: itemCount(value.count) }}, ${{ points: pointCount(value.points) }}`
      : itemCount(value.count);

  return (
    <section
      aria-label={gt`Sprint health for ${{ sprint: sprint.name }}`}
      data-sprint-health={sprint.path}
      className="rounded-lg border border-border bg-background px-3 py-2 text-xs"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="-ml-1 inline-flex items-center gap-1 rounded-md px-1 py-0.5 font-medium text-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
        >
          {open ? (
            <ChevronDownIcon aria-hidden className="size-3.5" />
          ) : (
            <ChevronRightIcon aria-hidden className="size-3.5" />
          )}
          {gt`Sprint health`}
          <span className="font-normal text-muted-foreground">· {sprint.name}</span>
        </button>
        <span className="tabular-nums text-muted-foreground">{daysLeftText}</span>
        {health.atRisk.length > 0 ? (
          <span className="inline-flex items-center gap-1 font-medium text-foreground">
            <TriangleAlertIcon aria-hidden className="size-3.5 text-warning" />
            {gt`${plural(
              { count: health.atRisk.length },
              {
                one: part`${{ count: health.atRisk.length }} at risk`,
                other: part`${{ count: health.atRisk.length }} at risk`,
              },
            )}`}
          </span>
        ) : null}
        {loading ? (
          <span role="status" className="text-muted-foreground">
            {gt`Reading sprint history…`}
          </span>
        ) : null}
      </div>
      {open && !loading ? (
        <div className="mt-2 flex flex-wrap items-start gap-x-6 gap-y-3">
          {health.burndown.length > 0 ? (
            <div className="flex flex-col gap-1">
              <Burndown
                label={gt`Items remaining`}
                values={health.burndown.map((day) => day.remaining)}
                totalDays={health.sprintDays}
                days={health.burndown.map((day) => day.day)}
                unit={itemCount}
              />
              {health.hasPoints ? (
                <Burndown
                  label={gt`Points remaining`}
                  values={health.burndown.map((day) => day.remainingPoints)}
                  totalDays={health.sprintDays}
                  days={health.burndown.map((day) => day.day)}
                  unit={pointCount}
                />
              ) : null}
            </div>
          ) : null}
          <dl className="grid grid-cols-[auto_auto] gap-x-3 gap-y-0.5">
            <dt className="text-muted-foreground">{gt`Scope added`}</dt>
            <dd className="tabular-nums">{tally(health.scopeAdded)}</dd>
            <dt className="text-muted-foreground">
              {props.sprint.previous
                ? gt`Carried over from ${{ sprint: props.sprint.previous.name }}`
                : gt`Carried over`}
            </dt>
            <dd className="tabular-nums">{tally(health.carriedOver)}</dd>
          </dl>
          {health.atRisk.length > 0 ? (
            <div className="flex min-w-0 flex-col gap-1">
              <h3 className="font-medium text-foreground">{gt`At risk`}</h3>
              <p className="text-muted-foreground">
                {gt`Priority 1–2, not started, 3 or fewer working days left.`}
              </p>
              <ul className="flex flex-col gap-0.5">
                {health.atRisk.map((entry) => (
                  <li key={`${entry.environmentId}:${entry.projectId}:${entry.key}`}>
                    <button
                      type="button"
                      onClick={() => props.onSelect(entry)}
                      aria-label={gt`Open ${{ key: entry.displayKey }} ${{ title: entry.title }}, priority ${{ priority: entry.priority ?? "" }}`}
                      className="flex max-w-96 items-center gap-1.5 rounded-md px-1 py-0.5 text-left hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
                    >
                      <span className="shrink-0 rounded border border-border px-1 text-3xs font-medium">
                        P{entry.priority}
                      </span>
                      <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
                        {entry.displayKey}
                      </span>
                      <span className="truncate">{entry.title}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}
      {open && !loading ? (
        <div className="mt-1 flex flex-col gap-0.5 text-muted-foreground">
          {props.history.unavailable > 0 ? (
            <p>
              {gt`${plural(
                { count: props.history.unavailable },
                {
                  one: part`History couldn't be read for ${{ count: props.history.unavailable }} item; it counts as it is now.`,
                  other: part`History couldn't be read for ${{ count: props.history.unavailable }} items; they count as they are now.`,
                },
              )}`}
            </p>
          ) : null}
          {props.status === "open" ? (
            <p>
              {gt`Finished items aren't loaded under the Open filter, so the burndown leaves them out. Choose All for the full sprint.`}
            </p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

/** A sparkline of what was left each day, with the even line to zero dashed beside it. */
function Burndown(props: {
  readonly label: string;
  readonly values: ReadonlyArray<number>;
  readonly days: ReadonlyArray<number>;
  /** Days the whole sprint spans on the chart, so the ideal line reaches zero on its last. */
  readonly totalDays: number;
  readonly unit: (n: number) => string;
}) {
  const gt = useGT();
  const width = 120;
  const height = 28;
  const total = Math.max(props.totalDays, props.values.length, 2);
  const start = props.values[0] ?? 0;
  const end = props.values.at(-1) ?? 0;
  const max = Math.max(1, ...props.values);
  const x = (index: number) => (index / (total - 1)) * width;
  const y = (value: number) => height - 1 - (value / max) * (height - 2);
  const actual = props.values.map((value, index) => `${x(index)},${y(value)}`).join(" ");
  const ideal = `${x(0)},${y(idealRemaining(start, 0, total))} ${x(total - 1)},${y(0)}`;
  const first = props.days[0];
  const last = props.days.at(-1);
  const summary =
    first === undefined || last === undefined
      ? props.label
      : gt`${{ label: props.label }}: ${{ start: props.unit(start) }} on ${{ from: formatDay(first) }}, ${{ end: props.unit(end) }} on ${{ to: formatDay(last) }}`;
  return (
    <div className="flex items-center gap-2">
      <svg
        role="img"
        aria-label={summary}
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        className="shrink-0 overflow-visible text-foreground"
      >
        <polyline
          points={ideal}
          fill="none"
          stroke="currentColor"
          strokeOpacity={0.3}
          strokeDasharray="3 3"
          strokeWidth={1}
        />
        <polyline points={actual} fill="none" stroke="currentColor" strokeWidth={1.5} />
      </svg>
      <span aria-hidden className={cn("tabular-nums text-muted-foreground")}>
        {props.label} {start} → {end}
      </span>
    </div>
  );
}
