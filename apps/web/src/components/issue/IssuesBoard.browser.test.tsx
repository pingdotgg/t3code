import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import { EnvironmentId, IssueTrackerKind, ProjectId, type IssueBoard } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
// Real styles: the header alignment below depends on them.
import "../../index.css";
import { IssuesBoard, type IssuesBoardProps } from "./IssuesBoard";

/** The Web Team board and Agile states as a live organization answered them. */
const BOARD: IssueBoard = {
  teams: [
    {
      name: "Web Team",
      columns: [
        { name: "To Do", kind: "incoming", stateMappings: { "User Story": "New" } },
        { name: "Dev In Progress", kind: "in-progress", stateMappings: { "User Story": "Active" } },
        { name: "Code Review", kind: "in-progress", stateMappings: { "User Story": "Active" } },
        { name: "Closed", kind: "outgoing", stateMappings: { "User Story": "Closed" } },
      ],
    },
    {
      name: "Mobile Team",
      columns: [{ name: "To Do", kind: "incoming", stateMappings: { "User Story": "New" } }],
    },
  ],
  types: [
    {
      name: "User Story",
      states: [
        { name: "New", category: "proposed" },
        { name: "Active", category: "in-progress" },
        { name: "Closed", category: "completed" },
      ],
    },
  ],
};

let nextId = 100;
function entry(
  fields: Omit<Partial<EnvironmentIssueEntry>, "state"> & { state?: string },
): EnvironmentIssueEntry {
  const id = String(nextId++);
  const { state = "Active", ...rest } = fields;
  return {
    environmentId: EnvironmentId.make("env-1"),
    projectId: ProjectId.make("project-1"),
    projectTitle: "Vantage",
    tracker: IssueTrackerKind.make("azure-devops"),
    host: "dev.azure.com",
    scope: "acme/Vantage",
    key: id,
    displayKey: `#${id}`,
    title: `Work item ${id}`,
    url: `https://dev.azure.com/acme/Vantage/_workitems/edit/${id}`,
    author: null,
    state: { name: state, category: state === "Closed" ? "closed" : "open" },
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    workItemType: "User Story",
    ...rest,
  } as EnvironmentIssueEntry;
}

function props(overrides: Partial<IssuesBoardProps> = {}): IssuesBoardProps {
  return {
    rows: [],
    boards: [BOARD],
    boardsLoading: false,
    boardsFailed: false,
    team: null,
    onTeam: vi.fn(),
    iterationTeam: null,
    isSelected: () => false,
    onSelect: vi.fn(),
    progressOf: () => null,
    status: "open",
    moreAvailable: false,
    loadingMore: false,
    onLoadMore: vi.fn(),
    grouped: true,
    onGrouped: vi.fn(),
    sort: "priority",
    onSort: vi.fn(),
    now: Date.parse("2026-12-02T00:00:00Z"),
    ...overrides,
  };
}

/** The assignee pick is remembered; a test that makes one starts and ends without it. */
const forgetAssignee = () => localStorage.removeItem("t3.issues.boardAssignee");

const grid = () => page.getByRole("grid", { name: "Work items board" });

describe("IssuesBoard", () => {
  it("lists a story's tasks under it and hides them with the Tasks toggle", async () => {
    const story = entry({ title: "Parent story", boardColumn: "To Do", state: "New" });
    const tasksOf = () => ({
      parentKey: story.key,
      hiddenCount: 0,
      tasks: [
        {
          key: "t1",
          displayKey: "#t1",
          title: "Nested task",
          url: "https://example.test/t1",
          state: { name: "New", category: "open" as const },
          assignees: [],
        },
      ],
    });
    const view = (showTasks: boolean) => (
      <IssuesBoard
        {...props({
          rows: [story],
          tasksOf,
          onOpenTask: vi.fn(),
          showTasks,
          onShowTasks: vi.fn(),
        })}
      />
    );
    await using screen = await render(view(true));
    await expect.element(page.getByRole("button", { name: /Nested task/ })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Tasks: Shown" }))
      .toHaveAttribute("aria-pressed", "true");
    await screen.rerender(view(false));
    expect(page.getByRole("button", { name: /Nested task/ }).query()).toBeNull();
    await expect
      .element(page.getByRole("button", { name: "Tasks: Hidden" }))
      .toHaveAttribute("aria-pressed", "false");
  });

  it("marks the viewer's own cards in words and offers only theirs, remembered", async () => {
    forgetAssignee();
    const raj = { login: "Raj.Kumar@acme.test", name: "Raj Kumar (E)", avatarUrl: null };
    const dana = { login: "dana@acme.test", name: "Dana Lee", avatarUrl: null };
    const rows = [
      entry({ title: "Mine", assignees: [raj] }),
      entry({ title: "Dana's", assignees: [dana] }),
      entry({ title: "Dana's too", assignees: [dana] }),
    ];
    const view = () => (
      <IssuesBoard {...props({ rows, boards: [{ ...BOARD, viewer: "raj.kumar@acme.test" }] })} />
    );
    const first = await render(view());
    const mine = page.getByRole("button", { name: /Mine/ });
    expect(mine.element().textContent).toMatch(/You/);
    expect(mine.element().textContent).toMatch(/Assigned to you/);
    expect(page.getByRole("button", { name: /Dana's too/ }).element().textContent).not.toMatch(
      /You/,
    );
    await userEvent.click(page.getByRole("button", { name: "Assignee: Anyone" }));
    // The viewer comes first, as "Only mine", though others have more.
    expect(
      page
        .getByRole("menuitemradio")
        .all()
        .map((item) => item.element().textContent),
    ).toEqual(["Anyone3", "RKOnly mine1", "DLDana Lee2"]);
    await userEvent.click(page.getByRole("menuitemradio", { name: /Only mine/ }));
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByText("1 of 3 items")).toBeVisible();
    await first[Symbol.asyncDispose]();

    // The pick is remembered on the next visit.
    await using _again = await render(view());
    await expect.element(page.getByRole("button", { name: "Assignee: Only mine" })).toBeVisible();
    expect(page.getByRole("button", { name: /Dana's/ }).query()).toBeNull();
    forgetAssignee();
  });

  it("lays cards out in the team's columns and priority lanes, finished columns folded", async () => {
    const review = entry({
      title: "Teams retrieval",
      boardColumn: "Code Review",
      priority: 1,
      parentKey: "873",
      labels: [
        { name: "Chat", color: null },
        { name: "retrieval", color: null },
        { name: "Sprint 9", color: null },
      ],
      assignees: [{ login: "raj@acme.test", name: "Raj Kumar (E)", avatarUrl: null }],
    });
    const todo = entry({
      title: "Arabic content",
      state: "New",
      boardColumn: "To Do",
      priority: 2,
    });
    const task = entry({ title: "A task", workItemType: "Task" });
    await using _screen = await render(
      <IssuesBoard
        {...props({
          rows: [review, todo, task],
          progressOf: (row) => (row === review ? { done: 2, total: 5 } : null),
        })}
      />,
    );
    const headers = grid().getByRole("columnheader");
    await expect.element(headers.nth(1)).toBeVisible();
    expect(headers.all().map((header) => header.element().textContent)).toEqual([
      "Priority",
      "To Do1",
      "Dev In Progress1",
      "Code Review1",
    ]);
    // Each header stands over its own column's cells.
    expect(Math.round(headers.nth(1).element().getBoundingClientRect().left)).toBe(
      Math.round(
        page
          .getByRole("gridcell", { name: "Priority 2, To Do, 1 items" })
          .element()
          .getBoundingClientRect().left,
      ),
    );
    // A finished column starts folded, as a chip above the grid; the others are open.
    const closedChip = page
      .getByRole("toolbar", { name: "Folded columns" })
      .getByRole("button", { name: "Expand column Closed, 0 items" });
    await expect.element(closedChip).toHaveAttribute("aria-expanded", "false");
    expect(grid().element().contains(closedChip.element())).toBe(false);
    await expect
      .element(page.getByRole("button", { name: "Collapse column To Do, 1 items" }))
      .toHaveAttribute("aria-expanded", "true");
    expect(
      grid()
        .getByRole("rowheader")
        .all()
        .map((cell) => cell.element().textContent),
    ).toEqual(["P11", "P21", "No priority1"]);
    const card = page.getByRole("button", { name: /Teams retrieval/ });
    expect(card.element().textContent).toMatch(/#873/);
    expect(card.element().textContent).toMatch(/2\/5/);
    expect(card.element().textContent).toMatch(/RK/);
    // The avatar names the person in full, without the directory's tags, on hover.
    expect(card.element().textContent).toMatch(/Assigned to Raj Kumar/);
    await userEvent.hover(card.getByText("RK"));
    await expect
      .poll(() => document.querySelector('[data-slot="tooltip-popup"]')?.textContent)
      .toBe("Raj Kumar");
    await userEvent.unhover(card.getByText("RK"));
    // A card with nobody on it says so.
    expect(page.getByRole("button", { name: /Arabic content/ }).element().textContent).toMatch(
      /Unassigned/,
    );
    expect(card.element().textContent).toMatch(/\+1/);
    await expect
      .element(page.getByRole("gridcell", { name: "Priority 1, Code Review, 1 items" }))
      .toContainElement(card.element());
    // A Task is on no board: it sits where its state maps and says its state in words.
    expect(
      page.getByRole("gridcell", { name: "No priority, Dev In Progress, 1 items" }).element()
        .textContent,
    ).toMatch(/Active/);
    await expect.element(page.getByText("3 items")).toBeVisible();
    await expect
      .element(page.getByText(/Finished items are not loaded under the Open filter; choose All/))
      .toBeVisible();
  });

  it("moves by arrow keys as one tab stop and opens a card with Enter", async () => {
    const onSelect = vi.fn();
    const first = entry({ title: "First", boardColumn: "Code Review", priority: 1 });
    const second = entry({ title: "Second", boardColumn: "Code Review", priority: 1 });
    const third = entry({ title: "Third", boardColumn: "To Do", state: "New", priority: 2 });
    await using _screen = await render(
      <>
        <button type="button">before</button>
        <IssuesBoard
          {...props({
            rows: [first, second, third],
            onSelect,
            // One team, so no team picker stands before the board in the tab order.
            boards: [{ ...BOARD, teams: BOARD.teams.slice(0, 1) }],
          })}
        />
      </>,
    );
    await userEvent.click(page.getByRole("button", { name: "before" }));
    await userEvent.tab();
    // The toolbar's rows control comes first, then the board's one tab stop.
    await expect.element(page.getByRole("button", { name: "Rows: Priority" })).toHaveFocus();
    // The folded columns' chips are one tab stop, walked with the arrow keys.
    await userEvent.tab();
    await expect
      .element(page.getByRole("button", { name: "Expand column Dev In Progress, 0 items" }))
      .toHaveFocus();
    await userEvent.keyboard("{ArrowRight}");
    await expect
      .element(page.getByRole("button", { name: "Expand column Closed, 0 items" }))
      .toHaveFocus();
    await userEvent.tab();
    // The one tab stop is the first column header.
    const toDoHeader = page.getByRole("button", { name: /column To Do/ });
    await expect.element(toDoHeader).toHaveFocus();
    await userEvent.keyboard("{ArrowRight}");
    await expect.element(page.getByRole("button", { name: /column Code Review/ })).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(page.getByRole("button", { name: /First/ })).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(page.getByRole("button", { name: /Second/ })).toHaveFocus();
    // Past the last card of the cell, Down goes on to the next lane with a card in this column;
    // P2 has none there, so focus stays.
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(page.getByRole("button", { name: /Second/ })).toHaveFocus();
    // Home reaches the lane's toggle.
    await userEvent.keyboard("{Home}");
    await expect.element(page.getByRole("button", { name: /Collapse Priority 1/ })).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}{ArrowRight}");
    await expect.element(page.getByRole("button", { name: /Third/ })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(onSelect).toHaveBeenCalledWith(third);
    // Only one element of the board is in the tab order.
    expect(
      [...grid().element().querySelectorAll("[data-board-pos]")].filter(
        (element) => (element as HTMLElement).tabIndex === 0,
      ),
    ).toHaveLength(1);
    // Tab leaves the board.
    await userEvent.tab();
    expect(grid().element().contains(document.activeElement)).toBe(false);
  });

  it("makes the card shown beside the board its tab stop", async () => {
    const first = entry({ title: "First", boardColumn: "Code Review", priority: 1 });
    const second = entry({ title: "Second", boardColumn: "Code Review", priority: 1 });
    await using _screen = await render(
      <>
        <button type="button">before</button>
        <IssuesBoard
          {...props({
            rows: [first, second],
            isSelected: (row) => row === second,
            boards: [{ ...BOARD, teams: BOARD.teams.slice(0, 1) }],
          })}
        />
      </>,
    );
    await userEvent.click(page.getByRole("button", { name: "before" }));
    // The rows control, then the folded columns' chips, then the board.
    await userEvent.tab();
    await userEvent.tab();
    await userEvent.tab();
    await expect.element(page.getByRole("button", { name: /Second/ })).toHaveFocus();
    await userEvent.keyboard("{ArrowUp}");
    await expect.element(page.getByRole("button", { name: /First/ })).toHaveFocus();
  });

  it("folds empty columns into chips until they fill or the viewer opens one", async () => {
    const todo = entry({ title: "Plan it", boardColumn: "To Do", state: "New" });
    const review = entry({ title: "Review it", boardColumn: "Code Review" });
    const boards = [{ ...BOARD, teams: BOARD.teams.slice(0, 1) }];
    const headers = () =>
      grid()
        .getByRole("columnheader")
        .all()
        .map((header) => header.element().textContent);
    const chips = () =>
      page
        .getByRole("toolbar", { name: "Folded columns" })
        .getByRole("button")
        .all()
        .map((chip) => chip.element().getAttribute("aria-label"));
    await using screen = await render(
      <IssuesBoard {...props({ rows: [todo], boards, grouped: false })} />,
    );
    await expect.element(grid()).toBeVisible();
    expect(headers()).toEqual(["To Do1"]);
    // The open columns share the board's width rather than keeping a fixed one.
    expect(grid().getByRole("columnheader").element().getBoundingClientRect().width).toBeCloseTo(
      grid().element().getBoundingClientRect().width,
      0,
    );
    // In board order, each a button that opens its column.
    expect(chips()).toEqual([
      "Expand column Dev In Progress, 0 items",
      "Expand column Code Review, 0 items",
      "Expand column Closed, 0 items",
    ]);

    // An empty column opened by the viewer stays open.
    await userEvent.click(
      page.getByRole("button", { name: "Expand column Dev In Progress, 0 items" }),
    );
    expect(headers()).toEqual(["To Do1", "Dev In Progress0"]);
    // A column that gets cards opens by itself.
    await screen.rerender(
      <IssuesBoard {...props({ rows: [todo, review], boards, grouped: false })} />,
    );
    await expect
      .element(page.getByRole("button", { name: "Collapse column Code Review, 1 items" }))
      .toBeVisible();
    expect(headers()).toEqual(["To Do1", "Dev In Progress0", "Code Review1"]);

    // Folding a column with cards moves it to the chips, and the viewer's choice holds.
    await userEvent.click(page.getByRole("button", { name: "Collapse column To Do, 1 items" }));
    expect(headers()).toEqual(["Dev In Progress0", "Code Review1"]);
    expect(chips()).toEqual(["Expand column To Do, 1 items", "Expand column Closed, 0 items"]);
    await screen.rerender(
      <IssuesBoard {...props({ rows: [todo, review], boards, grouped: false })} />,
    );
    expect(chips()).toContain("Expand column To Do, 1 items");

    // From the keyboard, focus follows the column between its chip and its header.
    (
      page.getByRole("button", { name: "Expand column To Do, 1 items" }).element() as HTMLElement
    ).focus();
    await userEvent.keyboard("{Enter}");
    await expect
      .element(page.getByRole("button", { name: "Collapse column To Do, 1 items" }))
      .toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect
      .element(page.getByRole("button", { name: "Expand column To Do, 1 items" }))
      .toHaveFocus();

    // With every column folded, only the chips remain.
    await userEvent.click(
      page.getByRole("button", { name: "Collapse column Code Review, 1 items" }),
    );
    await userEvent.click(
      page.getByRole("button", { name: "Collapse column Dev In Progress, 0 items" }),
    );
    expect(chips()).toHaveLength(4);
    expect(grid().getByRole("columnheader").query()).toBeNull();
  });

  it("opens a finished column that holds cards and draws the selected card past a cell's limit", async () => {
    const closed = entry({ title: "Shipped", state: "Closed", boardColumn: "Closed" });
    const many = Array.from({ length: 30 }, (_, index) =>
      entry({ title: `Story ${index}`, boardColumn: "To Do", state: "New", priority: 3 }),
    );
    await using screen = await render(
      <IssuesBoard
        {...props({ rows: [closed, ...many], status: "all", isSelected: (row) => row === closed })}
      />,
    );
    await expect.element(page.getByRole("button", { name: /Shipped/ })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Collapse column Closed, 1 items" }))
      .toHaveAttribute("aria-expanded", "true");

    await screen.rerender(
      <IssuesBoard
        {...props({
          rows: [closed, ...many],
          status: "all",
          isSelected: (row) => row === many[28],
        })}
      />,
    );
    await expect.element(page.getByRole("button", { name: /Story 28/ })).toBeVisible();
    expect(page.getByRole("button", { name: /Story 29/ }).query()).toBeNull();
    await expect.element(page.getByRole("button", { name: "+1 more" })).toBeVisible();
    // A finished column with cards stays open whether or not a card in it is selected.
    await expect
      .element(page.getByRole("button", { name: "Collapse column Closed, 1 items" }))
      .toHaveAttribute("aria-expanded", "true");
  });

  it("opens a folded priority row when a card in it is selected from the panel", async () => {
    const urgent = entry({ title: "Urgent", boardColumn: "Code Review", priority: 1 });
    const later = entry({ title: "Later", boardColumn: "To Do", state: "New", priority: 2 });
    const rows = [urgent, later];
    await using screen = await render(<IssuesBoard {...props({ rows })} />);
    await userEvent.click(page.getByRole("button", { name: "Collapse Priority 1, 1 items" }));
    expect(page.getByRole("button", { name: /Urgent/ }).query()).toBeNull();

    await screen.rerender(
      <IssuesBoard {...props({ rows, isSelected: (row) => row === urgent })} />,
    );
    await expect.element(page.getByRole("button", { name: /Urgent/ })).toBeVisible();
    // Folding it again by hand keeps it folded with that card still selected.
    await userEvent.click(page.getByRole("button", { name: "Collapse Priority 1, 1 items" }));
    await expect
      .element(page.getByRole("button", { name: "Expand Priority 1, 1 items" }))
      .toHaveAttribute("aria-expanded", "false");
    expect(page.getByRole("button", { name: /Urgent/ }).query()).toBeNull();
  });

  it("drops the rows from the keyboard, then stacks and sorts each column", async () => {
    const onGrouped = vi.fn();
    const onSort = vi.fn();
    const old = entry({
      title: "Old P2",
      boardColumn: "Code Review",
      priority: 2,
      createdAt: "2026-01-01T00:00:00Z",
    });
    const urgent = entry({
      title: "Urgent",
      boardColumn: "Code Review",
      priority: 1,
      createdAt: "2025-01-01T00:00:00Z",
    });
    const plain = entry({
      title: "No priority yet",
      boardColumn: "Code Review",
      createdAt: "2026-06-01T00:00:00Z",
    });
    const fresh = entry({
      title: "Fresh P2",
      boardColumn: "Code Review",
      priority: 2,
      createdAt: "2026-02-01T00:00:00Z",
    });
    const todo = entry({ title: "To do", boardColumn: "To Do", state: "New", priority: 3 });
    const rows = [old, urgent, plain, fresh, todo];
    const boards = [{ ...BOARD, teams: BOARD.teams.slice(0, 1) }];
    const screen = await render(<IssuesBoard {...props({ rows, boards, onGrouped })} />);
    // The control is a labelled menu the keyboard opens and works.
    const control = page.getByRole("button", { name: "Rows: Priority" });
    (control.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    const group = page.getByRole("menuitemcheckbox", { name: "Group by priority" });
    await expect.element(group).toHaveAttribute("aria-checked", "true");
    await userEvent.keyboard("{Enter}");
    expect(onGrouped).toHaveBeenCalledWith(false);
    await userEvent.keyboard("{Escape}");
    await screen[Symbol.asyncDispose]();

    await using _flat = await render(
      <>
        <button type="button">before</button>
        <IssuesBoard {...props({ rows, boards, grouped: false, onSort })} />
      </>,
    );
    expect(grid().getByRole("rowheader").query()).toBeNull();
    expect(
      grid()
        .getByRole("columnheader")
        .all()
        .map((header) => header.element().textContent),
    ).toEqual(["To Do1", "Code Review4"]);
    const review = page.getByRole("gridcell", { name: "Code Review, 4 items" });
    // Priority order: P1, then P2 newest first, then no priority, which a card says in words.
    expect(
      review
        .getByRole("button")
        .all()
        .map(
          (card) =>
            card.element().textContent?.match(/Urgent|Fresh P2|Old P2|No priority yet/)?.[0],
        ),
    ).toEqual(["Urgent", "Fresh P2", "Old P2", "No priority yet"]);
    expect(page.getByRole("button", { name: /No priority yet/ }).element().textContent).toMatch(
      /No priority/,
    );

    // Arrow keys move through whole columns, with no row header to land on.
    await userEvent.click(page.getByRole("button", { name: "before" }));
    await userEvent.tab();
    await expect.element(page.getByRole("button", { name: "Sort: Priority" })).toHaveFocus();
    await userEvent.tab();
    await userEvent.tab();
    await expect.element(page.getByRole("button", { name: /column To Do/ })).toHaveFocus();
    await userEvent.keyboard("{ArrowRight}{ArrowRight}{ArrowDown}{ArrowDown}");
    await expect.element(page.getByRole("button", { name: /Fresh P2/ })).toHaveFocus();
    await userEvent.keyboard("{ArrowLeft}");
    await expect.element(page.getByRole("button", { name: /To do/ })).toHaveFocus();
    await userEvent.keyboard("{ArrowLeft}");
    await expect.element(page.getByRole("button", { name: /To do/ })).toHaveFocus();
    // End reaches the last open column, at its first card.
    await userEvent.keyboard("{End}");
    await expect.element(page.getByRole("button", { name: /Urgent/ })).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
    await expect.element(page.getByRole("button", { name: /No priority yet/ })).toHaveFocus();

    await userEvent.click(page.getByRole("button", { name: "Sort: Priority" }));
    await userEvent.click(page.getByRole("menuitemradio", { name: "Created, newest first" }));
    expect(onSort).toHaveBeenCalledWith("created");
  });

  it("narrows the board to one assignee, with counts, and back to anyone", async () => {
    forgetAssignee();
    const raj = { login: "raj@acme.test", name: "Raj Kumar (E)", avatarUrl: null };
    const dana = { login: "dana@acme.test", name: "Dana Lee", avatarUrl: null };
    await using _screen = await render(
      <IssuesBoard
        {...props({
          rows: [
            entry({ title: "Raj one", assignees: [raj] }),
            entry({ title: "Raj two", assignees: [raj], state: "New", boardColumn: "To Do" }),
            entry({ title: "Dana one", assignees: [dana] }),
            entry({ title: "Nobody's", state: "New", boardColumn: "To Do" }),
          ],
        })}
      />,
    );
    await userEvent.click(page.getByRole("button", { name: "Assignee: Anyone" }));
    expect(
      page
        .getByRole("menuitemradio")
        .all()
        .map((item) => item.element().textContent),
    ).toEqual(["Anyone4", "RKRaj Kumar2", "DLDana Lee1", "Unassigned1"]);
    await userEvent.click(page.getByRole("menuitemradio", { name: /Raj Kumar/ }));
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByRole("button", { name: "Assignee: Raj Kumar" })).toBeVisible();
    await expect.element(page.getByText("2 of 4 items")).toBeVisible();
    expect(page.getByRole("button", { name: /Dana one/ }).query()).toBeNull();
    await expect.element(page.getByRole("button", { name: /Raj two/ })).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Assignee: Raj Kumar" }));
    await userEvent.click(page.getByRole("menuitemradio", { name: /Unassigned/ }));
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByText("1 of 4 items")).toBeVisible();
    await expect.element(page.getByRole("button", { name: /Nobody's/ })).toBeVisible();
    forgetAssignee();
  });

  it("hides the assignee filter when everything is one person's", async () => {
    await using _screen = await render(<IssuesBoard {...props({ rows: [entry({})] })} />);
    await expect.element(page.getByText("1 item", { exact: true })).toBeVisible();
    expect(page.getByRole("button", { name: /Assignee:/ }).query()).toBeNull();
  });

  it("calls out in-progress work that has sat for a week", async () => {
    const stuck = entry({
      title: "Stuck",
      boardColumn: "Code Review",
      updatedAt: "2026-11-20T00:00:00Z",
    });
    const fresh = entry({ title: "Fresh", boardColumn: "Code Review" });
    const waiting = entry({
      title: "Waiting",
      state: "New",
      boardColumn: "To Do",
      updatedAt: "2026-11-20T00:00:00Z",
    });
    await using _screen = await render(
      <IssuesBoard {...props({ rows: [stuck, fresh, waiting] })} />,
    );
    // The column says how many of its cards have sat.
    await expect
      .element(
        page.getByRole("button", {
          name: "Collapse column Code Review, 2 items, 1 with no change in a week",
        }),
      )
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Collapse column To Do, 1 items" }))
      .toBeVisible();
    const card = page.getByRole("button", { name: /Stuck/ });
    await expect.element(card).toBeVisible();
    expect(card.element().textContent).toMatch(/12dNo change in 12 days/);
    // Recent work, and work not yet started, say nothing.
    expect(page.getByRole("button", { name: /Fresh/ }).element().textContent).not.toMatch(
      /No change/,
    );
    expect(page.getByRole("button", { name: /Waiting/ }).element().textContent).not.toMatch(
      /No change/,
    );
  });

  it("brings the card shown beside the board into view when the selection changes", async () => {
    const rows = Array.from({ length: 6 }, (_, index) =>
      entry({ title: `Card ${index}`, boardColumn: "To Do", state: "New" }),
    );
    const scrolled: string[] = [];
    const scrollIntoView = vi
      .spyOn(Element.prototype, "scrollIntoView")
      .mockImplementation(function (this: Element) {
        scrolled.push(this.textContent ?? "");
      });
    try {
      await using screen = await render(
        <IssuesBoard {...props({ rows, isSelected: (row) => row === rows[0] })} />,
      );
      await expect.element(page.getByRole("button", { name: /Card 5/ })).toBeVisible();
      await screen.rerender(
        <IssuesBoard {...props({ rows, isSelected: (row) => row === rows[5] })} />,
      );
      await expect
        .element(page.getByRole("button", { name: /Card 5/ }))
        .toHaveAttribute("aria-current", "true");
      expect(scrolled.at(-1)).toMatch(/Card 5/);
    } finally {
      scrollIntoView.mockRestore();
    }
  });

  it("says when nothing matches, and offers to clear the filters when some are set", async () => {
    const onClearFilters = vi.fn();
    await using screen = await render(<IssuesBoard {...props({ onClearFilters })} />);
    await expect.element(page.getByText("No work items under these filters")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Clear filters" }));
    expect(onClearFilters).toHaveBeenCalledOnce();

    await screen.rerender(<IssuesBoard {...props()} />);
    await expect.element(page.getByText("No work items under these filters")).toBeVisible();
    expect(page.getByRole("button", { name: "Clear filters" }).query()).toBeNull();
  });

  it("shows a long title in full on hover", async () => {
    const title =
      "Retrieval answers cite the Teams channel and the SharePoint page they came from, in Arabic too";
    await using _screen = await render(
      <IssuesBoard {...props({ rows: [entry({ title, boardColumn: "To Do", state: "New" })] })} />,
    );
    await userEvent.hover(page.getByText(title));
    await expect
      .poll(() => document.querySelector('[data-slot="tooltip-popup"]')?.textContent)
      .toBe(title);
  });

  it("folds a lane to its counts and draws a long cell up to a limit", async () => {
    const many = Array.from({ length: 27 }, (_, index) =>
      entry({ title: `Story ${index}`, boardColumn: "To Do", state: "New", priority: 3 }),
    );
    await using _screen = await render(<IssuesBoard {...props({ rows: many })} />);
    const cell = page.getByRole("gridcell", { name: "Priority 3, To Do, 27 items" });
    await expect.element(cell.getByRole("button", { name: /Story 24/ })).toBeVisible();
    expect(cell.getByRole("button", { name: /Story 25/ }).query()).toBeNull();
    await userEvent.click(cell.getByRole("button", { name: "+2 more" }));
    await expect.element(cell.getByRole("button", { name: /Story 26/ })).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Collapse Priority 3, 27 items" }));
    await expect
      .element(page.getByRole("button", { name: "Expand Priority 3, 27 items" }))
      .toHaveAttribute("aria-expanded", "false");
    expect(cell.getByRole("button").query()).toBeNull();
    expect(cell.element().textContent).toBe("27");
  });

  it("offers the other teams' boards and says when more items can be loaded", async () => {
    const onTeam = vi.fn();
    const onLoadMore = vi.fn();
    await using _screen = await render(
      <IssuesBoard
        {...props({
          rows: [entry({ boardColumn: "Code Review" })],
          onTeam,
          moreAvailable: true,
          onLoadMore,
        })}
      />,
    );
    await expect.element(page.getByText("1 item loaded, more available")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Load more" }));
    expect(onLoadMore).toHaveBeenCalledOnce();
    await userEvent.click(page.getByRole("button", { name: "Board team: Web Team" }));
    await userEvent.click(page.getByRole("menuitemradio", { name: "Mobile Team" }));
    expect(onTeam).toHaveBeenCalledWith("Mobile Team");
  });

  it("falls back to state columns when the board cannot be read", async () => {
    await using _screen = await render(
      <IssuesBoard
        {...props({
          boards: [],
          boardsFailed: true,
          rows: [entry({ state: "New" }), entry({ state: "Active" })],
          status: "all",
        })}
      />,
    );
    await expect
      .element(page.getByText("Board columns couldn't be read, so columns are states."))
      .toBeVisible();
    expect(
      grid()
        .getByRole("columnheader")
        .all()
        .map((header) => header.element().textContent),
    ).toEqual(["Priority", "New1", "Active1"]);
  });

  it("shows each card's agent badge in words and offers Work on this on hover", async () => {
    const running = entry({ title: "Agent at it" });
    const asking = entry({ title: "Agent asks" });
    const onWorkOn = vi.fn();
    await using _ = await render(
      <IssuesBoard
        {...props({
          rows: [running, asking],
          agentBadgeOf: (row) => (row === running ? "running" : row === asking ? "waiting" : null),
          onWorkOn,
        })}
      />,
    );
    const card = page.getByRole("button", { name: /Agent at it/ });
    expect(card.element().textContent).toMatch(/Agent running/);
    expect(page.getByRole("button", { name: /Agent asks/ }).element().textContent).toMatch(
      /Waiting on you/,
    );
    await userEvent.hover(card);
    const wrapper = page.elementLocator(card.element().parentElement!);
    await userEvent.click(wrapper.getByRole("button", { name: "Work on this" }));
    expect(onWorkOn).toHaveBeenCalledWith(running);
  });
});
