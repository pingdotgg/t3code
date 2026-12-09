import { describe, expect, it } from "vite-plus/test";
import type { IssueBoard } from "@t3tools/contracts";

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
  personDisplayName,
  personInitials,
  readablePerson,
  sortBoardItems,
  UNASSIGNED_PERSON,
  type BoardItem,
} from "./issueBoard.logic";

/** The Agile process and a Web Team board as a live organization answered them. */
const BOARD: IssueBoard = {
  teams: [
    {
      name: "Vantage Team",
      columns: [
        { name: "To Do", kind: "incoming", stateMappings: { "User Story": "New" } },
        { name: "Done", kind: "outgoing", stateMappings: { "User Story": "Closed" } },
      ],
    },
    {
      name: "Web Team",
      columns: [
        { name: "To Do", kind: "incoming", stateMappings: { "User Story": "New", Bug: "New" } },
        { name: "Ready for Dev", kind: "in-progress", stateMappings: { "User Story": "Active" } },
        { name: "Code Review", kind: "in-progress", stateMappings: { "User Story": "Active" } },
        {
          name: "Ready for Testing",
          kind: "in-progress",
          stateMappings: { "User Story": "Resolved" },
        },
        { name: "Closed", kind: "outgoing", stateMappings: { "User Story": "Closed" } },
      ],
    },
  ],
  types: [
    {
      name: "User Story",
      states: [
        { name: "New", category: "proposed" },
        { name: "Active", category: "in-progress" },
        { name: "Resolved", category: "in-progress" },
        { name: "Closed", category: "completed" },
        { name: "Removed", category: "removed" },
      ],
    },
    {
      name: "Task",
      states: [
        { name: "New", category: "proposed" },
        { name: "Active", category: "in-progress" },
        { name: "Closed", category: "completed" },
        { name: "Removed", category: "removed" },
      ],
    },
    { name: "Test Case", states: [{ name: "Design", category: "proposed" }] },
  ],
};

const item = (
  key: string,
  state: string,
  extra: Partial<BoardItem> = {},
): BoardItem & { readonly label: string } => ({
  key,
  label: key,
  state: { name: state, category: state === "Closed" ? "closed" : "open" },
  ...extra,
});

describe("chooseBoardTeam", () => {
  const items = [
    item("1", "Active", { workItemType: "User Story", boardColumn: "Code Review" }),
    item("2", "New", { workItemType: "User Story", boardColumn: "To Do" }),
  ];

  it("takes the remembered team, then the sprint team, then the best fit", () => {
    expect(chooseBoardTeam(BOARD, items, ["vantage team"])).toBe("Vantage Team");
    expect(chooseBoardTeam(BOARD, items, ["Gone Team", "Web Team"])).toBe("Web Team");
    // Web Team holds both columns; Vantage Team only To Do.
    expect(chooseBoardTeam(BOARD, items, [null, undefined])).toBe("Web Team");
    expect(chooseBoardTeam(BOARD, [], [])).toBe("Vantage Team");
  });

  it("takes the team named by the items' area path ahead of the sprint team filter", () => {
    const owned = [item("3", "New", { boardColumn: "To Do", areaPath: "Vantage\\Web Team" })];
    expect(chooseBoardTeam(BOARD, owned, [], ["Vantage Team"])).toBe("Web Team");
    expect(chooseBoardTeam(BOARD, owned, ["Vantage Team"], [])).toBe("Vantage Team");
  });

  it("lets an area path filter beat a team picked earlier", () => {
    expect(chooseBoardTeam(BOARD, items, ["Vantage Team"], [], ["Vantage\\Web Team"])).toBe(
      "Web Team",
    );
    expect(chooseBoardTeam(BOARD, items, ["Vantage Team"], [], ["Vantage\\Unknown"])).toBe(
      "Vantage Team",
    );
  });

  it("has no team without team boards", () => {
    expect(chooseBoardTeam(null, items, ["Web Team"])).toBeNull();
    expect(chooseBoardTeam({ teams: [], types: [] }, items, [])).toBeNull();
  });
});

describe("layoutBoard", () => {
  it("places items by board column, then state mapping, then state category", () => {
    const layout = layoutBoard(
      [
        item("story", "Active", {
          workItemType: "User Story",
          boardColumn: "Code Review",
          priority: 1,
        }),
        // Another team's column: placed by its type's mapping, the first that matches.
        item("other", "Active", {
          workItemType: "User Story",
          boardColumn: "Deployed",
          priority: 1,
        }),
        // A Task is on no board: its state's category decides.
        item("task", "Active", { workItemType: "Task", priority: 2 }),
        item("test", "Design", { workItemType: "Test Case" }),
        item("gone", "Removed", { workItemType: "User Story", priority: 1 }),
      ],
      BOARD,
      "Web Team",
    );
    expect(layout.fromBoard).toBe(true);
    expect(layout.columns.map((column) => column.name)).toEqual([
      "To Do",
      "Ready for Dev",
      "Code Review",
      "Ready for Testing",
      "Closed",
    ]);
    const where = (key: string) => {
      for (const lane of layout.lanes) {
        const column = lane.cells.findIndex((cell) => cell.some((entry) => entry.item.key === key));
        if (column >= 0) {
          const placement = lane.cells[column]!.find((entry) => entry.item.key === key)!;
          return [lane.key, layout.columns[column]!.name, placement.byState];
        }
      }
      return null;
    };
    expect(where("story")).toEqual(["p1", "Code Review", false]);
    expect(where("other")).toEqual(["p1", "Ready for Dev", true]);
    expect(where("task")).toEqual(["p2", "Ready for Dev", true]);
    expect(where("test")).toEqual(["none", "To Do", true]);
    // Removed items are left off the board.
    expect(where("gone")).toBeNull();
    expect(layout.total).toBe(4);
    expect(layout.columnCounts).toEqual([1, 2, 1, 0, 0]);
  });

  it("orders lanes by priority with no priority last, keeping the listing's order in a cell", () => {
    const layout = layoutBoard(
      [
        item("a", "New", { priority: 3 }),
        item("b", "New"),
        item("c", "New", { priority: 1 }),
        item("d", "New", { priority: 3 }),
      ],
      BOARD,
      "Web Team",
    );
    expect(layout.lanes.map((lane) => [lane.key, lane.count])).toEqual([
      ["p1", 1],
      ["p3", 2],
      ["none", 1],
    ]);
    expect(layout.lanes[1]!.cells[0]!.map((entry) => entry.item.key)).toEqual(["a", "d"]);
  });

  it("lays an ungrouped board out as one row of whole, sorted columns", () => {
    const items = [
      item("old-p2", "New", { priority: 2, createdAt: "2026-01-01T00:00:00Z" }),
      item("none", "New", { createdAt: "2026-03-01T00:00:00Z" }),
      item("new-p2", "New", { priority: 2, createdAt: "2026-02-01T00:00:00Z" }),
      item("p1", "New", { priority: 1, createdAt: "2025-01-01T00:00:00Z" }),
      item("active", "Active", { priority: 4, boardColumn: "Code Review" }),
    ];
    const flat = layoutBoard(items, BOARD, "Web Team", { grouped: false });
    expect(flat.grouped).toBe(false);
    expect(flat.lanes.map((lane) => [lane.key, lane.priority, lane.count])).toEqual([
      ["all", null, 5],
    ]);
    // Priority is the default sort: P1 first, newest first within a priority, none last.
    expect(flat.lanes[0]!.cells[0]!.map((entry) => entry.item.key)).toEqual([
      "p1",
      "new-p2",
      "old-p2",
      "none",
    ]);
    expect(flat.lanes[0]!.cells[2]!.map((entry) => entry.item.key)).toEqual(["active"]);
    expect(flat.columnCounts).toEqual([4, 0, 1, 0, 0]);
    const created = layoutBoard(items, BOARD, "Web Team", { grouped: false, sort: "created" });
    expect(created.lanes[0]!.cells[0]!.map((entry) => entry.item.key)).toEqual([
      "none",
      "new-p2",
      "old-p2",
      "p1",
    ]);
    // Grouping stays the default.
    expect(layoutBoard(items, BOARD, "Web Team").grouped).toBe(true);
  });

  it("adds a column named after the state when the board has none of its kind", () => {
    const board: IssueBoard = {
      teams: [{ name: "T", columns: [{ name: "Doing", kind: "in-progress", stateMappings: {} }] }],
      types: BOARD.types,
    };
    const layout = layoutBoard([item("x", "Closed", { workItemType: "Task" })], board, "T");
    expect(layout.columns.map((column) => [column.name, column.kind])).toEqual([
      ["Doing", "in-progress"],
      ["Closed", "outgoing"],
    ]);
  });

  it("falls back to the items' states in workflow order without a board", () => {
    const items = [
      item("1", "Closed", { workItemType: "Task" }),
      item("2", "Active", { workItemType: "Task" }),
      item("3", "New", { workItemType: "Task" }),
      item("4", "Waiting"),
    ];
    const withTypes = layoutBoard(items, { teams: [], types: BOARD.types }, null);
    expect(withTypes.fromBoard).toBe(false);
    expect(withTypes.columns.map((column) => [column.name, column.kind])).toEqual([
      ["New", "incoming"],
      ["Active", "in-progress"],
      ["Waiting", "in-progress"],
      ["Closed", "outgoing"],
    ]);
    // A tracker with no board at all: open states before closed ones, first seen first.
    const bare = layoutBoard(items, null, null);
    expect(bare.columns.map((column) => column.name)).toEqual([
      "Active",
      "New",
      "Waiting",
      "Closed",
    ]);
  });

  it("merges several scopes' answers", () => {
    expect(mergeBoards([])).toBeNull();
    const merged = mergeBoards([
      { teams: [], types: [{ name: "Bug", states: [] }] },
      { teams: BOARD.teams, types: [{ name: "bug", states: [] }, ...BOARD.types] },
    ]);
    expect(merged?.teams).toBe(BOARD.teams);
    expect(merged).not.toHaveProperty("viewer");
    expect(
      mergeBoards([
        { teams: [], types: [] },
        { teams: [], types: [], viewer: "raj@acme.test" },
      ])?.viewer,
    ).toBe("raj@acme.test");
    expect(merged?.types.map((type) => type.name)).toEqual([
      "Bug",
      "User Story",
      "Task",
      "Test Case",
    ]);
  });
});

describe("sortBoardItems", () => {
  it("sorts by priority, creation or last change, newest first, keeping ties in order", () => {
    const items = [
      item("a", "New", { priority: 3, createdAt: "2026-01-02", updatedAt: "2026-05-01" }),
      item("b", "New", { createdAt: "2026-01-03", updatedAt: "2026-04-01" }),
      item("c", "New", { priority: 1, createdAt: "2026-01-01", updatedAt: "not a date" }),
      item("d", "New", { priority: 3, createdAt: "2026-01-02", updatedAt: "2026-06-01" }),
    ];
    const keys = (sorted: ReadonlyArray<BoardItem>) => sorted.map((entry) => entry.key);
    expect(keys(sortBoardItems(items, "priority"))).toEqual(["c", "a", "d", "b"]);
    expect(keys(sortBoardItems(items, "created"))).toEqual(["b", "a", "d", "c"]);
    // An unreadable time sorts last.
    expect(keys(sortBoardItems(items, "changed"))).toEqual(["d", "a", "b", "c"]);
    expect(keys(items)).toEqual(["a", "b", "c", "d"]);
  });
});

describe("moveBoardFocus", () => {
  // Row 0: corner, two column headers. Rows 1-2: a lane header and two cells of cards.
  const counts = [
    [0, 1, 1],
    [1, 2, 0],
    [1, 1, 3],
  ];
  const at = (row: number, column: number, index = 0) => ({ row, column, index });

  it("steps through a cell before leaving it, and skips empty cells", () => {
    expect(moveBoardFocus(counts, at(1, 1, 0), "ArrowDown")).toEqual(at(1, 1, 1));
    expect(moveBoardFocus(counts, at(1, 1, 1), "ArrowDown")).toEqual(at(2, 1, 0));
    expect(moveBoardFocus(counts, at(2, 1, 0), "ArrowDown")).toBeNull();
    expect(moveBoardFocus(counts, at(2, 1, 0), "ArrowUp")).toEqual(at(1, 1, 1));
    expect(moveBoardFocus(counts, at(1, 1, 0), "ArrowUp")).toEqual(at(0, 1, 0));
    // Column 2 has nothing in lane 1, so Up from lane 2 goes to the header.
    expect(moveBoardFocus(counts, at(2, 2, 0), "ArrowUp")).toEqual(at(0, 2, 0));
  });

  it("moves across to the nearest cell with cards, keeping the index where it can", () => {
    expect(moveBoardFocus(counts, at(2, 1, 0), "ArrowRight")).toEqual(at(2, 2, 0));
    expect(moveBoardFocus(counts, at(2, 2, 2), "ArrowLeft")).toEqual(at(2, 1, 0));
    expect(moveBoardFocus(counts, at(1, 1, 1), "ArrowRight")).toBeNull();
    expect(moveBoardFocus(counts, at(1, 1, 1), "ArrowLeft")).toEqual(at(1, 0, 0));
    expect(moveBoardFocus(counts, at(2, 2, 1), "Home")).toEqual(at(2, 0, 0));
    expect(moveBoardFocus(counts, at(2, 0, 0), "End")).toEqual(at(2, 2, 0));
    expect(moveBoardFocus(counts, at(2, 2, 2), "CtrlHome")).toEqual(at(0, 1, 0));
    expect(moveBoardFocus(counts, at(0, 1, 0), "CtrlEnd")).toEqual(at(2, 2, 2));
  });

  it("moves between columns only on an ungrouped board, which has no row headers", () => {
    // Row 0: an empty corner and three headers; row 1: whole columns, the middle one empty.
    const flat = [
      [0, 1, 1, 1],
      [0, 2, 0, 1],
    ];
    expect(moveBoardFocus(flat, at(1, 1, 1), "ArrowRight")).toEqual(at(1, 3, 0));
    expect(moveBoardFocus(flat, at(1, 3, 0), "ArrowLeft")).toEqual(at(1, 1, 0));
    expect(moveBoardFocus(flat, at(1, 1, 0), "ArrowLeft")).toBeNull();
    expect(moveBoardFocus(flat, at(1, 3, 0), "Home")).toEqual(at(1, 1, 0));
    expect(moveBoardFocus(flat, at(0, 2, 0), "ArrowDown")).toBeNull();
    expect(moveBoardFocus(flat, at(1, 1, 0), "ArrowUp")).toEqual(at(0, 1, 0));
    expect(clampBoardFocus(flat, null)).toEqual(at(0, 1, 0));
  });

  it("keeps a position that still exists, else falls back to the first", () => {
    expect(clampBoardFocus(counts, at(2, 2, 2))).toEqual(at(2, 2, 2));
    expect(clampBoardFocus(counts, at(1, 2, 0))).toEqual(at(0, 1, 0));
    expect(clampBoardFocus(counts, null)).toEqual(at(0, 1, 0));
    expect(clampBoardFocus([[0]], null)).toBeNull();
  });
});

describe("person names", () => {
  it("drops directory tags such as (E) from initials and names", () => {
    expect(personInitials("Raj Kumar (E)", "raj")).toBe("RK");
    expect(personInitials("Raj (E)", "raj")).toBe("RA");
    expect(personDisplayName("Raj Kumar (E)", "raj")).toBe("Raj Kumar");
    expect(personInitials("Dana Lee [Contractor]", "dana")).toBe("DL");
  });

  it("drops an email in angle brackets and stray punctuation", () => {
    expect(personDisplayName("Raj Kumar <raj@example.com>", "raj")).toBe("Raj Kumar");
    expect(personInitials("O'Brien, Pat", "pat")).toBe("OP");
  });

  it("falls back to the login, then to a question mark", () => {
    expect(personDisplayName("(E)", "raj.kumar@example.com")).toBe("raj.kumar@example.com");
    expect(personInitials(undefined, "raj.kumar@example.com")).toBe("RK");
    expect(personInitials("()", "")).toBe("?");
  });

  it("names a person whose login is an email, and leaves a handle as it is", () => {
    expect(readablePerson({ name: "Raj Kumar (E)", login: "raj@acme.test" })).toEqual({
      name: "Raj Kumar",
      initials: "RK",
    });
    expect(readablePerson({ name: null, login: "raj.kumar@acme.test" })).toEqual({
      name: "raj.kumar@acme.test",
      initials: "RK",
    });
    expect(readablePerson({ name: "The Octocat", login: "octocat" })).toBeNull();
    expect(readablePerson(null)).toBeNull();
  });
});

describe("board people", () => {
  it("counts only what the board shows, removed items left out", () => {
    const kept = boardItems(
      [
        { ...item("live", "Active", { workItemType: "User Story" }), assignees: [] },
        { ...item("gone", "Removed", { workItemType: "User Story" }), assignees: [] },
      ],
      BOARD,
    );
    expect(kept.map((entry) => entry.key)).toEqual(["live"]);
    expect(boardPeople(kept)[0]?.count).toBe(1);
  });

  const raj = { login: "Raj@acme.test", name: "Raj Kumar (E)" };
  const dana = { login: "dana@acme.test", name: "Dana Lee" };
  const items = [
    { id: 1, assignees: [raj] },
    { id: 2, assignees: [] },
    { id: 3, assignees: [dana] },
    { id: 4, assignees: [{ ...raj, login: "raj@acme.test" }] },
    { id: 5, assignees: [dana, raj] },
  ];

  it("counts each person once per item, most first, the unassigned last", () => {
    expect(
      boardPeople(items).map(({ key, name, initials, count }) => [key, name, initials, count]),
    ).toEqual([
      ["raj@acme.test", "Raj Kumar", "RK", 3],
      ["dana@acme.test", "Dana Lee", "DL", 2],
      [UNASSIGNED_PERSON, "", "", 1],
    ]);
  });

  it("breaks a tie by name", () => {
    expect(boardPeople([{ assignees: [raj] }, { assignees: [dana] }]).map((p) => p.name)).toEqual([
      "Dana Lee",
      "Raj Kumar",
    ]);
  });

  it("keeps one person's items, the unassigned, or everything", () => {
    expect(filterBoardPerson(items, "raj@acme.test").map((item) => item.id)).toEqual([1, 4, 5]);
    expect(filterBoardPerson(items, UNASSIGNED_PERSON).map((item) => item.id)).toEqual([2]);
    expect(filterBoardPerson(items, null)).toBe(items);
  });
});

describe("idleDays", () => {
  const now = Date.parse("2026-12-15T09:00:00Z");

  it("counts whole days once an item has sat a week", () => {
    expect(idleDays("2026-12-08T09:00:00Z", now)).toBe(7);
    expect(idleDays("2026-11-15T10:00:00Z", now)).toBe(29);
  });

  it("says nothing of recent work or a missing time", () => {
    expect(idleDays("2026-12-08T09:00:01Z", now)).toBeNull();
    expect(idleDays(undefined, now)).toBeNull();
    expect(idleDays("not a date", now)).toBeNull();
  });
});

describe("columnIdleCounts", () => {
  it("counts idle cards in in-progress columns only, across lanes", () => {
    const now = Date.parse("2026-12-15T00:00:00Z");
    const old = "2026-12-01T00:00:00Z";
    const layout = layoutBoard(
      [
        item("a", "Active", { workItemType: "User Story", priority: 1, updatedAt: old }),
        item("b", "Active", { workItemType: "User Story", priority: 2, updatedAt: old }),
        item("c", "Active", { workItemType: "User Story", updatedAt: "2026-12-14T00:00:00Z" }),
        item("d", "New", { workItemType: "User Story", updatedAt: old }),
      ],
      BOARD,
      null,
    );
    expect(layout.columns.map((column) => column.name)).toEqual(["New", "Active"]);
    expect(columnIdleCounts(layout, now)).toEqual([0, 2]);
  });
});

describe("the viewer", () => {
  it("matches the signed-in account without case, or a login that holds it", () => {
    expect(isViewer("Raj.Kumar@Example.com", "raj.kumar@example.com")).toBe(true);
    expect(isViewer("Raj Kumar <raj.kumar@example.com>", "RAJ.KUMAR@example.com")).toBe(true);
    expect(isViewer("dana@example.com", "raj.kumar@example.com")).toBe(false);
    expect(isViewer("raj.kumar@example.com", null)).toBe(false);
    expect(isViewer("raj.kumar@example.com", " ")).toBe(false);
  });

  it("puts the viewer first among the people, marked as such", () => {
    const people = boardPeople(
      [
        { assignees: [{ login: "dana@acme.test", name: "Dana Lee" }] },
        { assignees: [{ login: "dana@acme.test", name: "Dana Lee" }] },
        { assignees: [{ login: "Raj@acme.test", name: "Raj Kumar" }] },
        { assignees: [] },
      ],
      "raj@acme.test",
    );
    expect(people.map((person) => [person.name, person.me])).toEqual([
      ["Raj Kumar", true],
      ["Dana Lee", false],
      ["", false],
    ]);
  });
});
