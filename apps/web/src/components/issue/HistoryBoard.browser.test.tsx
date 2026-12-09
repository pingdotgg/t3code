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
  candidates: {} as Record<string, unknown>,
  history: {
    byKey: new Map<string, unknown>(),
    isLoading: false,
    failed: false,
    asked: 0,
    unavailable: 0,
  },
}));

vi.mock(import("~/state/issues"), async (original) => ({
  ...(await original()),
  useIssueFilterCandidates: (() => state.candidates) as never,
}));
vi.mock(import("~/state/issueHistory"), async (original) => ({
  ...(await original()),
  useBoardHistory: (() => state.history) as never,
}));

import { issueHistoryKey } from "~/state/issueHistory";

import { HistoryBoard, type HistoryBoardProps } from "./HistoryBoard";
import { formatScrubDay } from "./TimeTravelScrubber";

/** Local times in November 2026; the 2nd is a Monday and Sprint 7 runs to Friday the 13th. */
const nov = (day: number, hour = 10) => new Date(2026, 10, day, hour).getTime();
const iso = (day: number, hour = 10) => new Date(nov(day, hour)).toISOString();

const BOARD: IssueBoard = {
  teams: [
    {
      name: "Web Team",
      columns: [
        { name: "To Do", kind: "incoming", stateMappings: { "User Story": "New" } },
        { name: "Doing", kind: "in-progress", stateMappings: { "User Story": "Active" } },
        { name: "Review", kind: "in-progress", stateMappings: { "User Story": "Active" } },
        { name: "Done", kind: "outgoing", stateMappings: { "User Story": "Closed" } },
      ],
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

const TEAM = {
  id: "00000000-0000-4000-8000-000000000a01",
  name: "Web Team",
  host: "dev.azure.com",
  scope: "acme/Web App",
  currentIteration: { name: "Sprint 7" },
};
const S6 = "Web App\\Sprint 6";
const S7 = "Web App\\Sprint 7";
const SCOPES = [
  {
    environmentId: "env-1",
    input: {
      projectId: "web",
      tracker: "azure-devops",
      host: "dev.azure.com",
      scope: "acme/Web App",
    },
  },
];

function withSchedule() {
  state.candidates = {
    azureDevOps: {
      iterationPath: [],
      workItemType: [],
      areaPath: [],
      iterationTeams: [TEAM],
      teamIterations: {
        [TEAM.id]: [
          {
            name: "Sprint 6",
            path: S6,
            startDate: "2026-10-19T00:00:00Z",
            finishDate: "2026-10-30T00:00:00Z",
          },
          {
            name: "Sprint 7",
            path: S7,
            startDate: "2026-11-02T00:00:00Z",
            finishDate: "2026-11-13T00:00:00Z",
          },
        ],
      },
    },
  };
}

function entry(
  key: string,
  fields: Omit<Partial<EnvironmentIssueEntry>, "state"> & { state?: string },
): EnvironmentIssueEntry {
  const { state: stateName = "Active", ...rest } = fields;
  return {
    environmentId: EnvironmentId.make("env-1"),
    projectId: ProjectId.make("web"),
    projectTitle: "Web",
    tracker: IssueTrackerKind.make("azure-devops"),
    host: "dev.azure.com",
    scope: "acme/Web App",
    key,
    displayKey: `#${key}`,
    title: `Work item ${key}`,
    url: `https://dev.azure.com/acme/Web%20App/_workitems/edit/${key}`,
    author: null,
    state: { name: stateName, category: stateName === "Closed" ? "closed" : "open" },
    createdAt: iso(1),
    updatedAt: iso(1),
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    workItemType: "User Story",
    ...rest,
  } as EnvironmentIssueEntry;
}

const ROWS = [
  entry("11", { title: "Checkout copy", state: "New", boardColumn: "To Do", priority: 1 }),
  entry("12", { title: "Payment retries", boardColumn: "Doing", priority: 2 }),
  entry("13", { title: "Receipt email", boardColumn: "Review", priority: 3 }),
  entry("14", { title: "Old flag cleanup", boardColumn: "Review", priority: 3 }),
];

function setHistory(histories: ReadonlyArray<IssueHistory>) {
  const byKey = new Map<string, unknown>();
  for (const history of histories) {
    const row = ROWS.find((candidate) => candidate.key === history.key)!;
    byKey.set(issueHistoryKey(row), history);
  }
  state.history = { byKey, isLoading: false, failed: false, asked: ROWS.length, unavailable: 0 };
}

const HISTORIES: ReadonlyArray<IssueHistory> = [
  {
    key: "11",
    revisionCount: 2,
    storyPoints: 3,
    transitions: [
      { at: iso(6), field: "state", from: null, to: "New" },
      { at: iso(6), field: "boardColumn", from: null, to: "To Do" },
      { at: iso(6), field: "iteration", from: null, to: S7 },
    ],
  },
  {
    key: "12",
    revisionCount: 3,
    storyPoints: 5,
    transitions: [
      { at: iso(1), field: "iteration", from: null, to: S6 },
      { at: iso(2), field: "iteration", from: S6, to: S7 },
      { at: iso(1), field: "boardColumn", from: null, to: "To Do" },
      { at: iso(4), field: "boardColumn", from: "To Do", to: "Doing" },
    ],
  },
  {
    key: "13",
    revisionCount: 2,
    transitions: [
      { at: iso(1), field: "iteration", from: null, to: S7 },
      { at: iso(1), field: "boardColumn", from: null, to: "Doing" },
      { at: iso(9), field: "boardColumn", from: "Doing", to: "Review" },
    ],
  },
  {
    key: "14",
    revisionCount: 2,
    transitions: [
      { at: iso(1), field: "iteration", from: null, to: S7 },
      { at: iso(1), field: "boardColumn", from: null, to: "Doing" },
      { at: iso(3), field: "boardColumn", from: "Doing", to: "Review" },
    ],
  },
];

function props(overrides: Partial<HistoryBoardProps> = {}): HistoryBoardProps {
  return {
    rows: ROWS,
    boards: [BOARD],
    boardsLoading: false,
    boardsFailed: false,
    team: null,
    onTeam: vi.fn(),
    iterationTeam: "Web Team",
    isSelected: () => false,
    onSelect: vi.fn(),
    progressOf: () => null,
    status: "all",
    moreAvailable: false,
    loadingMore: false,
    onLoadMore: vi.fn(),
    grouped: false,
    onGrouped: vi.fn(),
    sort: "priority",
    onSort: vi.fn(),
    now: nov(11, 12),
    iterationTeamFilter: TEAM as never,
    scopes: SCOPES as never,
    sprintPath: null,
    ...overrides,
  };
}

const forget = () => {
  localStorage.removeItem("t3.issues.sprintHealthOpen");
  localStorage.removeItem("t3.issues.boardAssignee");
};

describe("HistoryBoard sprint health", () => {
  it("shows days left, scope added, carry-over and the work at risk, opening it on click", async () => {
    forget();
    withSchedule();
    setHistory(HISTORIES);
    const onSelect = vi.fn();
    await using _screen = await render(<HistoryBoard {...props({ onSelect })} />);

    const panel = page.getByRole("region", { name: "Sprint health for Sprint 7" });
    await expect.element(panel).toBeVisible();
    await expect.element(panel.getByText("3 working days left")).toBeVisible();
    await expect.element(panel.getByText("1 at risk")).toBeVisible();
    await expect.element(panel.getByText("Scope added")).toBeVisible();
    await expect.element(panel.getByText("Carried over from Sprint 6")).toBeVisible();
    await expect.element(panel.getByRole("img", { name: /^Items remaining:/ })).toBeVisible();
    await expect.element(panel.getByRole("img", { name: /^Points remaining:/ })).toBeVisible();

    await userEvent.click(panel.getByRole("button", { name: /^Open #11 Checkout copy/ }));
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ key: "11" }));
  });

  it("folds, and stays folded the next time", async () => {
    forget();
    withSchedule();
    setHistory(HISTORIES);
    {
      await using _screen = await render(<HistoryBoard {...props()} />);
      const toggle = page.getByRole("button", { name: /Sprint health/ });
      await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
      await userEvent.click(toggle);
      await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
      expect(page.getByText("Scope added").query()).toBeNull();
    }
    await using _again = await render(<HistoryBoard {...props()} />);
    await expect
      .element(page.getByRole("button", { name: /Sprint health/ }))
      .toHaveAttribute("aria-expanded", "false");
    forget();
  });

  it("shows the sprint being peeked at", async () => {
    forget();
    withSchedule();
    setHistory(HISTORIES);
    await using _screen = await render(<HistoryBoard {...props({ sprintPath: S6 })} />);
    const panel = page.getByRole("region", { name: "Sprint health for Sprint 6" });
    await expect.element(panel.getByText("Sprint ended")).toBeVisible();
  });

  it("hides itself with a note when the history cannot be read, and keeps the board", async () => {
    forget();
    withSchedule();
    state.history = { byKey: new Map(), isLoading: false, failed: true, asked: 4, unavailable: 4 };
    await using _screen = await render(<HistoryBoard {...props()} />);
    await expect
      .element(
        page.getByText(
          "Work item history couldn't be read, so sprint health and column ages are hidden.",
        ),
      )
      .toBeVisible();
    expect(page.getByRole("region", { name: /Sprint health/ }).query()).toBeNull();
    await expect.element(page.getByRole("grid", { name: "Work items board" })).toBeVisible();
    expect(document.querySelector("[data-flow-strip]")).toBeNull();
  });

  it("shows nothing without a current-sprint team", async () => {
    forget();
    withSchedule();
    setHistory(HISTORIES);
    await using _screen = await render(
      <HistoryBoard {...props({ iterationTeamFilter: undefined })} />,
    );
    await expect.element(page.getByRole("grid", { name: "Work items board" })).toBeVisible();
    expect(page.getByRole("region", { name: /Sprint health/ }).query()).toBeNull();
  });
});

const cardTitles = (cell: string) =>
  [
    ...(document
      .querySelector(`[role="gridcell"][aria-label^="${cell},"]`)
      ?.querySelectorAll("button[data-board-pos]") ?? []),
  ].map((card) => card.textContent ?? "");

describe("HistoryBoard flow strip", () => {
  it("shows each column's average and oldest age, and names the bottleneck in words", async () => {
    forget();
    withSchedule();
    setHistory(HISTORIES);
    await using _screen = await render(<HistoryBoard {...props()} />);

    const review = page.getByRole("button", { name: /^Review flow:/ });
    await expect.element(review).toBeVisible();
    expect(review.element().textContent).toBe("avg 5.1d · oldest 8dBottleneck");
    await expect.element(review).toHaveAccessibleName(/Bottleneck/);
    const doing = page.getByRole("button", { name: /^Doing flow:/ });
    await expect.element(doing).toBeVisible();
    expect(doing.element().textContent).toBe("avg 7.1d · oldest 7d");
    // A folded column has no strip.
    expect(page.getByRole("button", { name: /^Done flow:/ }).query()).toBeNull();
  });

  it("sorts that column oldest first on a click, and back on another", async () => {
    forget();
    withSchedule();
    setHistory(HISTORIES);
    await using _screen = await render(<HistoryBoard {...props()} />);

    await expect.element(page.getByText("Receipt email")).toBeVisible();
    expect(cardTitles("Review").map((text) => text.includes("Receipt email"))).toEqual([
      true,
      false,
    ]);
    const review = page.getByRole("button", { name: /^Review flow:/ });
    await userEvent.click(review);
    await expect.element(review).toHaveAttribute("aria-pressed", "true");
    expect(cardTitles("Review")[0]).toContain("Old flag cleanup");
    await userEvent.click(review);
    await expect.element(review).toHaveAttribute("aria-pressed", "false");
    expect(cardTitles("Review")[0]).toContain("Receipt email");
  });

  it("is the header's second stop for the arrow keys", async () => {
    forget();
    withSchedule();
    setHistory(HISTORIES);
    await using _screen = await render(<HistoryBoard {...props()} />);
    const header = page.getByRole("button", { name: /^Collapse column Review/ });
    (header.element() as HTMLElement).focus();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(page.getByRole("button", { name: /^Review flow:/ })).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement?.textContent).toContain("Receipt email");
  });
});

const grid = () => page.getByRole("grid", { name: "Work items board" });
const bannerText = () => document.querySelector("[data-time-travel-banner]")?.textContent ?? "";
const cell = (name: string) => page.getByRole("gridcell", { name, exact: true });

describe("HistoryBoard time travel", () => {
  it("replays where each card was on the day picked, and Today brings the board back", async () => {
    forget();
    withSchedule();
    setHistory(HISTORIES);
    await using _screen = await render(<HistoryBoard {...props()} />);

    await expect.element(cell("Review, 2 items")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Time travel" }));
    const slider = page.getByRole("slider", { name: "Day of the sprint to show" });
    await expect
      .element(slider)
      .toHaveAttribute("aria-valuetext", `Today, ${formatScrubDay(nov(11, 0))}`);

    (slider.element() as HTMLElement).focus();
    await userEvent.keyboard("{Home}{ArrowRight}{ArrowRight}");
    await expect.poll(bannerText).toContain(`Viewing ${formatScrubDay(nov(4, 0))}`);
    // On the 4th: #12 had moved to Doing, #13 was still there, #14 was in Review, and #11 was
    // not yet in the sprint.
    await expect.element(cell("Doing, 2 items")).toBeVisible();
    await expect.element(cell("Review, 1 items")).toBeVisible();
    expect(grid().getByText("Checkout copy").query()).toBeNull();

    await userEvent.click(page.getByRole("button", { name: "Today" }));
    expect(page.getByRole("status").filter({ hasText: "Viewing" }).query()).toBeNull();
    await expect.element(cell("Review, 2 items")).toBeVisible();
    await expect.element(grid().getByText("Checkout copy")).toBeVisible();
  });

  it("plays the sprint from its first day, and pauses", async () => {
    forget();
    withSchedule();
    setHistory(HISTORIES);
    await using _screen = await render(<HistoryBoard {...props()} />);
    await userEvent.click(page.getByRole("button", { name: "Time travel" }));
    await userEvent.click(page.getByRole("button", { name: "Play the sprint day by day" }));
    await expect.poll(bannerText).toContain(`Viewing ${formatScrubDay(nov(2, 0))}`);
    await expect.poll(bannerText).toContain(`Viewing ${formatScrubDay(nov(3, 0))}`);
    await userEvent.click(page.getByRole("button", { name: "Pause" }));
    await expect
      .element(page.getByRole("button", { name: "Play the sprint day by day" }))
      .toBeVisible();
  });

  it("is not offered without history", async () => {
    forget();
    withSchedule();
    state.history = { byKey: new Map(), isLoading: true, failed: false, asked: 4, unavailable: 0 };
    await using _screen = await render(<HistoryBoard {...props()} />);
    await expect.element(page.getByRole("grid", { name: "Work items board" })).toBeVisible();
    expect(page.getByRole("button", { name: "Time travel" }).query()).toBeNull();
  });
});
