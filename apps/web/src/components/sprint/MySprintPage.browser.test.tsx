import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";

import { render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";

const state = vi.hoisted(() => ({
  threads: [] as unknown[],
  list: { answers: [], isPending: false, error: null } as Record<string, unknown>,
  openWorkItems: vi.fn(),
  openThread: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => [WEB]) as never,
  useQuietThreadShells: (() => state.threads) as never,
}));
vi.mock(import("~/state/issues"), async (original) => ({
  ...(await original()),
  useIssueFilterCandidates: (() => ({
    azureDevOps: {
      iterationPath: [],
      workItemType: [],
      areaPath: [],
      iterationTeams: [TEAM],
      teamIterations: {
        [TEAM.id]: [
          {
            name: "Sprint 9",
            path: "Vantage\\Sprint 9",
            startDate: "2998-12-21T00:00:00Z",
            finishDate: "2999-01-02T00:00:00Z",
          },
        ],
      },
    },
    isPending: false,
    error: null,
  })) as never,
  useIssueList: (() => ({
    fetchedAt: null,
    ...state.list,
    refresh: state.refresh,
    retry: vi.fn(),
  })) as never,
  useIssueBoards: (() => ({ boards: [BOARD], isLoading: false, failed: false })) as never,
}));
vi.mock(import("../sidebar/useAppPageNavigation"), () => ({
  useAppPageNavigation: () =>
    ({ openWorkItems: state.openWorkItems, openThread: state.openThread }) as never,
}));

import { MySprintPage } from "./MySprintPage";

const BOARD = {
  teams: [
    {
      name: "Web Team",
      columns: [
        { name: "To Do", kind: "incoming", stateMappings: {} },
        { name: "Code Review", kind: "in-progress", stateMappings: {} },
        { name: "Closed", kind: "outgoing", stateMappings: {} },
      ],
    },
  ],
  types: [],
};
const WEB = {
  environmentId: "env-1",
  id: "web",
  title: "Vantage web",
  repositoryIdentity: {
    canonicalKey: "dev.azure.com/acme/Vantage/_git/web",
    displayName: "acme/Vantage/_git/web",
    provider: "azure-devops",
    owner: "acme",
    name: "web",
  },
};
const TEAM = {
  id: "00000000-0000-4000-8000-000000000a02",
  name: "Web Team",
  host: "dev.azure.com",
  scope: "acme/Vantage",
  currentIteration: { name: "Sprint 9", finishDate: "2999-01-02T00:00:00Z" },
};
const item = (key: string, title: string, extra: Record<string, unknown>) => ({
  projectId: "web",
  projectTitle: "Vantage web",
  tracker: "azure-devops",
  host: "dev.azure.com",
  scope: "acme/Vantage",
  key,
  displayKey: `#${key}`,
  title,
  url: `https://dev.azure.com/acme/Vantage/_workitems/edit/${key}`,
  author: null,
  state: { name: "Active", category: "open" },
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  closedAt: null,
  assignees: [],
  labels: [],
  commentCount: 0,
  workItemType: "User Story",
  ...extra,
});
const answer = (entries: unknown[]) => [
  ["env-1", { entries, nextCursors: {}, trackers: [], errors: [], viewers: {} }],
];
const SEARCH = { environmentId: EnvironmentId.make("env-1"), projectId: ProjectId.make("web") };
const LONG_TITLE =
  "Let reviewers filter the search results by work item type, area path and iteration";

describe("MySprintPage", () => {
  it("says there is no project to show without one", async () => {
    await using _ = await render(
      <MySprintPage
        search={{ environmentId: SEARCH.environmentId, projectId: ProjectId.make("gone") }}
      />,
    );
    await expect.element(page.getByText("No Azure DevOps project")).toBeVisible();
  });

  it("puts Today's summary above the full-size lanes, and opens items and threads", async () => {
    state.list = {
      answers: answer([
        item("20", LONG_TITLE, { boardColumn: "Code Review", priority: 2 }),
        item("21", "Pick me first", { boardColumn: "To Do", priority: 1 }),
        item("22", "Then me", { boardColumn: "To Do", priority: 3 }),
        item("23", "And me", { boardColumn: "To Do", priority: 4 }),
        item("24", "Last", { boardColumn: "To Do" }),
      ]),
      isPending: false,
      error: null,
    };
    state.threads = [
      makeThreadFixture({
        environmentId: EnvironmentId.make("env-1"),
        id: ThreadId.make("t-1"),
        projectId: ProjectId.make("web"),
        title: "Approve the migration",
        hasPendingApprovals: true,
      }),
    ];
    await using _ = await render(<MySprintPage search={SEARCH} />);
    await expect.element(page.getByRole("heading", { level: 1, name: "Today" })).toBeVisible();
    await expect.element(page.getByText("Sprint 9 · Web Team")).toBeVisible();
    // The sprint's dates come from the team's schedule; it has not started yet.
    await expect
      .element(page.getByRole("progressbar", { name: "Sprint working days" }))
      .toHaveAttribute(
        "aria-valuetext",
        expect.stringMatching(/^Not started · starts \w{3} 2\d Dec$/),
      );

    const today = page.getByRole("region", { name: "Today" });
    const lanes = page.getByRole("region", { name: "Lanes" });
    // Today comes first, as the page's summary.
    expect(
      today.element().compareDocumentPosition(lanes.element()) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // The page names every item in a group, not only the sidebar's first three.
    await expect.element(today.getByRole("heading", { name: "Next up4" })).toBeVisible();
    expect(today.getByRole("button", { name: /^#2[1-4]/ }).all()).toHaveLength(4);
    await userEvent.click(today.getByRole("button", { name: /Approve the migration/ }));
    expect(state.openThread).toHaveBeenCalledWith({ environmentId: "env-1", threadId: "t-1" });

    // Cards show the whole title at reading size.
    await expect.element(lanes.getByRole("heading", { name: "Code ReviewItems: 1" })).toBeVisible();
    const card = lanes.getByRole("button", { name: new RegExp(LONG_TITLE) });
    await expect.element(card).toBeVisible();
    expect(card.element().querySelector(".line-clamp-2")).toBeNull();
    (card.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    expect(state.openWorkItems).toHaveBeenCalledWith(
      expect.objectContaining({ key: "20", azureDevOps: { currentIterationTeam: TEAM } }),
    );
    await userEvent.click(page.getByRole("button", { name: "Refresh" }));
    expect(state.refresh).toHaveBeenCalled();
  });

  it("says so when nothing is assigned", async () => {
    state.list = { answers: answer([]), isPending: false, error: null };
    state.threads = [];
    await using _ = await render(<MySprintPage search={SEARCH} />);
    await expect.element(page.getByText("Nothing assigned to you in this sprint")).toBeVisible();
    expect(page.getByRole("region", { name: "Today" }).query()).toBeNull();
  });
});
