import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  type IssueListInput,
  type IssueListResult,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { page, userEvent } from "vite-plus/test/browser";

const selectedIssue = {
  who: "all",
  status: "open",
  selectedEnvironmentId: "env-1",
  selectedProjectId: "project-1",
  tracker: "github",
  scope: "owner/repo",
  key: "7",
} as const;
const state = vi.hoisted(() => ({
  navigate: vi.fn(),
  entries: [] as ReadonlyArray<Record<string, unknown>>,
  children: new Map<string, unknown>(),
  childrenFailed: false,
  search: undefined as unknown,
  loadPage:
    vi.fn<
      (request: { input: IssueListInput }) => Promise<AsyncResult.AsyncResult<IssueListResult>>
    >(),
  registry: null as unknown as AtomRegistry.AtomRegistry,
  detailReads: [] as Array<string>,
  boards: [] as ReadonlyArray<unknown>,
  boardScopes: [] as ReadonlyArray<unknown>,
  listInputs: [] as ReadonlyArray<IssueListInput>,
  /** Every listing asked, the board's and its sprint slivers', in the order asked. */
  listCalls: [] as Array<ReadonlyArray<IssueListInput>>,
  azureDevOpsChoices: undefined as unknown,
  /** When the listing shown was read; null shows no age. */
  fetchedAt: null as number | null,
}));
const environmentId = EnvironmentId.make("env-1");
const answers = Atom.make<ReadonlyArray<readonly [EnvironmentId, IssueListResult]>>([]);

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => state.navigate) as never,
  useSearch: (() => state.search) as never,
}));
vi.mock(import("~/state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await original()),
    primaryServerKeybindingsAtom: Atom.make(DEFAULT_RESOLVED_KEYBINDINGS) as never,
  };
});
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    environments: [
      {
        environmentId: "env-1",
        label: "Local",
        serverConfig: { environment: { capabilities: { issues: true } } },
      },
    ],
  })) as never,
  useIssuesSupported: () => true,
}));
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => [],
}));
/** The Azure DevOps answer for `state.entries`, when a test sets entries directly. */
function entriesAnswers(): ReadonlyArray<readonly [EnvironmentId, IssueListResult]> | null {
  if (state.entries.length === 0) return null;
  // As the tracker answers: Resolved work is closed under Open unless the board asks for it.
  const input = state.listInputs.at(-1);
  const entries = state.entries.filter(
    (entry) =>
      input?.state !== "open" ||
      (entry.state as { category: string }).category !== "closed" ||
      (input.azureDevOps?.openIncludesResolved === true &&
        (entry.state as { name: string }).name === "Resolved"),
  );
  return [
    [
      environmentId,
      {
        viewers: {},
        trackers: [
          {
            tracker: "azure-devops",
            host: "dev.azure.com",
            projectCount: 1,
            capabilities: null,
            configured: true,
            detail: null,
          },
        ],
        entries,
        errors: [],
        nextCursors: {},
      } as unknown as IssueListResult,
    ],
  ];
}
vi.mock(import("~/state/issues"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    issueEnvironment: {
      ...actual.issueEnvironment,
      detail: ((target: Parameters<typeof actual.issueEnvironment.detail>[0]) => {
        state.detailReads.push(JSON.stringify(target));
        return actual.issueEnvironment.detail(target);
      }) as never,
    },
    useIssueBoards: ((scopes: ReadonlyArray<unknown>) => {
      state.boardScopes = scopes;
      return { boards: state.boards, isLoading: false, failed: false };
    }) as never,
    useIssueChildrenForScopes: (() => ({
      byParent: state.children,
      failed: state.childrenFailed,
    })) as never,
    useIssueList: (targets: ReadonlyArray<{ readonly input: IssueListInput }>) => {
      state.listInputs = targets.map((target) => target.input);
      state.listCalls.push(state.listInputs);
      const atomAnswers = useAtomValue(answers);
      return {
        answers: entriesAnswers() ?? atomAnswers,
        readAnswers: () => entriesAnswers() ?? state.registry.get(answers),
        isPending: false,
        error: null,
        fetchedAt: state.fetchedAt,
        refresh: () => {},
        reload: () => {},
        retry: () => {},
      };
    },
    useIssueFilterCandidates: (() => ({
      labels: [
        { name: "bug", color: "d73a4a", description: null },
        { name: "docs", color: "0075ca", description: null },
      ],
      assignees: [
        { id: "1", login: "alice", name: null, avatarUrl: null },
        { id: "2", login: "julius", name: null, avatarUrl: null },
      ],
      ...(state.azureDevOpsChoices === undefined ? {} : { azureDevOps: state.azureDevOpsChoices }),
      error: null,
      isPending: false,
      truncated: false,
    })) as never,
  };
});
vi.mock(import("~/state/use-atom-command"), async (original) => {
  const { useAtomCommand } = await original();
  const { issueEnvironment } = await import("~/state/issues");
  return {
    useAtomCommand: (command, options) =>
      Object.is(command, issueEnvironment.listPage)
        ? (state.loadPage as never)
        : useAtomCommand(command, options),
  };
});

import {
  ISSUES_PANEL_REF,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";
import { IssuesPage } from "./IssuesPage";
import { IssueFiltersMenu } from "./IssueListFilterPickers";

const listOnly = { who: "all", status: "open" } as const;

/** A list page with no issue linked from the URL, so the right panel starts empty. */
function setupList() {
  setup();
  state.search = listOnly;
}

function setup() {
  state.search = selectedIssue;
  state.navigate.mockReset();
  state.entries = [];
  state.children = new Map();
  state.childrenFailed = false;
  state.loadPage.mockReset();
  state.detailReads = [];
  state.boards = [];
  state.boardScopes = [];
  state.listInputs = [];
  state.listCalls = [];
  state.azureDevOpsChoices = undefined;
  state.fetchedAt = null;
  localStorage.removeItem("t3.issues.layout");
  localStorage.removeItem("t3.issues.boardTeam");
  localStorage.removeItem("t3.issues.boardGrouped");
  localStorage.removeItem("t3.issues.boardSort");
  const registry = AtomRegistry.make();
  state.registry = registry;
  useRightPanelStore.setState({ byThreadKey: {}, userActionRevisionByThreadKey: {} });
  return { registry, [Symbol.dispose]: () => registry.dispose() };
}

const panelSurfaces = () =>
  selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ISSUES_PANEL_REF).surfaces;

const cursorKey = "github.com owner/repo";

function issuePage(key: string, title: string, next: string): IssueListResult {
  const tracker = IssueTrackerKind.make("github");
  return {
    viewers: {},
    trackers: [
      {
        tracker,
        host: "github.com",
        projectCount: 1,
        configured: true,
        capabilities: null,
        detail: null,
      },
    ],
    errors: [],
    entries: [
      {
        tracker,
        host: "github.com",
        scope: "owner/repo",
        key,
        displayKey: `#${key}`,
        title,
        url: `https://github.com/owner/repo/issues/${key}`,
        projectId: ProjectId.make("project-1"),
        projectTitle: "repo",
        state: { category: "open", name: "Open" },
        createdAt: "2026-10-01T00:00:00.000Z",
        updatedAt: "2026-10-01T00:00:00.000Z",
        closedAt: null,
        author: null,
        assignees: [],
        labels: [],
        commentCount: 0,
      },
    ],
    nextCursors: { [cursorKey]: next },
  };
}

it("ignores a continuation that settles before React renders the published refresh", async () => {
  using setupState = setup();
  const { registry } = setupState;
  registry.set(answers, [[environmentId, issuePage("1", "Old first page", "old-2")]]);
  const late = Promise.withResolvers<AsyncResult.AsyncResult<IssueListResult>>();
  state.loadPage
    .mockResolvedValueOnce(AsyncResult.success(issuePage("2", "Old second page", "old-3")))
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce(AsyncResult.success(issuePage("5", "Refreshed second page", "new-3")))
    .mockResolvedValue(AsyncResult.success(issuePage("6", "Unexpected third page", "new-4")));
  // Hold the first-page notification until the pending command has completed. The
  // registry value is still available synchronously to code applying the response.
  const subscribe = registry.subscribe.bind(registry);
  let deliverRefresh: (() => void) | undefined;
  using _subscription = vi
    .spyOn(registry, "subscribe")
    .mockImplementation((atom, notify, options) =>
      subscribe(
        atom,
        (value) => {
          if (atom === answers) deliverRefresh = () => notify(value);
          else notify(value);
        },
        options,
      ),
    );
  await using screen = await render(
    <RegistryContext value={registry}>
      <IssuesPage />
    </RegistryContext>,
  );
  const loadMore = screen.getByRole("button", { name: "Load more", exact: true });
  await act(() => (loadMore.element() as HTMLButtonElement).click());
  await expect.element(screen.getByText("Old second page")).toBeVisible();
  await act(() => (loadMore.element() as HTMLButtonElement).click());
  await expect.element(screen.getByRole("button", { name: "Loading…" })).toBeVisible();
  await act(() => {
    registry.set(answers, [[environmentId, issuePage("4", "Refreshed first page", "new-2")]]);
    late.resolve(AsyncResult.success(issuePage("3", "Delayed third page", "old-4")));
  });
  await expect
    .element(screen.getByRole("button", { name: "Loading…", exact: true }))
    .not.toBeInTheDocument();
  expect(deliverRefresh).toBeTypeOf("function");
  await act(() => deliverRefresh?.());

  await expect.element(screen.getByText("Refreshed first page")).toBeVisible();
  expect(screen.getByText("Refreshed second page").element()).toBeVisible();
  expect(screen.getByText("Old first page").query()).toBeNull();
  expect(screen.getByText("Delayed third page").query()).toBeNull();
  expect(state.loadPage.mock.calls.map(([request]) => request.input.cursors?.[cursorKey])).toEqual([
    "old-2",
    "old-3",
    "new-2",
  ]);
});

describe("IssuesPage freshness", () => {
  it("shows how long ago the listing was read beside the refresh button", async () => {
    using _setup = setup();
    state.search = listOnly;
    const now = Date.UTC(2026, 11, 7, 10);
    using _now = vi.spyOn(Date, "now").mockReturnValue(now);
    state.fetchedAt = now - 12 * 60_000;
    await using screen = await render(<IssuesPage />);
    await expect
      .element(screen.getByTestId("issue-list-updated-at"))
      .toHaveTextContent("Updated 12m ago");
  });

  it("shows no age before anything was read", async () => {
    using _setup = setup();
    state.search = listOnly;
    await using screen = await render(<IssuesPage />);
    await expect.element(screen.getByRole("button", { name: "Refresh issues" })).toBeVisible();
    expect(screen.getByTestId("issue-list-updated-at").query()).toBeNull();
  });
});

describe("IssuesPage selection", () => {
  it("hides the issue panel when Back clears the selection and reopens it on Forward", async () => {
    using setupState = setup();
    setupState.registry.set(answers, [[environmentId, issuePage("7", "Selected issue", "next")]]);
    const listOnly = { who: "all", status: "open" };
    state.search = listOnly;
    const ui = () => (
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>
    );
    await using screen = await render(ui());
    const row = screen.getByRole("button", { name: /Selected issue/ });
    const panelOpen = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ISSUES_PANEL_REF)
        .isOpen;

    await act(() => (row.element() as HTMLButtonElement).click());
    state.search = selectedIssue;
    await screen.rerender(ui());
    await expect.element(row).toHaveAttribute("aria-current", "true");
    const tabs = panelSurfaces();

    state.search = listOnly;
    await screen.rerender(ui());
    await expect.element(row).not.toHaveAttribute("aria-current");
    expect(panelOpen()).toBe(false);
    expect(panelSurfaces()).toEqual(tabs);

    state.search = selectedIssue;
    await screen.rerender(ui());
    await expect.element(row).toHaveAttribute("aria-current", "true");
    expect(panelOpen()).toBe(true);
  });
});

describe("IssueFiltersMenu keyboard focus", () => {
  it("focuses the Labels and Assignee search inputs when opened from the keyboard", async () => {
    const onLabels = vi.fn();
    const onAssignee = vi.fn();
    const Icon = () => null;
    await using screen = await render(
      <IssueFiltersMenu
        state="open"
        stateOptions={[{ value: "open", label: "Open", Icon }]}
        onState={() => {}}
        involvement="all"
        involvementOptions={[{ value: "all", label: "All", Icon }]}
        onInvolvement={() => {}}
        azureDevOps={undefined}
        onAzureDevOps={() => {}}
        scopes={[]}
        labels={[]}
        onLabels={onLabels}
        assignee={undefined}
        onAssignee={onAssignee}
        projects={[]}
        hiddenProjects={new Set()}
        onHiddenProjects={() => {}}
      />,
      { router: false },
    );

    const filtersButton = screen.getByRole("button", { name: "Filters" });
    filtersButton.element().focus();
    await userEvent.keyboard("{Enter}");

    const labelsTrigger = page.getByRole("menuitem", { name: /Labels/ });
    const assigneeTrigger = page.getByRole("menuitem", { name: /Assignee/ });
    await expect.element(labelsTrigger).toBeVisible();
    await userEvent.keyboard("{ArrowDown}{ArrowDown}");
    await expect.element(labelsTrigger).toHaveFocus();
    await userEvent.keyboard("{ArrowRight}");

    const labelsSearch = page.getByPlaceholder("Search labels");
    await expect.element(labelsSearch).toHaveFocus();
    await userEvent.keyboard("docs");
    await expect.element(page.getByRole("menuitemcheckbox", { name: /docs/ })).toBeVisible();
    await expect
      .element(page.getByRole("menuitemcheckbox", { name: /bug/ }))
      .not.toBeInTheDocument();
    await userEvent.keyboard("{ArrowDown}{Enter}");
    await vi.waitFor(() => {
      expect(onLabels).toHaveBeenLastCalledWith(["docs"]);
    });

    await userEvent.keyboard("{Escape}");
    await expect.element(labelsTrigger).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}{Enter}");

    const assigneeSearch = page.getByPlaceholder("Search people");
    await expect.element(assigneeSearch).toHaveFocus();
    await userEvent.keyboard("jul");
    await expect.element(page.getByRole("menuitemradio", { name: /julius/ })).toBeVisible();
    await expect
      .element(page.getByRole("menuitemradio", { name: /alice/ }))
      .not.toBeInTheDocument();
    await userEvent.keyboard("{ArrowDown}{ArrowDown}{Enter}");
    await vi.waitFor(() => {
      expect(onAssignee).toHaveBeenLastCalledWith("julius");
    });

    await userEvent.keyboard("{Escape}");
    await expect.element(assigneeTrigger).toHaveFocus();
  });

  it("focuses the Projects search input when opened from the keyboard", async () => {
    const onHiddenProjects = vi.fn();
    const Icon = () => null;
    const projects = Array.from({ length: 9 }, (_, index) => ({
      id: ProjectId.make(`project-${index + 1}`),
      environmentId,
      title: `proj-${index + 1}`,
      workspaceRoot: `/work/proj-${index + 1}`,
    }));
    await using screen = await render(
      <IssueFiltersMenu
        state="open"
        stateOptions={[{ value: "open", label: "Open", Icon }]}
        onState={() => {}}
        involvement="all"
        involvementOptions={[{ value: "all", label: "All", Icon }]}
        onInvolvement={() => {}}
        azureDevOps={undefined}
        onAzureDevOps={() => {}}
        scopes={[]}
        labels={[]}
        onLabels={() => {}}
        assignee={undefined}
        onAssignee={() => {}}
        projects={projects}
        hiddenProjects={new Set()}
        onHiddenProjects={onHiddenProjects}
      />,
      { router: false },
    );

    const filtersButton = screen.getByRole("button", { name: "Filters" });
    filtersButton.element().focus();
    await userEvent.keyboard("{Enter}");

    const projectsTrigger = page.getByRole("menuitem", { name: /Projects/ });
    await expect.element(projectsTrigger).toBeVisible();
    await userEvent.keyboard("{ArrowDown}{ArrowDown}");
    await expect.element(projectsTrigger).toHaveFocus();
    await userEvent.keyboard("{ArrowRight}");

    const projectsSearch = page.getByPlaceholder("Search projects");
    await expect.element(projectsSearch).toHaveFocus();
    await userEvent.keyboard("proj-9");
    await expect.element(projectsSearch).toHaveValue("proj-9");
    await expect.element(page.getByRole("menuitemcheckbox", { name: /proj-9/ })).toBeVisible();
    await expect
      .element(page.getByRole("menuitemcheckbox", { name: /proj-1/ }))
      .not.toBeInTheDocument();
    await userEvent.keyboard("{ArrowDown}{ArrowDown}{Enter}");
    expect(onHiddenProjects).toHaveBeenLastCalledWith([
      [environmentId, ProjectId.make("project-9")],
    ]);

    await userEvent.keyboard("{Escape}");
    await expect.element(projectsTrigger).toHaveFocus();
  });
});

const OPEN = { category: "open", name: "Active" } as const;
const CLOSED = { category: "closed", name: "Closed", closeReason: "completed" } as const;
const entry = (key: string, title: string) => ({
  environmentId: "env-1",
  projectId: "project-1",
  projectTitle: "Project",
  tracker: "azure-devops",
  host: "dev.azure.com",
  scope: "org/proj",
  key,
  displayKey: `#${key}`,
  title,
  url: `https://dev.azure.com/org/proj/_workitems/edit/${key}`,
  author: null,
  state: OPEN,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
  closedAt: null,
  assignees: [],
  labels: [],
  commentCount: 0,
});
const task = (key: string, title: string, done: boolean) => ({
  key,
  displayKey: `#${key}`,
  title,
  url: `https://dev.azure.com/org/proj/_workitems/edit/${key}`,
  state: done ? CLOSED : OPEN,
  assignees: [],
});
const parentKey = (key: string) =>
  `env-1\u0000project-1\u0000dev.azure.com\u0000org/proj\u0000${key}`;
function withChildren(
  key: string,
  tasks: Array<ReturnType<typeof task> & { description?: string }>,
  hiddenCount = 0,
) {
  state.children = new Map([
    ...state.children,
    [parentKey(key), { parentKey: key, tasks, hiddenCount }],
  ]);
}
const FOUR = [
  task("11", "Task A", true),
  task("12", "Task B", true),
  task("13", "Task C", false),
  task("14", "Task D", false),
];

describe("IssuesPage story rows", () => {
  it("story row shows chevron and 2/4 when it has children", async () => {
    setupList();
    state.entries = [entry("10", "Story")];
    withChildren("10", FOUR);
    await using screen = await render(<IssuesPage />);
    expect(screen.container.textContent).toContain("2/4");
    expect(screen.container.querySelector('button[aria-label="Expand tasks"]')).not.toBeNull();
  });

  it("no chevron or 0/0 for a story without children", async () => {
    setupList();
    state.entries = [entry("10", "Story")];
    withChildren("10", []);
    await using screen = await render(<IssuesPage />);
    expect(screen.container.querySelector('button[aria-label="Expand tasks"]')).toBeNull();
    expect(screen.container.textContent).not.toContain("0/0");
  });

  it("expanding shows child rows under the story", async () => {
    setupList();
    state.entries = [entry("10", "Story")];
    withChildren("10", FOUR);
    await using screen = await render(<IssuesPage />);
    expect(screen.container.textContent).not.toContain("Task A");
    await act(() => {
      screen.container
        .querySelector<HTMLButtonElement>('button[aria-label="Expand tasks"]')!
        .click();
    });
    expect(screen.container.textContent).toContain("Task A");
    expect(screen.container.textContent).toContain("Task D");
  });

  it("a task that is also a top-level row renders once, under its parent", async () => {
    setupList();
    state.entries = [entry("10", "Story"), entry("11", "Task A")];
    withChildren("10", FOUR);
    await using screen = await render(<IssuesPage />);
    expect(screen.container.textContent).not.toContain("Task A");
    await act(() => {
      screen.container
        .querySelector<HTMLButtonElement>('button[aria-label="Expand tasks"]')!
        .click();
    });
    expect(screen.container.textContent!.split("Task A")).toHaveLength(2);
  });

  it("open in right panel button opens the story as an issue tab", async () => {
    setupList();
    state.entries = [entry("10", "Story")];
    withChildren("10", FOUR);
    await using screen = await render(<IssuesPage />);
    await act(() => {
      screen.container
        .querySelector<HTMLButtonElement>('button[aria-label="Open in right panel"]')!
        .click();
    });
    expect(panelSurfaces().map((surface) => surface.kind === "issue" && surface.key)).toEqual([
      "10",
    ]);
    expect(state.navigate).toHaveBeenCalledOnce();
  });

  it("clicking a child task opens it as an issue tab", async () => {
    setupList();
    state.entries = [entry("10", "Story")];
    withChildren("10", FOUR);
    await using screen = await render(<IssuesPage />);
    await act(() => {
      screen.container
        .querySelector<HTMLButtonElement>('button[aria-label="Expand tasks"]')!
        .click();
    });
    await act(() => {
      [...screen.container.querySelectorAll("button")]
        .find((button) => button.textContent?.includes("Task C"))!
        .click();
    });
    expect(panelSurfaces().map((surface) => surface.kind === "issue" && surface.key)).toEqual([
      "13",
    ]);
  });

  it("a child task's chevron shows its text in the list without opening it", async () => {
    setupList();
    state.entries = [entry("10", "Story")];
    withChildren("10", [
      { ...task("13", "Task C", false), description: "<p>Check the totals.</p>" },
    ]);
    await using screen = await render(<IssuesPage />);
    await act(() => {
      screen.container
        .querySelector<HTMLButtonElement>('button[aria-label="Expand tasks"]')!
        .click();
    });
    const details = screen.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Show details of #13"]',
    )!;
    expect(details.getAttribute("aria-expanded")).toBe("false");
    await act(() => details.click());
    expect(details.getAttribute("aria-expanded")).toBe("true");
    expect(screen.container.textContent).toContain("Check the totals.");
    expect(panelSurfaces()).toEqual([]);
  });

  it("hiddenCount above zero shows N hidden", async () => {
    setupList();
    state.entries = [entry("10", "Story")];
    withChildren("10", FOUR, 3);
    await using screen = await render(<IssuesPage />);
    await act(() => {
      screen.container
        .querySelector<HTMLButtonElement>('button[aria-label="Expand tasks"]')!
        .click();
    });
    expect(screen.container.textContent).toContain("3 hidden");
  });
});

describe("IssuesPage task loading", () => {
  it("says so when a children batch failed", async () => {
    setupList();
    state.entries = [entry("10", "Story")];
    state.childrenFailed = true;
    await using screen = await render(<IssuesPage />);
    expect(screen.container.textContent).toContain("Tasks couldn't be loaded for some stories");
  });

  it("marks the task open in the right panel as current", async () => {
    setupList();
    state.entries = [entry("10", "Story")];
    withChildren("10", FOUR);
    await using screen = await render(<IssuesPage />);
    await act(() => {
      screen.container
        .querySelector<HTMLButtonElement>('button[aria-label="Expand tasks"]')!
        .click();
    });
    const taskButton = () =>
      [...screen.container.querySelectorAll("button")].find((button) =>
        button.textContent?.includes("Task C"),
      )!;
    expect(taskButton().getAttribute("aria-current")).toBeNull();
    await act(() => taskButton().click());
    expect(taskButton().getAttribute("aria-current")).toBe("true");
  });
});

describe("IssuesPage board", () => {
  const board = {
    teams: [
      {
        name: "Web Team",
        columns: [
          { name: "To Do", kind: "incoming", stateMappings: {} },
          { name: "Code Review", kind: "in-progress", stateMappings: {} },
        ],
      },
    ],
    types: [],
  };

  it("switches to the board, remembers it, and opens a card in the right panel", async () => {
    setupList();
    await page.viewport(1280, 800);
    state.boards = [board];
    state.entries = [
      { ...entry("10", "Story in review"), boardColumn: "Code Review", priority: 1 },
      { ...entry("11", "Story to do"), boardColumn: "To Do", priority: 2 },
    ];
    await using screen = await render(<IssuesPage />);
    // The list is the default, and reads no board.
    expect(screen.getByRole("grid").query()).toBeNull();
    expect(state.boardScopes).toEqual([]);

    await userEvent.click(page.getByRole("button", { name: "Kanban", exact: true }));
    const grid = page.getByRole("grid", { name: "Work items board" });
    await expect.element(grid).toBeVisible();
    expect(state.boardScopes).toEqual([
      {
        environmentId: "env-1",
        projectId: "project-1",
        tracker: "azure-devops",
        host: "dev.azure.com",
        scope: "org/proj",
      },
    ]);
    expect(localStorage.getItem("t3.issues.layout")).toBe(JSON.stringify("board"));

    await userEvent.click(grid.getByRole("button", { name: /Story in review/ }));
    expect(panelSurfaces().map((surface) => surface.kind === "issue" && surface.key)).toEqual([
      "10",
    ]);
    expect(state.navigate).toHaveBeenLastCalledWith({
      search: expect.objectContaining({ key: "10", tracker: "azure-devops", scope: "org/proj" }),
    });

    await userEvent.click(page.getByRole("button", { name: "List", exact: true }));
    await expect.element(page.getByRole("grid")).not.toBeInTheDocument();
    expect(localStorage.getItem("t3.issues.layout")).toBe(JSON.stringify("list"));
  });

  it("shows the sprint by person on the board's listing, and leads a person to the board", async () => {
    setupList();
    await page.viewport(1280, 800);
    localStorage.removeItem("t3.issues.boardAssignee");
    state.boards = [board];
    state.entries = [
      { ...entry("10", "Story in review"), boardColumn: "Code Review", priority: 1 },
      { ...entry("11", "Story to do"), boardColumn: "To Do", priority: 2 },
    ];
    await using _screen = await render(<IssuesPage />);

    await userEvent.click(page.getByRole("button", { name: "People", exact: true }));
    await expect.element(page.getByRole("heading", { name: /Team load/ })).toBeVisible();
    expect(localStorage.getItem("t3.issues.layout")).toBe(JSON.stringify("people"));
    // It reads the same board scopes as the board, so it shares the board's sprint.
    expect(state.boardScopes).toHaveLength(1);

    await userEvent.click(page.getByRole("button", { name: "Show Unassigned on board" }));
    await expect.element(page.getByRole("grid", { name: "Work items board" })).toBeVisible();
    expect(localStorage.getItem("t3.issues.layout")).toBe(JSON.stringify("board"));
    expect(localStorage.getItem("t3.issues.boardAssignee")).toBe(JSON.stringify(" unassigned"));
    localStorage.removeItem("t3.issues.boardAssignee");
  });

  it("remembers the board's rows and sort beside its layout", async () => {
    setupList();
    await page.viewport(1280, 800);
    localStorage.setItem("t3.issues.layout", JSON.stringify("board"));
    state.boards = [board];
    state.entries = [
      { ...entry("10", "Story in review"), boardColumn: "Code Review", priority: 1 },
      { ...entry("11", "Story to do"), boardColumn: "To Do", priority: 2 },
    ];
    await using screen = await render(<IssuesPage />);
    const grid = page.getByRole("grid", { name: "Work items board" });
    await expect.element(grid).toBeVisible();
    expect(grid.getByRole("rowheader").all()).toHaveLength(2);

    await userEvent.click(page.getByRole("button", { name: "Rows: Priority" }));
    await userEvent.click(page.getByRole("menuitemcheckbox", { name: "Group by priority" }));
    await expect.element(grid.getByRole("rowheader")).not.toBeInTheDocument();
    expect(localStorage.getItem("t3.issues.boardGrouped")).toBe("false");
    await userEvent.click(page.getByRole("menuitemradio", { name: "Recently changed" }));
    expect(localStorage.getItem("t3.issues.boardSort")).toBe(JSON.stringify("changed"));
    await userEvent.keyboard("{Escape}");
    await expect
      .element(screen.getByRole("button", { name: "Sort: Recently changed" }))
      .toBeVisible();
  });

  it("clears the search and label filters from an empty board, keeping the rest", async () => {
    setupList();
    await page.viewport(1280, 800);
    localStorage.setItem("t3.issues.layout", JSON.stringify("board"));
    state.search = { ...(listOnly as object), q: "nothing", label: ["Chat"] };
    state.boards = [board];
    // The tracker answers, with nothing open under these filters.
    state.entries = [{ ...entry("12", "Shipped"), state: { name: "Closed", category: "closed" } }];
    await using _screen = await render(<IssuesPage />);
    await userEvent.click(page.getByRole("button", { name: "Clear filters" }));
    const [call] = state.navigate.mock.lastCall ?? [];
    const sent = (call as { search: Record<string, unknown> }).search;
    expect(sent.q).toBeUndefined();
    expect(sent).not.toHaveProperty("label");
    expect(sent).toMatchObject({ who: "all", status: "open" });
  });

  it("shows Resolved work under Open on the board only, in its Ready for Testing column", async () => {
    setupList();
    await page.viewport(1280, 800);
    state.boards = [
      {
        teams: [
          {
            name: "Web Team",
            columns: [
              { name: "Code Review", kind: "in-progress", stateMappings: {} },
              { name: "Ready for Testing", kind: "in-progress", stateMappings: {} },
              { name: "Closed", kind: "outgoing", stateMappings: {} },
            ],
          },
        ],
        types: [],
      },
    ];
    state.entries = [
      { ...entry("10", "Story in review"), boardColumn: "Code Review", priority: 1 },
      {
        ...entry("12", "Story waiting for testing"),
        state: { name: "Resolved", category: "closed" },
        boardColumn: "Ready for Testing",
        priority: 1,
      },
      {
        ...entry("13", "Story shipped"),
        state: { name: "Closed", category: "closed" },
        boardColumn: "Closed",
        priority: 1,
      },
    ];
    await using screen = await render(<IssuesPage />);
    // The list's Open keeps Resolved work closed, as before.
    await expect.element(screen.getByText("Story in review")).toBeVisible();
    expect(screen.getByText("Story waiting for testing").query()).toBeNull();
    expect(state.listInputs[0]?.azureDevOps?.openIncludesResolved).toBeUndefined();

    await userEvent.click(page.getByRole("button", { name: "Kanban", exact: true }));
    const grid = page.getByRole("grid", { name: "Work items board" });
    await expect
      .element(grid.getByRole("button", { name: /Story waiting for testing/ }))
      .toBeVisible();
    expect(
      grid.getByRole("gridcell", { name: "Priority 1, Ready for Testing, 1 items" }).element()
        .textContent,
    ).toMatch(/Story waiting for testing/);
    expect(state.listInputs[0]?.azureDevOps?.openIncludesResolved).toBe(true);
    // Closed work is still not read under Open, and its column stays folded.
    expect(grid.getByText("Story shipped").query()).toBeNull();
    await expect
      .element(page.getByRole("button", { name: "Expand column Closed, 0 items" }))
      .toHaveAttribute("aria-expanded", "false");
    expect(page.getByText("2 items").query()).not.toBeNull();

    await userEvent.click(page.getByRole("button", { name: "List", exact: true }));
    await expect.element(screen.getByText("Story in review")).toBeVisible();
    expect(screen.getByText("Story waiting for testing").query()).toBeNull();
    expect(state.listInputs[0]?.azureDevOps?.openIncludesResolved).toBeUndefined();
  });

  it("peeks at the board team's sprints without the current-sprint filter", async () => {
    setupList();
    await page.viewport(1280, 800);
    localStorage.setItem("t3.issues.layout", JSON.stringify("board"));
    // The picker remembers the team's name; the sprint schedules are keyed by its id.
    localStorage.setItem("t3.issues.boardTeam", JSON.stringify("Web Team"));
    const teamId = "00000000-0000-4000-8000-000000000a04";
    state.azureDevOpsChoices = {
      iterationPath: [],
      workItemType: [],
      areaPath: [],
      iterationTeams: [
        {
          id: teamId,
          name: "Web Team",
          host: "dev.azure.com",
          scope: "org/proj",
          currentIteration: { name: "Sprint 9", finishDate: "2099-12-04T00:00:00Z" },
        },
      ],
      teamIterations: {
        [teamId]: [
          { name: "Sprint 8", path: "proj\\Sprint 8", startDate: "2026-11-09T00:00:00Z" },
          {
            name: "Sprint 9",
            path: "proj\\Sprint 9",
            startDate: "2026-11-23T00:00:00Z",
            finishDate: "2099-12-04T00:00:00Z",
          },
        ],
      },
    };
    state.boards = [board];
    state.entries = [{ ...entry("10", "Story in review"), boardColumn: "Code Review" }];
    await using _screen = await render(<IssuesPage />);

    await expect.element(page.getByText("All work")).toBeVisible();
    await expect.element(page.getByRole("button", { name: /^Peek at Sprint 8/ })).toBeVisible();
    await expect.element(page.getByText("No next sprint yet")).not.toBeInTheDocument();
    // Unfiltered: the board's own listing names no sprint.
    expect(state.listCalls[0]?.[0]?.azureDevOps?.iterationPath).toBeUndefined();

    const navigations = state.navigate.mock.calls.length;
    const asked = state.listCalls.length;
    await userEvent.click(page.getByRole("button", { name: /^Peek at Sprint 9 \(current\)/ }));
    await expect.element(page.getByText("Sprint 9 · current · ends 4 Dec")).toBeVisible();
    await expect.element(page.getByText("No next sprint yet")).toBeVisible();
    // The board's listing now asks for that sprint; the saved filters are left as they were.
    expect(
      state.listCalls
        .slice(asked)
        .some((inputs) => inputs[0]?.azureDevOps?.iterationPath === "proj\\Sprint 9"),
    ).toBe(true);
    expect(state.navigate.mock.calls.length).toBe(navigations);

    await userEvent.click(page.getByRole("button", { name: "Show all" }));
    await expect.element(page.getByText("All work")).toBeVisible();
    expect(state.navigate.mock.calls.length).toBe(navigations);
  });

  it("peeks around a sprint chosen in the filters", async () => {
    setupList();
    await page.viewport(1280, 800);
    localStorage.setItem("t3.issues.layout", JSON.stringify("board"));
    state.search = { ...(listOnly as object), azureDevOps: { iterationPath: "proj\\Sprint 9" } };
    const teamId = "00000000-0000-4000-8000-000000000a04";
    state.azureDevOpsChoices = {
      iterationPath: ["proj\\Sprint 8", "proj\\Sprint 9"],
      workItemType: [],
      areaPath: [],
      iterationTeams: [
        {
          id: teamId,
          name: "Web Team",
          host: "dev.azure.com",
          scope: "org/proj",
          currentIteration: { name: "Sprint 9", finishDate: "2099-12-04T00:00:00Z" },
        },
      ],
      teamIterations: {
        [teamId]: [
          { name: "Sprint 8", path: "proj\\Sprint 8", startDate: "2026-11-09T00:00:00Z" },
          {
            name: "Sprint 9",
            path: "proj\\Sprint 9",
            startDate: "2026-11-23T00:00:00Z",
            finishDate: "2099-12-04T00:00:00Z",
          },
        ],
      },
    };
    state.boards = [board];
    state.entries = [{ ...entry("10", "Story in review"), boardColumn: "Code Review" }];
    await using _screen = await render(<IssuesPage />);

    await expect.element(page.getByText("Sprint 9 · current · ends 4 Dec")).toBeVisible();
    const previous = page.getByRole("button", { name: /^Peek at Sprint 8/ });
    await expect.element(previous).toBeVisible();
    expect(state.listCalls[0]?.[0]?.azureDevOps?.iterationPath).toBe("proj\\Sprint 9");

    const navigations = state.navigate.mock.calls.length;
    const asked = state.listCalls.length;
    await userEvent.click(previous);
    // The board's own listing asks for the peeked sprint in place of the chosen one.
    await expect
      .poll(() =>
        state.listCalls
          .slice(asked)
          .some((inputs) => inputs[0]?.azureDevOps?.iterationPath === "proj\\Sprint 8"),
      )
      .toBe(true);
    expect(state.navigate.mock.calls.length).toBe(navigations);
    await userEvent.click(page.getByRole("button", { name: "Back to Sprint 9" }));
    await expect.element(page.getByText("Sprint 9 · current · ends 4 Dec")).toBeVisible();
  });

  it("falls back to the list on a phone-width window", async () => {
    setupList();
    await page.viewport(400, 800);
    localStorage.setItem("t3.issues.layout", JSON.stringify("board"));
    state.entries = [{ ...entry("10", "Story in review"), boardColumn: "Code Review" }];
    await using screen = await render(<IssuesPage />);
    await expect.element(screen.getByText("Story in review")).toBeVisible();
    expect(screen.getByRole("grid").query()).toBeNull();
    await expect
      .element(page.getByRole("button", { name: "Kanban (needs a wider window)" }))
      .toBeDisabled();
  });
});
