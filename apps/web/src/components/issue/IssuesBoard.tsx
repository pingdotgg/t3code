import { Badge } from "../ui/badge";
import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import type { IssueActor, IssueBoard, IssueChildren, IssueChildTask } from "@t3tools/contracts";
import {
  BookOpenIcon,
  BugIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleDotIcon,
  CornerLeftUpIcon,
  CrownIcon,
  HourglassIcon,
  KanbanIcon,
  FlaskConicalIcon,
  ListChecksIcon,
  PlayIcon,
  Rows3Icon,
  SquareCheckIcon,
  TrophyIcon,
  UserRoundIcon,
  UsersIcon,
  type LucideIcon,
} from "lucide-react";
import { plural, part, T, useGT, Var } from "gt-react";
import {
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type ReactNode,
} from "react";

import * as Schema from "effect/Schema";

import { useLocalStorage } from "~/hooks/useLocalStorage";
import { cn } from "~/lib/utils";

import { Button } from "../ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../ui/empty";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import {
  boardItems,
  boardPeople,
  chooseBoardTeam,
  clampBoardFocus,
  columnIdleCounts,
  filterBoardPerson,
  idleDays,
  isViewer,
  layoutBoard,
  mergeBoards,
  moveBoardFocus,
  type BoardColumn,
  type BoardGridKey,
  type BoardGridPosition,
  type BoardPlacement,
  type BoardSort,
  type BoardLayout,
  personDisplayName,
  personInitials,
} from "./issueBoard.logic";
import {
  columnAccentClass,
  columnTones,
  personTintClass,
  priorityDotClass,
  priorityEdgeClass,
  typeIconClass,
} from "./issueBoardColors";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { IssueAgentBadge } from "./IssueAgentBadge";
import type { AgentBadge } from "./issueAgent.logic";
import type { IssueRowTarget } from "./IssueRow";

/** Cards drawn per cell before "+N more"; a finished column draws fewer, newest first. */
const CELL_LIMIT = 25;
const FINISHED_CELL_LIMIT = 8;
/** About what two lines of a card hold; a longer title shows in full on hover. */
const CLAMPED_TITLE_LENGTH = 60;

/** A work item type's icon, by its lowercased name; the sidebar's sprint cards share it. */
export const TYPE_ICONS: Readonly<Record<string, LucideIcon>> = {
  "user story": BookOpenIcon,
  "product backlog item": BookOpenIcon,
  requirement: BookOpenIcon,
  bug: BugIcon,
  task: SquareCheckIcon,
  "test case": FlaskConicalIcon,
  "test suite": FlaskConicalIcon,
  "test plan": FlaskConicalIcon,
  epic: CrownIcon,
  feature: TrophyIcon,
};

/**
 * A card's assignee: initials on the person's own tint, their full name on hover and to a
 * screen reader; a dashed empty circle when nobody is assigned.
 */
export function PersonAvatar({
  actor,
  me = false,
}: {
  actor: IssueActor | undefined;
  /** The signed-in account: a ring, and "You" in words beside it. */
  me?: boolean;
}) {
  const gt = useGT();
  const name = actor === undefined ? null : personDisplayName(actor.name, actor.login);
  const label =
    name === null ? gt`Unassigned` : me ? gt`Assigned to you` : gt`Assigned to ${{ name }}`;
  const avatar = (
    <SharedTooltipTrigger
      label={name === null ? label : me ? gt`${{ name }} (you)` : name}
      render={
        <span
          className={cn(
            "flex size-5 shrink-0 items-center justify-center rounded-full font-medium",
            actor === undefined
              ? "border border-dashed border-muted-foreground/60"
              : personTintClass(actor.login),
            me && "ring-2 ring-primary ring-offset-1 ring-offset-background",
          )}
        />
      }
    >
      {actor === undefined ? null : (
        <span aria-hidden>{personInitials(actor.name, actor.login)}</span>
      )}
      <span className="sr-only">{label}</span>
    </SharedTooltipTrigger>
  );
  return me ? (
    <span className="inline-flex shrink-0 items-center gap-1">
      {avatar}
      <span aria-hidden className="font-medium text-foreground">
        {gt`You`}
      </span>
    </span>
  ) : (
    avatar
  );
}

/** A small avatar in a menu, beside the person's name, so it needs no words of its own. */
export function PersonDot({ person }: { person: { login: string | null; initials: string } }) {
  return (
    <span
      aria-hidden
      className={cn(
        "flex size-5 shrink-0 items-center justify-center rounded-full text-3xs font-medium",
        person.login === null
          ? "border border-dashed border-muted-foreground/60"
          : personTintClass(person.login),
      )}
    >
      {person.initials}
    </span>
  );
}

export interface IssuesBoardProps {
  /** Every loaded row, in the listing's order. */
  readonly rows: ReadonlyArray<EnvironmentIssueEntry>;
  readonly boards: ReadonlyArray<IssueBoard>;
  readonly boardsLoading: boolean;
  readonly boardsFailed: boolean;
  /** The team the viewer picked, remembered between visits. */
  readonly team: string | null;
  readonly onTeam: (team: string) => void;
  /** The current-sprint filter's team, which names the board when nothing was picked. */
  readonly iterationTeam: string | null;
  /** The area paths the list is filtered to; one that names a team opens that team's board. */
  readonly areaPaths?: ReadonlyArray<string>;
  readonly isSelected: (entry: EnvironmentIssueEntry) => boolean;
  readonly onSelect: (entry: IssueRowTarget) => void;
  readonly onIntent?: ((entry: IssueRowTarget | null) => void) | undefined;
  readonly progressOf: (entry: EnvironmentIssueEntry) => { done: number; total: number } | null;
  /** A story's tasks, listed under its card rather than as cards of their own. */
  readonly tasksOf?: ((entry: EnvironmentIssueEntry) => IssueChildren | undefined) | undefined;
  readonly isTaskSelected?:
    | ((entry: EnvironmentIssueEntry, task: IssueChildTask) => boolean)
    | undefined;
  readonly onOpenTask?: ((entry: EnvironmentIssueEntry, task: IssueChildTask) => void) | undefined;
  /** The list's state filter: under "open", finished work was never read. */
  readonly status: "open" | "closed" | "all";
  readonly moreAvailable: boolean;
  readonly loadingMore: boolean;
  readonly onLoadMore: () => void;
  /** Priority rows, or one row of whole columns ordered by `sort`; both remembered. */
  readonly grouped: boolean;
  readonly onGrouped: (grouped: boolean) => void;
  readonly sort: BoardSort;
  readonly onSort: (sort: BoardSort) => void;
  /** Whether a story's tasks list under it; the toggle shows where `onShowTasks` is given. */
  readonly showTasks?: boolean | undefined;
  readonly onShowTasks?: ((show: boolean) => void) | undefined;
  /** Whether a story's test cases list under it, beside its tasks. */
  readonly showTests?: boolean | undefined;
  readonly onShowTests?: ((show: boolean) => void) | undefined;
  /** Clears the search, label, assignee, type and area filters; absent when none is set. */
  readonly onClearFilters?: (() => void) | undefined;
  /** The time idle work is measured from; the time the board opened when absent. */
  readonly now?: number | undefined;
  /** What the card's linked agent threads are doing; no badge when absent. */
  readonly agentBadgeOf?: ((entry: EnvironmentIssueEntry) => AgentBadge | null) | undefined;
  /** Starts or reopens the item's agent thread; the card offers "Work on this" when given. */
  readonly onWorkOn?: ((entry: EnvironmentIssueEntry) => void) | undefined;
  /** Drawn at the end of the board's toolbar. */
  readonly toolbarEnd?: ReactNode;
  /**
   * A strip under each open column's header, made from every column's cards. It is the header
   * cell's second stop for the arrow keys, so it takes that stop's focus props.
   */
  readonly columnStrip?:
    | ((
        columns: ReadonlyArray<{
          readonly column: BoardColumn;
          readonly items: ReadonlyArray<EnvironmentIssueEntry>;
        }>,
      ) => (index: number, focus: BoardFocusProps) => ReactNode)
    | undefined;
  /** A column's own card order in place of the board's, such as oldest first; undefined keeps it. */
  readonly columnOrder?:
    | ((
        column: BoardColumn,
      ) => ((left: EnvironmentIssueEntry, right: EnvironmentIssueEntry) => number) | undefined)
    | undefined;
}

/** What makes an element one stop of the board's arrow-key grid. */
export interface BoardFocusProps {
  readonly "data-board-pos": string;
  readonly tabIndex: number;
  readonly onFocus: () => void;
}

/** The layout with each column's cells in that column's own order, where it has one. */
function orderColumns<T>(
  layout: BoardLayout<T>,
  orderOf: ((column: BoardColumn) => ((left: T, right: T) => number) | undefined) | undefined,
): BoardLayout<T> {
  const orders = layout.columns.map((column) => orderOf?.(column));
  if (orders.every((order) => order === undefined)) return layout;
  return {
    ...layout,
    lanes: layout.lanes.map((lane) => ({
      ...lane,
      cells: lane.cells.map((cell, index) => {
        const order = orders[index];
        return order === undefined ? cell : cell.toSorted((a, b) => order(a.item, b.item));
      }),
    })),
  };
}

const BOARD_SORTS: ReadonlyArray<BoardSort> = ["priority", "created", "changed"];

/** Where the board remembers its one-person pick, which the people view also sets. */
export const BOARD_ASSIGNEE_KEY = "t3.issues.boardAssignee";
export const AssigneeChoice = Schema.NullOr(Schema.String.check(Schema.isMaxLength(320)));

export function IssuesBoard(props: IssuesBoardProps) {
  const gt = useGT();
  const [openedAt] = useState(() => Date.now());
  const now = props.now ?? openedAt;
  const board = mergeBoards(props.boards);
  const teamName = chooseBoardTeam(
    board,
    props.rows,
    [props.team],
    [props.iterationTeam],
    props.areaPaths ?? [],
  );
  // One person's cards, picked here and remembered; a pick that left the listing, or a board of
  // one person's work, shows everyone.
  const [personPick, setPersonPick] = useLocalStorage(BOARD_ASSIGNEE_KEY, null, AssigneeChoice);
  const onBoard = boardItems(props.rows, board);
  const people = boardPeople(onBoard, board?.viewer);
  const person =
    people.length > 1 ? (people.find((entry) => entry.key === personPick) ?? null) : null;
  const layout = orderColumns(
    layoutBoard(filterBoardPerson(onBoard, person?.key ?? null), board, teamName, {
      grouped: props.grouped,
      sort: props.sort,
    }),
    props.columnOrder,
  );
  const strip = props.columnStrip?.(
    layout.columns.map((column, index) => ({
      column,
      items: layout.lanes.flatMap((lane) => (lane.cells[index] ?? []).map((cell) => cell.item)),
    })),
  );
  const grouped = layout.grouped;
  const idleCounts = columnIdleCounts(layout, now);
  const tones = columnTones(layout.columns);
  // Without rows there is no row-header column; positions keep column 0 for it, empty.
  const firstColumn = grouped ? 2 : 1;
  const sortLabel = (sort: BoardSort) =>
    sort === "priority" ? gt`Priority` : sort === "created" ? gt`Created` : gt`Recently changed`;
  const teams = board?.teams ?? [];

  // The card of the item shown beside the board, wherever it sits.
  const selected = (() => {
    for (const [laneIndex, lane] of layout.lanes.entries()) {
      for (const [columnIndex, cell] of lane.cells.entries()) {
        const index = cell.findIndex((placement) => props.isSelected(placement.item));
        if (index >= 0) {
          return {
            laneIndex,
            columnIndex,
            index,
            cellKey: `${lane.key}\u0000${layout.columns[columnIndex]!.key}`,
          };
        }
      }
    }
    return null;
  })();

  // An empty column starts folded, and any column with cards starts open;
  // the viewer's own toggles win. Folded columns leave the grid for a bar of chips above it, so
  // the open ones share the width. A cell draws up to a limit, and always as far as the selected
  // card.
  const [columnToggles, setColumnToggles] = useState<ReadonlyMap<string, boolean>>(new Map());
  // Each folded priority row, with the card selected when it was folded. A row opens again while
  // it holds a card selected since, so the panel's item always has its card on the board.
  const [foldedLanes, setFoldedLanes] = useState<ReadonlyMap<string, string | null>>(new Map());
  const selectedItem =
    selected === null
      ? null
      : layout.lanes[selected.laneIndex]!.cells[selected.columnIndex]![selected.index]!.item;
  const selectedId =
    selectedItem === null
      ? null
      : `${selectedItem.environmentId}:${selectedItem.projectId}:${selectedItem.key}`;
  const laneIsFolded = (laneKey: string, laneIndex: number) =>
    grouped &&
    foldedLanes.has(laneKey) &&
    (selected?.laneIndex !== laneIndex || foldedLanes.get(laneKey) === selectedId);
  const [openCells, setOpenCells] = useState<ReadonlySet<string>>(new Set());
  const columnFolded = (column: BoardColumn, index: number) =>
    columnToggles.get(column.key) ?? (layout.columnCounts[index] ?? 0) === 0;
  // The grid's columns, by index into the layout; a column's grid position is its place here.
  const openColumns = layout.columns.flatMap((column, index) =>
    columnFolded(column, index) ? [] : [index],
  );
  const foldedColumns = layout.columns.flatMap((column, index) =>
    columnFolded(column, index) ? [index] : [],
  );
  const columnsRef = useRef<HTMLDivElement>(null);
  // A toggle unmounts what was pressed, so focus moves to the column's control in its new place:
  // its chip once folded, its header once open.
  const toggleColumn = (column: BoardColumn, folded: boolean) => {
    setColumnToggles((current) => new Map(current).set(column.key, !folded));
    const control = `[data-column-toggle="${folded ? "header" : "chip"}"]`;
    requestAnimationFrame(() =>
      columnsRef.current
        ?.querySelector<HTMLElement>(`${control}[data-column-key="${CSS.escape(column.key)}"]`)
        ?.focus(),
    );
  };
  // The folded columns' chips are one tab stop; arrow keys move along them.
  const [chipFocus, setChipFocus] = useState(0);
  const chipStop = Math.min(chipFocus, Math.max(foldedColumns.length - 1, 0));
  const onChipKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const chips = [...event.currentTarget.querySelectorAll<HTMLElement>("button")];
    const at = chips.indexOf(event.target as HTMLElement);
    if (at < 0) return;
    const to =
      event.key === "ArrowLeft"
        ? Math.max(at - 1, 0)
        : event.key === "ArrowRight"
          ? Math.min(at + 1, chips.length - 1)
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? chips.length - 1
              : null;
    if (to === null) return;
    event.preventDefault();
    setChipFocus(to);
    chips[to]?.focus();
  };
  const columnToggleLabel = (folded: boolean, column: string, count: number, idle: number) =>
    idle > 0
      ? folded
        ? gt`Expand column ${{ column }}, ${{ count }} items, ${{ idle }} with no change in a week`
        : gt`Collapse column ${{ column }}, ${{ count }} items, ${{ idle }} with no change in a week`
      : folded
        ? gt`Expand column ${{ column }}, ${{ count }} items`
        : gt`Collapse column ${{ column }}, ${{ count }} items`;

  const cellLimit = (column: BoardColumn, cellKey: string) =>
    openCells.has(cellKey)
      ? Number.POSITIVE_INFINITY
      : Math.max(
          column.kind === "outgoing" ? FINISHED_CELL_LIMIT : CELL_LIMIT,
          selected?.cellKey === cellKey ? selected.index + 1 : 0,
        );

  // How many focusables each grid cell holds, for the arrow keys: the header row's column
  // toggles, each lane's toggle, then the cards and any "+N more" of each cell.
  const counts: number[][] = [
    [0, ...openColumns.map(() => (strip ? 2 : 1))],
    ...layout.lanes.map((lane, laneIndex) => [
      grouped ? 1 : 0,
      ...openColumns.map((index) => {
        const cell = lane.cells[index] ?? [];
        const column = layout.columns[index]!;
        if (laneIsFolded(lane.key, laneIndex)) return 0;
        const limit = cellLimit(column, `${lane.key}\u0000${column.key}`);
        return Math.min(cell.length, limit) + (cell.length > limit ? 1 : 0);
      }),
    ]),
  ];
  const [focusState, setFocus] = useState<BoardGridPosition | null>(null);
  // Until the viewer moves, the board's tab stop is the card shown beside it, when drawn.
  const selectedPosition = selected === null ? -1 : openColumns.indexOf(selected.columnIndex);
  const selectedAt =
    selected !== null &&
    selectedPosition >= 0 &&
    selected.index < (counts[selected.laneIndex + 1]?.[selectedPosition + 1] ?? 0)
      ? { row: selected.laneIndex + 1, column: selectedPosition + 1, index: selected.index }
      : null;
  const focus = clampBoardFocus(counts, focusState ?? selectedAt);
  const gridRef = useRef<HTMLDivElement>(null);

  const focusAt = (position: BoardGridPosition) => {
    setFocus(position);
    gridRef.current
      ?.querySelector<HTMLElement>(
        `[data-board-pos="${position.row}:${position.column}:${position.index}"]`,
      )
      ?.focus();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = (event.target as HTMLElement).closest<HTMLElement>("[data-board-pos]");
    if (target === null) return;
    const [row = 0, column = 0, index = 0] = (target.dataset.boardPos ?? "").split(":").map(Number);
    const ctrl = event.ctrlKey || event.metaKey;
    const key: BoardGridKey | null =
      event.key === "Home" || event.key === "End"
        ? ctrl
          ? event.key === "Home"
            ? "CtrlHome"
            : "CtrlEnd"
          : event.key
        : event.key === "ArrowUp" ||
            event.key === "ArrowDown" ||
            event.key === "ArrowLeft" ||
            event.key === "ArrowRight"
          ? event.key
          : null;
    if (key === null || event.altKey) return;
    event.preventDefault();
    const next = moveBoardFocus(counts, { row, column, index }, key);
    if (next !== null) focusAt(next);
  };
  const focusProps = (row: number, column: number, index: number) => ({
    "data-board-pos": `${row}:${column}:${index}`,
    tabIndex:
      focus !== null && focus.row === row && focus.column === column && focus.index === index
        ? 0
        : -1,
    onFocus: () => setFocus({ row, column, index }),
  });

  const columnTemplate = [
    ...(grouped ? ["minmax(6.5rem, max-content)"] : []),
    // The open columns share the width, so titles wrap less; past a narrow floor the board scrolls.
    ...openColumns.map(() => "minmax(14rem, 1fr)"),
  ].join(" ");

  const closedUnread = props.status === "open";

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-1 text-xs text-muted-foreground">
        {teams.length > 1 && teamName !== null ? (
          <Menu>
            <MenuTrigger
              aria-label={gt`Board team: ${{ team: teamName }}`}
              render={<Button size="xs" variant="outline" />}
            >
              <UsersIcon aria-hidden className="size-3.5" />
              <span className="truncate">{teamName}</span>
            </MenuTrigger>
            <MenuPopup align="start">
              <MenuRadioGroup value={teamName} onValueChange={(next) => props.onTeam(String(next))}>
                {teams.map((team) => (
                  <MenuRadioItem key={team.name} value={team.name}>
                    {team.name}
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuPopup>
          </Menu>
        ) : teamName !== null ? (
          <span className="inline-flex items-center gap-1">
            <UsersIcon aria-hidden className="size-3.5" />
            {teamName}
          </span>
        ) : null}
        <Menu>
          <MenuTrigger render={<Button size="xs" variant="outline" />}>
            <Rows3Icon aria-hidden className="size-3.5" />
            {grouped ? (
              <T>Rows: Priority</T>
            ) : (
              <span>{gt`Sort: ${{ sort: sortLabel(props.sort) }}`}</span>
            )}
          </MenuTrigger>
          <MenuPopup align="start">
            <MenuCheckboxItem
              checked={grouped}
              closeOnClick={false}
              onCheckedChange={(next) => props.onGrouped(next)}
            >
              <T>Group by priority</T>
            </MenuCheckboxItem>
            {grouped ? null : (
              <>
                <MenuSeparator />
                <MenuGroup>
                  <MenuGroupLabel>
                    <T>Sort cards in each column</T>
                  </MenuGroupLabel>
                  <MenuRadioGroup
                    value={props.sort}
                    onValueChange={(next) => props.onSort(next as BoardSort)}
                  >
                    {BOARD_SORTS.map((sort) => (
                      <MenuRadioItem key={sort} value={sort}>
                        {sort === "priority"
                          ? gt`Priority, then newest`
                          : sort === "created"
                            ? gt`Created, newest first`
                            : gt`Recently changed`}
                      </MenuRadioItem>
                    ))}
                  </MenuRadioGroup>
                </MenuGroup>
              </>
            )}
          </MenuPopup>
        </Menu>
        {props.onShowTasks !== undefined && props.tasksOf !== undefined ? (
          <Button
            size="xs"
            variant="outline"
            aria-pressed={props.showTasks !== false}
            onClick={() => props.onShowTasks?.(props.showTasks === false)}
          >
            <ListChecksIcon aria-hidden className="size-3.5" />
            {props.showTasks === false ? gt`Tasks: Hidden` : gt`Tasks: Shown`}
          </Button>
        ) : null}
        {props.onShowTests !== undefined && props.tasksOf !== undefined ? (
          <Button
            size="xs"
            variant="outline"
            aria-pressed={props.showTests !== false}
            onClick={() => props.onShowTests?.(props.showTests === false)}
          >
            <FlaskConicalIcon aria-hidden className="size-3.5" />
            {props.showTests === false ? gt`Tests: Hidden` : gt`Tests: Shown`}
          </Button>
        ) : null}
        {people.length > 1 ? (
          <Menu>
            <MenuTrigger render={<Button size="xs" variant="outline" />}>
              {person === null ? (
                <UserRoundIcon aria-hidden className="size-3.5" />
              ) : (
                <PersonDot person={person} />
              )}
              <span className="max-w-40 truncate">
                {person === null
                  ? gt`Assignee: Anyone`
                  : person.login === null
                    ? gt`Assignee: Unassigned`
                    : person.me
                      ? gt`Assignee: Only mine`
                      : gt`Assignee: ${{ name: person.name }}`}
              </span>
            </MenuTrigger>
            <MenuPopup align="start">
              <MenuRadioGroup
                value={person?.key ?? ""}
                onValueChange={(next) => setPersonPick(next === "" ? null : String(next))}
              >
                <MenuRadioItem value="">
                  <span className="flex min-w-0 flex-1 items-center gap-2">
                    <UserRoundIcon aria-hidden className="size-4 shrink-0" />
                    <T>Anyone</T>
                    <span className="ml-auto pl-3 tabular-nums text-muted-foreground">
                      {onBoard.length}
                    </span>
                  </span>
                </MenuRadioItem>
                {people.map((entry) => (
                  <MenuRadioItem key={entry.key} value={entry.key}>
                    <span className="flex min-w-0 flex-1 items-center gap-2">
                      <PersonDot person={entry} />
                      <span className="truncate">
                        {entry.login === null
                          ? gt`Unassigned`
                          : entry.me
                            ? gt`Only mine`
                            : entry.name}
                      </span>
                      <span className="ml-auto pl-3 tabular-nums text-muted-foreground">
                        {entry.count}
                      </span>
                    </span>
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuPopup>
          </Menu>
        ) : null}
        <span role="status" className="tabular-nums">
          {person !== null
            ? gt`${plural(
                { count: onBoard.length },
                {
                  one: part`${{ shown: layout.total }} of ${{ count: onBoard.length }} item`,
                  other: part`${{ shown: layout.total }} of ${{ count: onBoard.length }} items`,
                },
              )}`
            : props.moreAvailable
              ? gt`${plural(
                  { count: layout.total },
                  {
                    one: part`${{ count: layout.total }} item loaded, more available`,
                    other: part`${{ count: layout.total }} items loaded, more available`,
                  },
                )}`
              : gt`${plural(
                  { count: layout.total },
                  {
                    one: part`${{ count: layout.total }} item`,
                    other: part`${{ count: layout.total }} items`,
                  },
                )}`}
        </span>
        {props.moreAvailable ? (
          <Button
            size="xs"
            variant="outline"
            disabled={props.loadingMore}
            onClick={props.onLoadMore}
          >
            {props.loadingMore ? <T>Loading…</T> : <T>Load more</T>}
          </Button>
        ) : null}
        {props.boardsLoading && board === null ? (
          <span>
            <T>Reading board columns…</T>
          </span>
        ) : null}
        {props.boardsFailed && !layout.fromBoard ? (
          <span>
            <T>Board columns couldn't be read, so columns are states.</T>
          </span>
        ) : null}
        {props.toolbarEnd}
      </div>

      {layout.total === 0 ? (
        <Empty>
          <EmptyMedia variant="icon">
            <KanbanIcon aria-hidden />
          </EmptyMedia>
          <EmptyHeader>
            <EmptyTitle>
              <T>No work items under these filters</T>
            </EmptyTitle>
            <EmptyDescription>
              {props.onClearFilters ? (
                <T>Clear the filters to see the rest of the board.</T>
              ) : (
                <T>Nothing here matches the state, sprint and people chosen.</T>
              )}
            </EmptyDescription>
          </EmptyHeader>
          {props.onClearFilters ? (
            <EmptyContent>
              <Button variant="outline" onClick={props.onClearFilters}>
                <T>Clear filters</T>
              </Button>
            </EmptyContent>
          ) : null}
        </Empty>
      ) : (
        <div ref={columnsRef} className="flex min-w-0 flex-col gap-2">
          {foldedColumns.length > 0 ? (
            <div
              role="toolbar"
              aria-label={gt`Folded columns`}
              onKeyDown={onChipKeyDown}
              data-board-folded
              className="flex flex-wrap items-center gap-1.5"
            >
              {foldedColumns.map((index, chip) => {
                const column = layout.columns[index]!;
                const count = layout.columnCounts[index] ?? 0;
                const idle = idleCounts[index] ?? 0;
                return (
                  <button
                    key={column.key}
                    type="button"
                    data-column-toggle="chip"
                    data-column-key={column.key}
                    tabIndex={chip === chipStop ? 0 : -1}
                    onFocus={() => setChipFocus(chip)}
                    aria-expanded={false}
                    aria-label={columnToggleLabel(true, column.name, count, idle)}
                    onClick={() => toggleColumn(column, true)}
                    className={cn(
                      "inline-flex h-6 max-w-56 items-center gap-1 rounded-md border border-t-2 border-border/70 bg-muted/40 pr-2 pl-1.5 text-xs text-foreground/80 hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      columnAccentClass(tones[index]!),
                    )}
                  >
                    <ChevronRightIcon aria-hidden className="size-3 shrink-0 opacity-60" />
                    <span className="min-w-0 truncate font-medium">{column.name}</span>
                    <span aria-hidden className="text-muted-foreground">
                      ·
                    </span>
                    <span className="shrink-0 tabular-nums text-muted-foreground">{count}</span>
                    {idle > 0 ? (
                      <span className="inline-flex shrink-0 items-center gap-0.5 text-3xs tabular-nums text-muted-foreground">
                        <HourglassIcon aria-hidden className="size-3" />
                        {idle}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          ) : null}
          <div className="overflow-x-auto pb-2">
            <div
              ref={gridRef}
              role="grid"
              aria-label={gt`Work items board`}
              aria-rowcount={layout.lanes.length + 1}
              aria-colcount={openColumns.length + firstColumn - 1}
              className="grid gap-1.5"
              style={{ gridTemplateColumns: columnTemplate }}
              onKeyDown={onKeyDown}
            >
              <div role="row" aria-rowindex={1} className="col-span-full grid grid-cols-subgrid">
                {/* The cell holds the lane column's place; only its name is hidden. */}
                {grouped ? (
                  <div
                    role="columnheader"
                    aria-colindex={1}
                    className="sticky left-0 z-10 bg-background"
                  >
                    <span className="sr-only">
                      <T>Priority</T>
                    </span>
                  </div>
                ) : null}
                {openColumns.map((index, position) => {
                  const column = layout.columns[index]!;
                  const count = layout.columnCounts[index] ?? 0;
                  const idle = idleCounts[index] ?? 0;
                  return (
                    <div
                      key={column.key}
                      role="columnheader"
                      aria-colindex={position + firstColumn}
                      className={cn("min-w-0 border-t-2", columnAccentClass(tones[index]!))}
                    >
                      <button
                        type="button"
                        {...focusProps(0, position + 1, 0)}
                        data-column-toggle="header"
                        data-column-key={column.key}
                        aria-expanded
                        aria-label={columnToggleLabel(false, column.name, count, idle)}
                        onClick={() => toggleColumn(column, false)}
                        className="flex w-full min-w-0 items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-xs font-medium text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      >
                        <ChevronDownIcon aria-hidden className="size-3.5 shrink-0" />
                        <span className="min-w-0 truncate">{column.name}</span>
                        <span className="shrink-0 rounded-full bg-muted px-1.5 text-3xs tabular-nums text-muted-foreground">
                          {count}
                        </span>
                        {idle > 0 ? (
                          <SharedTooltipTrigger
                            label={gt`${{ idle }} with no change in a week`}
                            render={
                              <span className="inline-flex shrink-0 items-center gap-0.5 text-3xs font-normal tabular-nums text-muted-foreground" />
                            }
                          >
                            <HourglassIcon aria-hidden className="size-3" />
                            {idle}
                          </SharedTooltipTrigger>
                        ) : null}
                      </button>
                      {strip ? strip(index, focusProps(0, position + 1, 1)) : null}
                    </div>
                  );
                })}
              </div>

              {layout.lanes.map((lane, laneIndex) => {
                const row = laneIndex + 1;
                const laneFolded = laneIsFolded(lane.key, laneIndex);
                const laneLabel =
                  lane.priority === null
                    ? gt`No priority`
                    : gt`Priority ${{ priority: lane.priority }}`;
                return (
                  <div
                    key={lane.key}
                    role="row"
                    aria-rowindex={row + 1}
                    className={cn(
                      "col-span-full grid grid-cols-subgrid",
                      grouped && "border-t border-border/60 pt-1.5",
                    )}
                  >
                    {grouped ? (
                      <div
                        role="rowheader"
                        aria-colindex={1}
                        className="sticky left-0 z-10 min-w-0 bg-background"
                      >
                        <button
                          type="button"
                          {...focusProps(row, 0, 0)}
                          aria-expanded={!laneFolded}
                          aria-label={
                            laneFolded
                              ? gt`Expand ${{ lane: laneLabel }}, ${{ count: lane.count }} items`
                              : gt`Collapse ${{ lane: laneLabel }}, ${{ count: lane.count }} items`
                          }
                          onClick={() =>
                            setFoldedLanes((current) => {
                              const next = new Map(current);
                              if (laneFolded) next.delete(lane.key);
                              else next.set(lane.key, selectedId);
                              return next;
                            })
                          }
                          className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-xs font-medium hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        >
                          {laneFolded ? (
                            <ChevronRightIcon aria-hidden className="size-3.5 shrink-0" />
                          ) : (
                            <ChevronDownIcon aria-hidden className="size-3.5 shrink-0" />
                          )}
                          {lane.priority === null ? null : (
                            <span aria-hidden className={priorityDotClass(lane.priority)!} />
                          )}
                          <span className="whitespace-nowrap">
                            {lane.priority === null ? <T>No priority</T> : `P${lane.priority}`}
                          </span>
                          <span className="rounded-full bg-muted px-1.5 text-3xs tabular-nums text-muted-foreground">
                            {lane.count}
                          </span>
                        </button>
                      </div>
                    ) : null}
                    {openColumns.map((columnIndex, position) => {
                      const cell = lane.cells[columnIndex] ?? [];
                      const column = layout.columns[columnIndex]!;
                      const folded = laneFolded;
                      const cellKey = `${lane.key}\u0000${column.key}`;
                      const limit = cellLimit(column, cellKey);
                      const shown = folded ? [] : cell.slice(0, limit);
                      return (
                        <div
                          key={column.key}
                          role="gridcell"
                          aria-colindex={position + firstColumn}
                          aria-label={
                            grouped
                              ? gt`${{ lane: laneLabel }}, ${{ column: column.name }}, ${{ count: cell.length }} items`
                              : gt`${{ column: column.name }}, ${{ count: cell.length }} items`
                          }
                          className={cn(
                            "flex min-w-0 flex-col gap-1.5 rounded-lg p-1",
                            !folded && "bg-muted/40",
                          )}
                        >
                          {folded ? (
                            cell.length > 0 ? (
                              <span className="px-1 text-center text-3xs tabular-nums text-muted-foreground">
                                {cell.length}
                              </span>
                            ) : null
                          ) : (
                            <>
                              {shown.map((placement, index) => (
                                <WorkableBoardCard
                                  key={`${placement.item.environmentId}:${placement.item.projectId}:${placement.item.key}`}
                                  placement={placement}
                                  selected={props.isSelected(placement.item)}
                                  viewer={board?.viewer}
                                  markNoPriority={!grouped}
                                  progress={props.progressOf(placement.item)}
                                  tasks={listedChildren(
                                    props.tasksOf?.(placement.item),
                                    props.showTasks !== false,
                                    props.showTests !== false,
                                  )}
                                  isTaskSelected={props.isTaskSelected}
                                  onOpenTask={props.onOpenTask}
                                  idle={
                                    column.kind === "in-progress"
                                      ? idleDays(placement.item.updatedAt, now)
                                      : null
                                  }
                                  focus={focusProps(row, position + 1, index)}
                                  onSelect={props.onSelect}
                                  onIntent={props.onIntent}
                                  agentBadge={props.agentBadgeOf?.(placement.item) ?? null}
                                  onWorkOn={props.onWorkOn}
                                />
                              ))}
                              {cell.length > shown.length ? (
                                <button
                                  type="button"
                                  {...focusProps(row, position + 1, shown.length)}
                                  onClick={() =>
                                    setOpenCells((current) => new Set(current).add(cellKey))
                                  }
                                  className="rounded-md px-2 py-1 text-left text-xs text-muted-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                                >
                                  <T>
                                    +<Var>{cell.length - shown.length}</Var> more
                                  </T>
                                </button>
                              ) : null}
                            </>
                          )}
                        </div>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}
      {closedUnread && layout.columns.some((column) => column.kind === "outgoing") ? (
        <p className="px-1 text-xs text-muted-foreground">
          <T>Finished items are not loaded under the Open filter; choose All to see them.</T>
        </p>
      ) : null}
    </div>
  );
}

/** The children the toggles leave on: tasks and test cases each shown or hidden. */
function listedChildren(
  children: IssueChildren | undefined,
  tasks: boolean,
  tests: boolean,
): IssueChildren | undefined {
  if (children === undefined || (tasks && tests)) return tasks || tests ? children : undefined;
  return {
    ...children,
    tasks: children.tasks.filter((child) => (child.kind === "test" ? tests : tasks)),
  };
}

/** A card with its agent badge, and a "Work on this" action shown on hover. */
function WorkableBoardCard({
  onWorkOn,
  tasks,
  isTaskSelected,
  onOpenTask,
  ...card
}: ComponentProps<typeof BoardCard> & {
  onWorkOn: ((entry: EnvironmentIssueEntry) => void) | undefined;
  tasks: IssueChildren | undefined;
  isTaskSelected: IssuesBoardProps["isTaskSelected"];
  onOpenTask: IssuesBoardProps["onOpenTask"];
}) {
  const gt = useGT();
  const entry = card.placement.item;
  const taskList =
    tasks === undefined || tasks.tasks.length === 0 || onOpenTask === undefined ? null : (
      <ul className="m-0 ml-3 flex list-none flex-col gap-px border-l border-border p-0 pl-1.5">
        {tasks.tasks.map((task) => {
          const taskSelected = isTaskSelected?.(entry, task) === true;
          const done = task.state.category === "closed";
          return (
            <li key={task.key} className="min-w-0">
              <button
                type="button"
                onClick={() => onOpenTask(entry, task)}
                aria-current={taskSelected ? "true" : undefined}
                className={cn(
                  "flex w-full min-w-0 items-center gap-1.5 rounded px-1 py-0.5 text-left text-xs hover:bg-accent/60 focus-visible:outline-2 focus-visible:outline-ring",
                  taskSelected && "bg-accent",
                )}
              >
                {task.kind === "test" ? (
                  <FlaskConicalIcon
                    aria-hidden
                    className={cn(
                      "size-3 shrink-0",
                      done ? "text-success" : "text-muted-foreground/70",
                    )}
                  />
                ) : (
                  <span
                    aria-hidden
                    className={cn(
                      "size-1.5 shrink-0 rounded-full",
                      done ? "bg-success" : "bg-muted-foreground/50",
                    )}
                  />
                )}
                <span
                  className={cn(
                    "min-w-0 flex-1 truncate",
                    done && "text-muted-foreground line-through",
                  )}
                >
                  <span className="sr-only">{task.state.name}: </span>
                  {task.title}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    );
  if (onWorkOn === undefined) {
    return (
      <div className="flex flex-col gap-0.5">
        <BoardCard {...card} />
        {taskList}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-0.5">
      <div className="group/card relative">
        <BoardCard {...card} />
        {/* Off the arrow-key grid: from the keyboard, the card's panel offers the same action. */}
        <button
          type="button"
          tabIndex={-1}
          onClick={() => onWorkOn(card.placement.item)}
          className="absolute top-1 right-1 inline-flex items-center gap-1 rounded-md border border-border bg-background px-1.5 py-0.5 text-xs opacity-0 shadow-xs/5 hover:bg-accent group-focus-within/card:opacity-100 group-hover/card:opacity-100"
        >
          <PlayIcon aria-hidden className="size-3" />
          {gt`Work on this`}
        </button>
      </div>
      {taskList}
    </div>
  );
}

function BoardCard({
  placement,
  selected,
  progress,
  focus,
  onSelect,
  onIntent,
  markNoPriority,
  idle,
  viewer,
  agentBadge = null,
}: {
  agentBadge?: AgentBadge | null;
  /** Days since an in-progress item last changed, when it has sat a while. */
  idle: number | null;
  /** The signed-in account, whose cards say "You". */
  viewer: string | undefined;
  placement: BoardPlacement<EnvironmentIssueEntry>;
  /** Without priority rows, a card without a priority says so too. */
  markNoPriority: boolean;
  selected: boolean;
  progress: { done: number; total: number } | null;
  focus: {
    "data-board-pos": string;
    tabIndex: number;
    onFocus: () => void;
  };
  onSelect: (entry: IssueRowTarget) => void;
  onIntent?: ((entry: IssueRowTarget | null) => void) | undefined;
}) {
  const gt = useGT();
  const entry = placement.item;
  const TypeIcon =
    (entry.workItemType && TYPE_ICONS[entry.workItemType.toLowerCase()]) || CircleDotIcon;
  const assignee = entry.assignees[0];
  // An assigned bug or task says which story it belongs to, not only the number.
  const namesParent =
    entry.parentKey !== undefined && entry.parentTitle !== undefined && assignee !== undefined;
  // The item shown beside the board stays in view when it changes there, by a link or a key.
  const cardRef = useRef<HTMLButtonElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the DOM scroll position in step with the selection, which the detail panel can change
  useEffect(() => {
    if (selected) cardRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [selected]);
  return (
    <button
      ref={cardRef}
      type="button"
      {...focus}
      aria-current={selected ? "true" : undefined}
      onClick={() => onSelect(entry)}
      onPointerEnter={() => onIntent?.(entry)}
      onPointerLeave={() => onIntent?.(null)}
      className={cn(
        "flex w-full min-w-0 flex-col gap-1 rounded-md border bg-background px-2 py-1.5 text-left shadow-xs/5 hover:border-ring/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        selected ? "border-primary bg-accent ring-1 ring-primary" : "border-border",
        priorityEdgeClass(entry.priority),
      )}
    >
      <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        <TypeIcon
          aria-hidden
          className={cn("size-3.5 shrink-0", typeIconClass(entry.workItemType))}
        />
        <span className="sr-only">{entry.workItemType ?? gt`Work item`}</span>
        <span className="font-mono tabular-nums">{entry.displayKey}</span>
        {entry.priority !== undefined ? (
          <span className="ml-auto shrink-0 rounded border border-border px-1 text-3xs font-medium text-foreground">
            <span aria-hidden>P{entry.priority}</span>
            <span className="sr-only">{gt`Priority ${{ priority: entry.priority }}`}</span>
          </span>
        ) : markNoPriority ? (
          <span className="ml-auto shrink-0 rounded border border-dashed border-border px-1 text-3xs">
            <span aria-hidden>P–</span>
            <span className="sr-only">{gt`No priority`}</span>
          </span>
        ) : null}
      </span>
      <SharedTooltipTrigger
        label={entry.title}
        disabled={entry.title.length < CLAMPED_TITLE_LENGTH}
        render={<span className="line-clamp-2 text-sm leading-snug text-foreground" />}
      >
        {entry.title}
      </SharedTooltipTrigger>
      {namesParent ? (
        <span className="flex min-w-0 items-center gap-1 text-3xs text-muted-foreground">
          <CornerLeftUpIcon aria-hidden className="size-3 shrink-0" />
          <span className="sr-only">{gt`Parent`} </span>
          <span className="shrink-0 tabular-nums">#{entry.parentKey}</span>
          <span className="truncate">{entry.parentTitle}</span>
        </span>
      ) : null}
      <span className="flex min-w-0 flex-wrap items-center gap-1.5 text-3xs text-muted-foreground">
        <PersonAvatar
          actor={assignee}
          me={entry.assignees.some((actor) => isViewer(actor.login, viewer))}
        />
        {placement.byState ? (
          <span className="rounded bg-muted px-1">
            <span className="sr-only">{gt`State:`} </span>
            {entry.state.name}
          </span>
        ) : null}
        {entry.parentKey !== undefined && !namesParent ? (
          <span className="inline-flex items-center gap-0.5 tabular-nums">
            <CornerLeftUpIcon aria-hidden className="size-3" />
            <span className="sr-only">{gt`Parent`} </span>#{entry.parentKey}
          </span>
        ) : null}
        {entry.iteration === undefined ? null : (
          <Badge size="sm" variant="outline" className="max-w-28 shrink-0">
            <span className="truncate">{entry.iteration}</span>
          </Badge>
        )}
        {progress !== null && progress.total > 0 ? (
          <span className="inline-flex items-center gap-0.5 tabular-nums">
            <ListChecksIcon aria-hidden className="size-3" />
            <span className="sr-only">{gt`Tasks done:`} </span>
            {progress.done}/{progress.total}
          </span>
        ) : null}
        {entry.labels.slice(0, 2).map((label) => (
          <span key={label.name} className="max-w-24 truncate rounded bg-muted px-1">
            {label.name}
          </span>
        ))}
        {entry.labels.length > 2 ? <span>+{entry.labels.length - 2}</span> : null}
        {agentBadge === null ? null : <IssueAgentBadge badge={agentBadge} />}
        {idle === null ? null : <IdleBadge days={idle} />}
      </span>
    </button>
  );
}

/** "9d" beside an hourglass, for in-progress work nobody has touched in a while. */
export function IdleBadge({ days }: { days: number }) {
  const gt = useGT();
  const sentence = gt`${plural(
    { count: days },
    {
      one: part`No change in ${{ count: days }} day`,
      other: part`No change in ${{ count: days }} days`,
    },
  )}`;
  return (
    <SharedTooltipTrigger
      label={sentence}
      render={<span className="ml-auto inline-flex shrink-0 items-center gap-0.5 tabular-nums" />}
    >
      <HourglassIcon aria-hidden className="size-3" />
      <span aria-hidden>{gt`${{ count: days }}d`}</span>
      <span className="sr-only">{sentence}</span>
    </SharedTooltipTrigger>
  );
}
