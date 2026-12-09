import type { IssueBoard, IssueBoardColumn, IssueWorkflowCategory } from "@t3tools/contracts";

/** What the board reads off a listed work item. */
export interface BoardItem {
  readonly key: string;
  readonly state: { readonly name: string; readonly category: "open" | "closed" };
  readonly workItemType?: string | undefined;
  readonly boardColumn?: string | undefined;
  readonly areaPath?: string | undefined;
  readonly priority?: number | undefined;
  readonly createdAt?: string | undefined;
  readonly updatedAt?: string | undefined;
}

/** How a column's cards are ordered when the board has no priority rows. */
export type BoardSort = "priority" | "created" | "changed";

export interface BoardLayoutOptions {
  /** Priority rows (the default), or one row of whole columns. */
  readonly grouped?: boolean;
  /** The order within a column when there are no rows. */
  readonly sort?: BoardSort;
}

export type BoardColumnKind = IssueBoardColumn["kind"];

export interface BoardColumn {
  /** Unique within the board, compared case-insensitively. */
  readonly key: string;
  readonly name: string;
  readonly kind: BoardColumnKind;
}

export interface BoardPlacement<T> {
  readonly item: T;
  /** The item sits here because of its state, not its own board column, so a card says which. */
  readonly byState: boolean;
}

export interface BoardLane<T> {
  /** `p1`… for a priority, `none` for items without one, `all` for the one row of an ungrouped board. */
  readonly key: string;
  readonly priority: number | null;
  /** Index-aligned with the board's columns, each in the listing's order. */
  readonly cells: ReadonlyArray<ReadonlyArray<BoardPlacement<T>>>;
  readonly count: number;
}

export interface BoardLayout<T> {
  readonly columns: ReadonlyArray<BoardColumn>;
  readonly lanes: ReadonlyArray<BoardLane<T>>;
  readonly columnCounts: ReadonlyArray<number>;
  readonly total: number;
  /** The columns came from a team board rather than from the states the items are in. */
  readonly fromBoard: boolean;
  /** False for one row of whole columns, which has no row headers. */
  readonly grouped: boolean;
}

const CATEGORY_RANK: Readonly<Record<IssueWorkflowCategory, number>> = {
  proposed: 0,
  "in-progress": 1,
  resolved: 2,
  completed: 3,
  removed: 4,
};

const lower = (value: string) => value.trim().toLowerCase();

/** Newer first; a missing or unreadable time sorts last. */
function newerFirst(left: string | undefined, right: string | undefined): number {
  const time = (value: string | undefined) => {
    const parsed = value === undefined ? Number.NaN : Date.parse(value);
    return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
  };
  const a = time(left);
  const b = time(right);
  return a === b ? 0 : b > a ? 1 : -1;
}

/**
 * Cards in the order a sort asks for: by priority (P1 first, none last, newest first within
 * one), by creation, or by last change, newest first. Ties keep the listing's order.
 */
export function sortBoardItems<T extends BoardItem>(
  items: ReadonlyArray<T>,
  sort: BoardSort,
): ReadonlyArray<T> {
  return items.toSorted((left, right) => {
    if (sort === "changed") return newerFirst(left.updatedAt, right.updatedAt);
    if (sort === "priority") {
      const rank = (item: BoardItem) => item.priority ?? Number.POSITIVE_INFINITY;
      const byPriority = rank(left) - rank(right);
      if (byPriority !== 0 && !Number.isNaN(byPriority)) return byPriority;
    }
    return newerFirst(left.createdAt, right.createdAt);
  });
}

/** The board answers of several scopes as one: the first answer's teams, every answer's types. */
export function mergeBoards(boards: ReadonlyArray<IssueBoard>): IssueBoard | null {
  if (boards.length === 0) return null;
  const teams = boards.find((board) => board.teams.length > 0)?.teams ?? [];
  const types = new Map<string, IssueBoard["types"][number]>();
  for (const board of boards) {
    for (const type of board.types)
      if (!types.has(lower(type.name))) types.set(lower(type.name), type);
  }
  const viewer = boards.find((board) => board.viewer !== undefined)?.viewer;
  return { teams, types: [...types.values()], ...(viewer === undefined ? {} : { viewer }) };
}

/**
 * Whether a login is the signed-in account, compared without case. Azure DevOps may name the
 * same person "raj@x.ai" or "Raj Kumar <raj@x.ai>", so a login holding the account counts too.
 */
export function isViewer(login: string, viewer: string | null | undefined): boolean {
  const me = viewer?.trim().toLowerCase();
  if (!me) return false;
  const them = login.trim().toLowerCase();
  return them === me || them.includes(me);
}

/**
 * Which team's board to lay the items out on: the team an area path filter names, else the one
 * asked for, else the team whose name is the
 * items' area path, else the `fallback` teams (the current-sprint team filter), else the team
 * whose columns fit the items' own board columns best, else the first. Null with no team boards.
 */
export function chooseBoardTeam(
  board: IssueBoard | null,
  items: ReadonlyArray<BoardItem>,
  preferred: ReadonlyArray<string | null | undefined>,
  fallback: ReadonlyArray<string | null | undefined> = [],
  areaFilter: ReadonlyArray<string> = [],
): string | null {
  const teams = board?.teams ?? [];
  if (teams.length === 0) return null;
  const named = (name: string | null | undefined) =>
    name ? teams.find((entry) => lower(entry.name) === lower(name)) : undefined;
  // An area path the viewer filtered on names its team, and beats a team picked earlier.
  for (const path of areaFilter) {
    const team = named(path.split("\\").at(-1)?.trim());
    if (team) return team.name;
  }
  for (const name of preferred) {
    const team = named(name);
    if (team) return team.name;
  }
  const owned = new Map<string, number>();
  for (const item of items) {
    const owner = item.areaPath?.split("\\").at(-1)?.trim();
    const team = named(owner);
    if (team) owned.set(team.name, (owned.get(team.name) ?? 0) + 1);
  }
  const [areaTeam] = [...owned].toSorted(([, left], [, right]) => right - left)[0] ?? [];
  if (areaTeam !== undefined) return areaTeam;
  for (const name of fallback) {
    const team = named(name);
    if (team) return team.name;
  }
  let best = teams[0]!;
  let bestCount = -1;
  for (const team of teams) {
    const names = new Set(team.columns.map((column) => lower(column.name)));
    // An item in a column the team lacks counts against it, so a team whose columns are a subset
    // of another's does not win on the columns they share.
    const count = items.reduce((total, item) => {
      if (item.boardColumn === undefined) return total;
      return total + (names.has(lower(item.boardColumn)) ? 1 : -1);
    }, 0);
    if (count > bestCount) {
      best = team;
      bestCount = count;
    }
  }
  return best.name;
}

/** Each state's category and position, from the first type that lists it. */
function stateIndex(board: IssueBoard | null) {
  const index = new Map<string, { category: IssueWorkflowCategory; position: number }>();
  for (const type of board?.types ?? []) {
    type.states.forEach((state, position) => {
      const key = lower(state.name);
      if (!index.has(key)) index.set(key, { category: state.category, position });
    });
  }
  return index;
}

export function typeStateCategory(
  board: IssueBoard | null,
  item: BoardItem,
): IssueWorkflowCategory {
  const type = board?.types.find(
    (entry) => item.workItemType !== undefined && lower(entry.name) === lower(item.workItemType),
  );
  const own = type?.states.find((state) => lower(state.name) === lower(item.state.name));
  if (own) return own.category;
  const any = stateIndex(board).get(lower(item.state.name));
  if (any) return any.category;
  return item.state.category === "closed" ? "completed" : "in-progress";
}

function columnKindOf(category: IssueWorkflowCategory): BoardColumnKind {
  if (category === "proposed") return "incoming";
  if (category === "completed" || category === "removed") return "outgoing";
  return "in-progress";
}

/** The items a board shows: all but those in a removed state. */
export function boardItems<T extends BoardItem>(
  items: ReadonlyArray<T>,
  board: IssueBoard | null,
): ReadonlyArray<T> {
  return items.filter((item) => typeStateCategory(board, item) !== "removed");
}

/**
 * Lays the items out in columns and priority lanes. With a team board, an item goes to its own
 * board column when the team has it, else to the first column that maps its type to its state,
 * else to the first column of its state's kind. Without one, the columns are the states the
 * items are in, in workflow order. Removed items are left out. Items keep the listing's order.
 */
export function layoutBoard<T extends BoardItem>(
  items: ReadonlyArray<T>,
  board: IssueBoard | null,
  teamName: string | null,
  options: BoardLayoutOptions = {},
): BoardLayout<T> {
  const grouped = options.grouped ?? true;
  const team = board?.teams.find((entry) => teamName !== null && entry.name === teamName);
  const columns: BoardColumn[] = [];
  const columnIndex = new Map<string, number>();
  const addColumn = (name: string, kind: BoardColumnKind) => {
    const key = lower(name);
    if (!columnIndex.has(key)) {
      columnIndex.set(key, columns.length);
      columns.push({ key, name, kind });
    }
    return columnIndex.get(key)!;
  };

  const kept = boardItems(items, board);
  const placements: Array<{ column: number; byState: boolean }> = [];

  if (team && team.columns.length > 0) {
    for (const column of team.columns) addColumn(column.name, column.kind);
    const pending: Array<{ at: number; kind: BoardColumnKind; state: string }> = [];
    kept.forEach((item, at) => {
      const own =
        item.boardColumn === undefined ? undefined : columnIndex.get(lower(item.boardColumn));
      if (own !== undefined) {
        placements[at] = { column: own, byState: false };
        return;
      }
      const mapped = team.columns.findIndex((column) =>
        Object.entries(column.stateMappings).some(
          ([type, state]) =>
            item.workItemType !== undefined &&
            lower(type) === lower(item.workItemType) &&
            lower(state) === lower(item.state.name),
        ),
      );
      if (mapped >= 0) {
        placements[at] = { column: mapped, byState: true };
        return;
      }
      const kind = columnKindOf(typeStateCategory(board, item));
      const first = columns.findIndex((column) => column.kind === kind);
      if (first >= 0) placements[at] = { column: first, byState: true };
      else pending.push({ at, kind, state: item.state.name });
    });
    // A board with no column of that kind gets one named after the state, at the end.
    for (const entry of pending) {
      placements[entry.at] = { column: addColumn(entry.state, entry.kind), byState: true };
    }
  } else {
    const states = stateIndex(board);
    const seen = new Map<
      string,
      { name: string; category: IssueWorkflowCategory; first: number }
    >();
    kept.forEach((item, at) => {
      const key = lower(item.state.name);
      if (!seen.has(key)) {
        seen.set(key, {
          name: item.state.name,
          category: typeStateCategory(board, item),
          first: at,
        });
      }
    });
    const ordered = [...seen.entries()].toSorted(([leftKey, left], [rightKey, right]) => {
      const rank = CATEGORY_RANK[left.category] - CATEGORY_RANK[right.category];
      if (rank !== 0) return rank;
      const position =
        (states.get(leftKey)?.position ?? Number.MAX_SAFE_INTEGER) -
        (states.get(rightKey)?.position ?? Number.MAX_SAFE_INTEGER);
      return position !== 0 ? position : left.first - right.first;
    });
    for (const [, state] of ordered) addColumn(state.name, columnKindOf(state.category));
    kept.forEach((item, at) => {
      placements[at] = { column: columnIndex.get(lower(item.state.name))!, byState: false };
    });
  }

  const laneMap = new Map<string, { priority: number | null; cells: BoardPlacement<T>[][] }>();
  const order = grouped
    ? kept.map((_, at) => at)
    : sortBoardItems(
        kept.map((item, at) => ({ ...item, at })),
        options.sort ?? "priority",
      ).map((entry) => entry.at);
  order.forEach((at) => {
    const item = kept[at]!;
    const priority = grouped ? (item.priority ?? null) : null;
    const key = !grouped ? "all" : priority === null ? "none" : `p${priority}`;
    let lane = laneMap.get(key);
    if (!lane) {
      lane = { priority, cells: [] };
      laneMap.set(key, lane);
    }
    const placement = placements[at]!;
    (lane.cells[placement.column] ??= []).push({ item, byState: placement.byState });
  });
  const lanes = [...laneMap.entries()]
    .toSorted(([, left], [, right]) =>
      left.priority === null ? 1 : right.priority === null ? -1 : left.priority - right.priority,
    )
    .map(([key, lane]): BoardLane<T> => {
      const cells = columns.map((_, index) => lane.cells[index] ?? []);
      return {
        key,
        priority: lane.priority,
        cells,
        count: cells.reduce((n, c) => n + c.length, 0),
      };
    });
  return {
    columns,
    lanes,
    columnCounts: columns.map((_, index) =>
      lanes.reduce((total, lane) => total + (lane.cells[index]?.length ?? 0), 0),
    ),
    total: kept.length,
    fromBoard: team !== undefined && team.columns.length > 0,
    grouped,
  };
}

/** A position in the board grid: row 0 is the column headers, column 0 the lane headers. */
export interface BoardGridPosition {
  readonly row: number;
  readonly column: number;
  /** Which focusable of the cell: the header's button, or a card. */
  readonly index: number;
}

export type BoardGridKey =
  | "ArrowUp"
  | "ArrowDown"
  | "ArrowLeft"
  | "ArrowRight"
  | "Home"
  | "End"
  | "CtrlHome"
  | "CtrlEnd";

/**
 * Where a key moves focus in a grid whose cells hold `counts[row][column]` focusables. Up and
 * Down step through a cell before leaving it; Left and Right go to the nearest cell in the row
 * that has anything, keeping the index where it can. Null when the key goes nowhere.
 */
export function moveBoardFocus(
  counts: ReadonlyArray<ReadonlyArray<number>>,
  from: BoardGridPosition,
  key: BoardGridKey,
): BoardGridPosition | null {
  const size = (row: number, column: number) => counts[row]?.[column] ?? 0;
  const { row, column, index } = from;
  const width = Math.max(0, ...counts.map((cells) => cells.length));
  switch (key) {
    case "ArrowDown": {
      if (index + 1 < size(row, column)) return { row, column, index: index + 1 };
      for (let next = row + 1; next < counts.length; next += 1) {
        if (size(next, column) > 0) return { row: next, column, index: 0 };
      }
      return null;
    }
    case "ArrowUp": {
      if (index > 0) return { row, column, index: index - 1 };
      for (let next = row - 1; next >= 0; next -= 1) {
        if (size(next, column) > 0) return { row: next, column, index: size(next, column) - 1 };
      }
      return null;
    }
    case "ArrowRight":
    case "ArrowLeft": {
      const step = key === "ArrowRight" ? 1 : -1;
      for (let next = column + step; next >= 0 && next < width; next += step) {
        if (size(row, next) > 0) {
          return { row, column: next, index: Math.min(index, size(row, next) - 1) };
        }
      }
      return null;
    }
    case "Home":
    case "End": {
      const columns = [...Array(width).keys()];
      const found = (key === "Home" ? columns : columns.toReversed()).find(
        (next) => size(row, next) > 0,
      );
      return found === undefined || found === column ? null : { row, column: found, index: 0 };
    }
    case "CtrlHome":
    case "CtrlEnd": {
      const all: BoardGridPosition[] = [];
      counts.forEach((cells, r) =>
        cells.forEach((count, c) => {
          if (count > 0) all.push({ row: r, column: c, index: key === "CtrlHome" ? 0 : count - 1 });
        }),
      );
      return (key === "CtrlHome" ? all[0] : all.at(-1)) ?? null;
    }
  }
}

/** The position kept as it is when it still exists, else the first focusable, else null. */
export function clampBoardFocus(
  counts: ReadonlyArray<ReadonlyArray<number>>,
  position: BoardGridPosition | null,
): BoardGridPosition | null {
  if (position !== null && position.index < (counts[position.row]?.[position.column] ?? 0)) {
    return position;
  }
  return moveBoardFocus(counts, { row: 0, column: 0, index: 0 }, "CtrlHome");
}

/**
 * A person's name as people say it: Azure's "Name <email>" loses the address,
 * and directory tags such as "(E)" or "[Contractor]" are dropped.
 */
export function personDisplayName(name: string | null | undefined, login: string): string {
  const cleaned = (name ?? login)
    .replace(/<[^>]*>/gu, "")
    .replace(/\([^)]*\)|\[[^\]]*\]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  return cleaned || login;
}

/** Up to two letters for an avatar: first and last name, ignoring punctuation and tags. */
export function personInitials(name: string | null | undefined, login: string): string {
  const words = personDisplayName(name, login)
    .split("@")[0]!
    .split(/[\s.@_-]+/u)
    .map((word) => word.replace(/[^\p{L}\p{N}]/gu, ""))
    .filter((word) => word.length > 0);
  if (words.length === 0) return "?";
  const letters = words.length > 1 ? [words[0]![0], words.at(-1)![0]] : [...words[0]!].slice(0, 2);
  return letters.join("").toUpperCase();
}

/**
 * How to name a person where a tracker's login is an email (Azure DevOps, Jira): by their name,
 * tags dropped, with initials for an avatar. Null where the login is a handle people know
 * (GitHub's "octocat"), which is shown as it is.
 */
export function readablePerson(
  actor: { readonly name: string | null; readonly login: string } | null,
): { readonly name: string; readonly initials: string } | null {
  if (actor === null || !actor.login.includes("@")) return null;
  return {
    name: personDisplayName(actor.name, actor.login),
    initials: personInitials(actor.name, actor.login),
  };
}

/** The person-filter key of items nobody is assigned to; no login starts with a space. */
export const UNASSIGNED_PERSON = " unassigned";

export interface BoardPerson {
  /** The lowercased login, or `UNASSIGNED_PERSON`. */
  readonly key: string;
  readonly login: string | null;
  readonly name: string;
  readonly initials: string;
  readonly count: number;
  /** The signed-in account. */
  readonly me: boolean;
}

interface PersonItem {
  readonly assignees: ReadonlyArray<{ readonly login: string; readonly name: string | null }>;
}

const personKeys = (item: PersonItem) =>
  item.assignees.length === 0
    ? [UNASSIGNED_PERSON]
    : item.assignees.map((actor) => actor.login.trim().toLowerCase());

/**
 * Everyone the items are assigned to, with how many each has: the viewer first, then most first,
 * then by name, and the unassigned last. An item with two assignees counts for both.
 */
export function boardPeople(
  items: ReadonlyArray<PersonItem>,
  viewer?: string | null,
): ReadonlyArray<BoardPerson> {
  const people = new Map<string, { login: string | null; name: string; count: number }>();
  for (const item of items) {
    const actors = item.assignees.length === 0 ? [null] : item.assignees;
    for (const actor of actors) {
      const key = actor === null ? UNASSIGNED_PERSON : actor.login.trim().toLowerCase();
      const known = people.get(key);
      if (known) known.count += 1;
      else
        people.set(key, {
          login: actor?.login ?? null,
          name: actor === null ? "" : personDisplayName(actor.name, actor.login),
          count: 1,
        });
    }
  }
  return [...people.entries()]
    .map(([key, person]) => ({
      key,
      ...person,
      initials: person.login === null ? "" : personInitials(person.name, person.login),
      me: person.login !== null && isViewer(person.login, viewer),
    }))
    .toSorted((left, right) => {
      if (left.login === null || right.login === null) return left.login === null ? 1 : -1;
      if (left.me !== right.me) return left.me ? -1 : 1;
      return right.count - left.count || left.name.localeCompare(right.name);
    });
}

/** The items assigned to one person, or to nobody; every item when no one is picked. */
export function filterBoardPerson<T extends PersonItem>(
  items: ReadonlyArray<T>,
  person: string | null,
): ReadonlyArray<T> {
  return person === null ? items : items.filter((item) => personKeys(item).includes(person));
}

/** An in-progress item untouched this many days is called out on its card. */
export const IDLE_DAYS = 7;

/**
 * Whole days since an item last changed, when that is `IDLE_DAYS` or more; null when it changed
 * recently or its time is missing or unreadable.
 */
export function idleDays(updatedAt: string | undefined, now: number): number | null {
  const changed = updatedAt === undefined ? Number.NaN : Date.parse(updatedAt);
  if (Number.isNaN(changed)) return null;
  const days = Math.floor((now - changed) / 86_400_000);
  return days >= IDLE_DAYS ? days : null;
}

/** How many cards in each in-progress column have sat `IDLE_DAYS` or more; zero elsewhere. */
export function columnIdleCounts<T extends BoardItem>(
  layout: BoardLayout<T>,
  now: number,
): ReadonlyArray<number> {
  return layout.columns.map((column, index) =>
    column.kind !== "in-progress"
      ? 0
      : layout.lanes.reduce(
          (total, lane) =>
            total +
            (lane.cells[index] ?? []).filter(
              (placement) => idleDays(placement.item.updatedAt, now) !== null,
            ).length,
          0,
        ),
  );
}
