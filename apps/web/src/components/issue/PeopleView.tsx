import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import type { AzureDevOpsIterationTeam, IssueBoard } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { useLocalStorage } from "~/hooks/useLocalStorage";
import { issueHistoryKey, useBoardHistory } from "~/state/issueHistory";

import { Button } from "../ui/button";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { sizeOf } from "./boardHistory.logic";
import { boardItems, mergeBoards, typeStateCategory } from "./issueBoard.logic";
import { AssigneeChoice, BOARD_ASSIGNEE_KEY } from "./IssuesBoard";
import type { IssueRowTarget } from "./IssueRow";
import { peopleLoad, sortPeople, type PeopleSort } from "./peopleView.logic";
import { LoadBar, PersonLoadRow, useLoadSentence } from "./PersonLoadRow";

export interface PeopleViewProps {
  /** Every loaded row; only the sprint team's Azure DevOps rows are counted. */
  readonly rows: ReadonlyArray<EnvironmentIssueEntry>;
  readonly boards: ReadonlyArray<IssueBoard>;
  readonly boardsLoading: boolean;
  /** The current-sprint filter's team, whose scope the sprint's items are in. */
  readonly iterationTeamFilter: AzureDevOpsIterationTeam | undefined;
  /** Under "open", finished work was never read. */
  readonly status: "open" | "closed" | "all";
  readonly isSelected: (entry: EnvironmentIssueEntry) => boolean;
  readonly onSelect: (entry: IssueRowTarget) => void;
  readonly onIntent?: ((entry: IssueRowTarget | null) => void) | undefined;
  readonly moreAvailable: boolean;
  readonly loadingMore: boolean;
  readonly onLoadMore: () => void;
  /** Switches the page to the board, whose assignee pick this view has just set. */
  readonly onShowOnBoard: () => void;
  readonly now?: number | undefined;
}

type PointOfView = "team" | "you";

/**
 * The sprint from each developer's side: one row per assignee with their load by stage and the
 * signals worth a look. Read-only; a card opens the detail pane and a row leads to the board.
 */
export function PeopleView(props: PeopleViewProps) {
  const gt = useGT();
  const sentence = useLoadSentence();
  const [openedAt] = useState(() => Date.now());
  const now = props.now ?? openedAt;
  const [pov, setPov] = useState<PointOfView>("team");
  const [sort, setSort] = useState<PeopleSort>("load");
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [, setBoardPick] = useLocalStorage(BOARD_ASSIGNEE_KEY, null, AssigneeChoice);

  const board = mergeBoards(props.boards);
  const team = props.iterationTeamFilter;
  // Other trackers ignore the sprint filter, so only Azure DevOps rows in the team's scope count.
  const rows = props.rows.filter(
    (row) =>
      row.tracker === "azure-devops" &&
      (team === undefined ||
        (row.host.toLowerCase() === team.host.toLowerCase() &&
          row.scope.toLowerCase() === team.scope.toLowerCase())),
  );
  const history = useBoardHistory(rows, rows.length > 0);
  const load = peopleLoad({
    items: boardItems(rows, board),
    categoryOf: (row) => typeStateCategory(board, row),
    sizeOf: (row) => sizeOf(history.byKey.get(issueHistoryKey(row))),
    viewer: board?.viewer,
    now,
  });
  const sorted = sortPeople(load.people, sort);
  const shown = pov === "you" ? sorted.filter((person) => person.me) : sorted;
  const scale = Math.max(0, ...load.people.map((person) => person.count));
  const toggle = (key: string) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  return (
    <section aria-label={gt`People`} className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3 rounded-lg border border-border p-3">
        <div className="flex min-w-48 flex-1 flex-col gap-1.5">
          <h2 className="text-sm font-medium">
            {gt`Team load`}{" "}
            <span className="font-normal text-muted-foreground">
              {gt`· ${{ count: load.people.filter((person) => person.login !== null).length }} people`}
            </span>
          </h2>
          <p role="status" className="text-xs tabular-nums text-muted-foreground">
            {sentence(load.team)}
          </p>
          <LoadBar load={load.team} scale={load.team.count} />
          <p className="text-3xs text-muted-foreground">
            {load.median === null
              ? gt`Too few people to compare loads.`
              : gt`Heavy and Light compare open items with the team median of ${{ median: load.median }}.`}
          </p>
        </div>
        <ToggleGroup
          aria-label={gt`Point of view`}
          value={[pov]}
          onValueChange={(next) => {
            const picked = next[0];
            if (picked !== "team" && picked !== "you") return;
            setPov(picked);
            const mine = load.people.find((person) => person.me);
            if (picked === "you" && mine) setExpanded((current) => new Set(current).add(mine.key));
          }}
        >
          <Toggle value="team">{gt`Team`}</Toggle>
          <Toggle value="you">{gt`You`}</Toggle>
        </ToggleGroup>
        {pov === "team" ? (
          <ToggleGroup
            aria-label={gt`Sort people`}
            value={[sort]}
            onValueChange={(next) => {
              const picked = next[0];
              if (picked === "load" || picked === "name") setSort(picked);
            }}
          >
            <Toggle value="load">{gt`By load`}</Toggle>
            <Toggle value="name">{gt`By name`}</Toggle>
          </ToggleGroup>
        ) : null}
      </div>
      {props.status === "open" ? (
        <p className="px-1 text-xs text-muted-foreground">
          {gt`The Open filter leaves finished work unread, so Done counts none; pick All to include it.`}
        </p>
      ) : null}
      {props.moreAvailable ? (
        <div className="flex items-center gap-2 px-1 text-xs text-muted-foreground">
          <span>{gt`Counts cover the ${{ count: rows.length }} items loaded so far.`}</span>
          <Button
            size="xs"
            variant="outline"
            disabled={props.loadingMore}
            onClick={props.onLoadMore}
          >
            {props.loadingMore ? gt`Loading…` : gt`Load more`}
          </Button>
        </div>
      ) : null}
      {shown.length === 0 ? (
        <p className="px-1 text-sm text-muted-foreground">
          {pov === "team"
            ? gt`No work items in this sprint.`
            : board?.viewer === undefined
              ? props.boardsLoading
                ? gt`Finding your account…`
                : gt`Couldn't tell which account is yours.`
              : gt`Nothing in this sprint is assigned to you.`}
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {shown.map((person) => (
            <PersonLoadRow
              key={person.key}
              person={person}
              scale={scale}
              expanded={expanded.has(person.key)}
              onToggle={() => toggle(person.key)}
              onShowOnBoard={() => {
                setBoardPick(person.key);
                props.onShowOnBoard();
              }}
              now={now}
              isSelected={props.isSelected}
              onSelect={props.onSelect}
              onIntent={props.onIntent}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
