import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CircleDotIcon,
  EyeIcon,
  FlagIcon,
  HourglassIcon,
  KanbanIcon,
} from "lucide-react";
import { part, plural, useGT } from "gt-react";
import { useId } from "react";

import { cn } from "~/lib/utils";

import { Button } from "../ui/button";
import { idleDays } from "./issueBoard.logic";
import { priorityEdgeClass, typeIconClass } from "./issueBoardColors";
import { IdleBadge, PersonDot, TYPE_ICONS } from "./IssuesBoard";
import type { IssueRowTarget } from "./IssueRow";
import {
  isWaiting,
  PEOPLE_STAGES,
  type PeopleStage,
  type PersonLoad,
  type StageLoad,
} from "./peopleView.logic";

const round = (value: number) => Math.round(value * 10) / 10;

/** "8 items · 13 pts: 3 to do, 4 doing, 1 done", points only when some item has them. */
export function useLoadSentence() {
  const gt = useGT();
  return (load: StageLoad) => {
    const items = gt`${plural(
      { count: load.count },
      {
        one: part`${{ count: load.count }} item`,
        other: part`${{ count: load.count }} items`,
      },
    )}`;
    const stages = gt`${{ toDo: load.notStarted }} to do, ${{ doing: load.inProgress }} doing, ${{ done: load.done }} done`;
    return load.points === null
      ? gt`${{ items }}: ${{ stages }}`
      : gt`${{ items }} · ${{ points: round(load.points) }} pts: ${{ stages }}`;
  };
}

function useStageName() {
  const gt = useGT();
  return (stage: PeopleStage) =>
    stage === "notStarted" ? gt`Not started` : stage === "inProgress" ? gt`In progress` : gt`Done`;
}

/** The stage split as a bar scaled to the busiest row; the sentence beside it says the same. */
export function LoadBar({ load, scale }: { load: StageLoad; scale: number }) {
  const width = (count: number) => `${scale === 0 ? 0 : (count / scale) * 100}%`;
  return (
    <span aria-hidden className="flex h-1.5 w-full overflow-hidden rounded-full bg-muted">
      <span className="bg-muted-foreground/40" style={{ width: width(load.notStarted) }} />
      <span className="bg-info" style={{ width: width(load.inProgress) }} />
      <span className="bg-success/60" style={{ width: width(load.done) }} />
    </span>
  );
}

function Signals({ person }: { person: PersonLoad<EnvironmentIssueEntry> }) {
  const gt = useGT();
  const { idle, urgentNotStarted, waiting } = person.signals;
  const chips = [
    idle.length === 0
      ? null
      : {
          key: "idle",
          Icon: HourglassIcon,
          text: gt`${{ count: idle.length }} idle 7+ days`,
        },
    urgentNotStarted.length === 0
      ? null
      : {
          key: "urgent",
          Icon: FlagIcon,
          text: gt`${{ count: urgentNotStarted.length }} P1–2 not started`,
        },
    waiting.length === 0
      ? null
      : {
          key: "waiting",
          Icon: EyeIcon,
          text: gt`${{ count: waiting.length }} waiting on review or testing`,
        },
  ].filter((chip) => chip !== null);
  if (chips.length === 0) return null;
  return (
    <span className="flex flex-wrap gap-1.5 text-3xs text-muted-foreground">
      {chips.map(({ key, Icon, text }) => (
        <span
          key={key}
          data-signal={key}
          className="inline-flex items-center gap-1 rounded border border-border px-1"
        >
          <Icon aria-hidden className="size-3" />
          {text}
        </span>
      ))}
    </span>
  );
}

function CompactCard({
  entry,
  now,
  selected,
  onSelect,
  onIntent,
}: {
  entry: EnvironmentIssueEntry;
  now: number;
  selected: boolean;
  onSelect: (entry: IssueRowTarget) => void;
  onIntent?: ((entry: IssueRowTarget | null) => void) | undefined;
}) {
  const gt = useGT();
  const TypeIcon =
    (entry.workItemType && TYPE_ICONS[entry.workItemType.toLowerCase()]) || CircleDotIcon;
  const idle = entry.state.category === "open" ? idleDays(entry.updatedAt, now) : null;
  return (
    <button
      type="button"
      aria-current={selected ? "true" : undefined}
      onClick={() => onSelect(entry)}
      onPointerEnter={() => onIntent?.(entry)}
      onPointerLeave={() => onIntent?.(null)}
      className={cn(
        "flex w-full min-w-0 items-center gap-1.5 rounded-md border bg-background px-2 py-1 text-left text-xs hover:border-ring/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        selected ? "border-primary bg-accent" : "border-border",
        priorityEdgeClass(entry.priority),
      )}
    >
      <TypeIcon
        aria-hidden
        className={cn("size-3.5 shrink-0", typeIconClass(entry.workItemType))}
      />
      <span className="sr-only">{entry.workItemType ?? gt`Work item`}</span>
      <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
        {entry.displayKey}
      </span>
      <span className="min-w-0 flex-1 truncate text-foreground">{entry.title}</span>
      {isWaiting(entry) ? (
        <span className="shrink-0 rounded bg-muted px-1 text-3xs">
          {entry.boardColumn ?? entry.state.name}
        </span>
      ) : null}
      {entry.priority !== undefined ? (
        <span className="shrink-0 rounded border border-border px-1 text-3xs font-medium">
          <span aria-hidden>P{entry.priority}</span>
          <span className="sr-only">{gt`Priority ${{ priority: entry.priority }}`}</span>
        </span>
      ) : null}
      {idle === null || isWaiting(entry) ? null : <IdleBadge days={idle} />}
    </button>
  );
}

/** One person's load: a disclosure row, its items by stage when open, and a way to the board. */
export function PersonLoadRow({
  person,
  scale,
  expanded,
  onToggle,
  onShowOnBoard,
  now,
  isSelected,
  onSelect,
  onIntent,
}: {
  person: PersonLoad<EnvironmentIssueEntry>;
  /** The busiest row's item count, which fills a bar. */
  scale: number;
  expanded: boolean;
  onToggle: () => void;
  onShowOnBoard: () => void;
  now: number;
  isSelected: (entry: EnvironmentIssueEntry) => boolean;
  onSelect: (entry: IssueRowTarget) => void;
  onIntent?: ((entry: IssueRowTarget | null) => void) | undefined;
}) {
  const gt = useGT();
  const sentence = useLoadSentence();
  const stageName = useStageName();
  const regionId = useId();
  const name = person.login === null ? gt`Unassigned` : person.name;
  const Chevron = expanded ? ChevronDownIcon : ChevronRightIcon;
  return (
    <li className="rounded-lg border border-border" data-person={person.key}>
      <div className="flex items-start gap-2 p-2">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={regionId}
          onClick={onToggle}
          className="flex min-w-0 flex-1 flex-col gap-1.5 rounded-md p-1 text-left hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span className="flex min-w-0 items-center gap-2 text-sm">
            <Chevron aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            <PersonDot person={person} />
            <span className="truncate font-medium text-foreground">{name}</span>
            {person.me ? <span className="shrink-0 text-xs font-medium">{gt`(You)`}</span> : null}
            {person.weight === null ? null : (
              <span
                data-weight={person.weight}
                className={cn(
                  "shrink-0 rounded border px-1 text-3xs font-medium",
                  person.weight === "heavy"
                    ? "border-warning text-foreground"
                    : "border-border text-muted-foreground",
                )}
              >
                {person.weight === "heavy" ? gt`Heavy` : gt`Light`}
              </span>
            )}
          </span>
          <span className="text-xs tabular-nums text-muted-foreground">{sentence(person)}</span>
          <LoadBar load={person} scale={scale} />
          <Signals person={person} />
        </button>
        <Button
          size="xs"
          variant="outline"
          aria-label={gt`Show ${{ name }} on board`}
          onClick={onShowOnBoard}
        >
          <KanbanIcon aria-hidden className="size-3.5" />
          {gt`Show on board`}
        </Button>
      </div>
      {expanded ? (
        <div
          id={regionId}
          role="region"
          aria-label={gt`${{ name }}'s items`}
          className="flex flex-col gap-3 border-t border-border p-3"
        >
          {PEOPLE_STAGES.filter((stage) => person.stages[stage].length > 0).map((stage) => (
            <section key={stage} className="flex flex-col gap-1">
              <h3 className="text-xs font-medium text-muted-foreground">
                {stageName(stage)}{" "}
                <span className="tabular-nums">({person.stages[stage].length})</span>
              </h3>
              <ul className="flex flex-col gap-1">
                {person.stages[stage].map((entry) => (
                  <li key={`${entry.environmentId}:${entry.scope}:${entry.key}`}>
                    <CompactCard
                      entry={entry}
                      now={now}
                      selected={isSelected(entry)}
                      onSelect={onSelect}
                      onIntent={onIntent}
                    />
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      ) : null}
    </li>
  );
}
