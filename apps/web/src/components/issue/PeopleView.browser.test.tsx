import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  type IssueBoard,
  type IssueHistory,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";

const state = vi.hoisted(() => ({
  history: {
    byKey: new Map<string, unknown>(),
    isLoading: false,
    failed: false,
    asked: 0,
    unavailable: 0,
  },
}));

vi.mock(import("~/state/issueHistory"), async (original) => ({
  ...(await original()),
  useBoardHistory: (() => state.history) as never,
}));

import { issueHistoryKey } from "~/state/issueHistory";

import { PeopleView, type PeopleViewProps } from "./PeopleView";

const BOARD: IssueBoard = {
  teams: [],
  types: [
    {
      name: "User Story",
      states: [
        { name: "New", category: "proposed" },
        { name: "Active", category: "in-progress" },
        { name: "Resolved", category: "resolved" },
        { name: "Closed", category: "completed" },
      ],
    },
  ],
  viewer: "raj@acme.test",
};

const NOW = Date.parse("2026-12-05T12:00:00Z");
const raj = { login: "raj@acme.test", name: "Raj Kumar", avatarUrl: null };
const dana = { login: "dana@acme.test", name: "Dana Lee", avatarUrl: null };
const ali = { login: "ali@acme.test", name: "Ali Chen", avatarUrl: null };
const bo = { login: "bo@acme.test", name: "Bo Diaz", avatarUrl: null };

let nextId = 100;
function entry(
  fields: Omit<Partial<EnvironmentIssueEntry>, "state"> & { state?: string },
): EnvironmentIssueEntry {
  const id = String(nextId++);
  const { state: stateName = "Active", ...rest } = fields;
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
    state: { name: stateName, category: stateName === "Closed" ? "closed" : "open" },
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-04T00:00:00Z",
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    workItemType: "User Story",
    ...rest,
  } as EnvironmentIssueEntry;
}

function withPoints(row: EnvironmentIssueEntry, storyPoints: number) {
  state.history.byKey.set(issueHistoryKey(row), {
    key: row.key,
    revisionCount: 1,
    transitions: [],
    storyPoints,
  } satisfies IssueHistory);
  return row;
}

function props(overrides: Partial<PeopleViewProps> = {}): PeopleViewProps {
  return {
    rows: [],
    boards: [BOARD],
    boardsLoading: false,
    iterationTeamFilter: undefined,
    status: "all",
    isSelected: () => false,
    onSelect: vi.fn(),
    moreAvailable: false,
    loadingMore: false,
    onLoadMore: vi.fn(),
    onShowOnBoard: vi.fn(),
    now: NOW,
    ...overrides,
  };
}

/** Dana is heavy, Bo light, Raj the viewer; one item is nobody's and one is on GitHub. */
function sprint() {
  state.history.byKey.clear();
  return [
    withPoints(
      entry({ title: "Raj idle", assignees: [raj], updatedAt: "2026-11-20T00:00:00Z" }),
      5,
    ),
    withPoints(entry({ title: "Raj review", assignees: [raj], boardColumn: "Code Review" }), 3),
    entry({ title: "Raj urgent", assignees: [raj], state: "New", priority: 1 }),
    entry({ title: "Raj done", assignees: [raj], state: "Closed" }),
    ...Array.from({ length: 7 }, (_, n) => entry({ title: `Dana ${n}`, assignees: [dana] })),
    entry({ title: "Ali one", assignees: [ali] }),
    entry({ title: "Ali two", assignees: [ali] }),
    entry({ title: "Ali three", assignees: [ali] }),
    entry({ title: "Bo one", assignees: [bo] }),
    entry({ title: "Nobody's", state: "New" }),
    entry({ title: "On GitHub", tracker: IssueTrackerKind.make("github"), assignees: [dana] }),
  ];
}

const rowNames = () =>
  [...document.querySelectorAll("[data-person]")].map(
    (row) => row.querySelector("button span.truncate")?.textContent,
  );

describe("PeopleView", () => {
  it("shows each person's load in words, the viewer first and nobody last", async () => {
    await using _ = await render(<PeopleView {...props({ rows: sprint() })} />);
    expect(rowNames()).toEqual(["Raj Kumar", "Dana Lee", "Ali Chen", "Bo Diaz", "Unassigned"]);
    const textOf = (name: RegExp) =>
      page.getByRole("button", { name, expanded: false }).element().textContent;
    const me = textOf(/Raj Kumar/);
    for (const words of [
      "(You)",
      "4 items · 8 pts: 1 to do, 2 doing, 1 done",
      "1 idle 7+ days",
      "1 P1–2 not started",
      "1 waiting on review or testing",
    ]) {
      expect(me).toContain(words);
    }
    expect(textOf(/Dana Lee/)).toContain("Heavy");
    expect(textOf(/Bo Diaz/)).toContain("Light");
    expect(textOf(/Ali Chen/)).not.toMatch(/Heavy|Light/);
    // Team totals count every Azure DevOps item once; the GitHub row is not in the sprint.
    expect(page.getByRole("status").element().textContent).toBe(
      "16 items · 8 pts: 2 to do, 13 doing, 1 done",
    );
    await expect.element(page.getByText(/team median of 3/)).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "By name", exact: true }));
    expect(rowNames()).toEqual(["Raj Kumar", "Ali Chen", "Bo Diaz", "Dana Lee", "Unassigned"]);
  });

  it("opens a row from the keyboard to list its items by stage, and a card opens its detail", async () => {
    const onSelect = vi.fn();
    await using _ = await render(<PeopleView {...props({ rows: sprint(), onSelect })} />);
    const me = page.getByRole("button", { name: /Raj Kumar/, expanded: false });
    (me.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    const region = page.getByRole("region", { name: "Raj Kumar's items" });
    await expect.element(region).toBeVisible();
    expect(
      [...region.element().querySelectorAll("h3")].map((heading) => heading.textContent),
    ).toEqual(["Not started (1)", "In progress (2)", "Done (1)"]);
    await userEvent.click(page.getByRole("button", { name: /Raj review/ }));
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ title: "Raj review" }));
  });

  it("shows a person on the board by setting the board's assignee pick", async () => {
    localStorage.removeItem("t3.issues.boardAssignee");
    const onShowOnBoard = vi.fn();
    await using _ = await render(<PeopleView {...props({ rows: sprint(), onShowOnBoard })} />);
    await userEvent.click(page.getByRole("button", { name: "Show Dana Lee on board" }));
    expect(localStorage.getItem("t3.issues.boardAssignee")).toBe(JSON.stringify("dana@acme.test"));
    expect(onShowOnBoard).toHaveBeenCalledOnce();
    localStorage.removeItem("t3.issues.boardAssignee");
  });

  it("narrows to the viewer's own row, open, and says when the account is unknown", async () => {
    const view = await render(<PeopleView {...props({ rows: sprint() })} />);
    await userEvent.click(page.getByRole("button", { name: "You", exact: true }));
    expect(rowNames()).toEqual(["Raj Kumar"]);
    await expect.element(page.getByRole("region", { name: "Raj Kumar's items" })).toBeVisible();
    await view[Symbol.asyncDispose]();

    await using _ = await render(
      <PeopleView
        {...props({ rows: sprint(), boards: [{ teams: BOARD.teams, types: BOARD.types }] })}
      />,
    );
    await userEvent.click(page.getByRole("button", { name: "You", exact: true }));
    await expect.element(page.getByText("Couldn't tell which account is yours.")).toBeVisible();
  });

  it("says when counts cover only the loaded items, and when Open hides finished work", async () => {
    const onLoadMore = vi.fn();
    await using _ = await render(
      <PeopleView
        {...props({ rows: sprint(), moreAvailable: true, onLoadMore, status: "open" })}
      />,
    );
    await expect.element(page.getByText(/Counts cover the 16 items loaded so far/)).toBeVisible();
    await expect.element(page.getByText(/Open filter leaves finished work unread/)).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Load more" }));
    expect(onLoadMore).toHaveBeenCalledOnce();
  });
});
