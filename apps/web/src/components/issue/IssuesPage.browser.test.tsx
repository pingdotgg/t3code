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
import { page, userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";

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
  loadPage:
    vi.fn<
      (request: { input: IssueListInput }) => Promise<AsyncResult.AsyncResult<IssueListResult>>
    >(),
  registry: null as unknown as AtomRegistry.AtomRegistry,
  detailReads: [] as Array<string>,
  search: {
    who: "all",
    status: "open",
    selectedEnvironmentId: "env-1",
    selectedProjectId: "project-1",
    tracker: "github",
    scope: "owner/repo",
    key: "7",
  } as Record<string, unknown>,
  issueRawQuery: true,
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
        serverConfig: {
          environment: { capabilities: { issues: true, issueRawQuery: state.issueRawQuery } },
        },
      },
    ],
  })) as never,
  useIssuesSupported: () => true,
}));
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => [],
}));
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
    useIssueList: () => ({
      answers: useAtomValue(answers),
      readAnswers: () => state.registry.get(answers),
      isPending: false,
      error: null,
      refresh: () => {},
      reload: () => {},
      retry: () => {},
    }),
    useIssueFilterCandidates: () => ({
      labels: [
        { name: "bug", color: "d73a4a", description: null },
        { name: "docs", color: "0075ca", description: null },
      ],
      assignees: [
        { id: "1", login: "alice", name: null, avatarUrl: null },
        { id: "2", login: "julius", name: null, avatarUrl: null },
      ],
      error: null,
      isPending: false,
      truncated: false,
    }),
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
import { IssueFiltersMenu } from "./IssueListFilterPickers";
import { IssuesPage } from "./IssuesPage";

function setup(search: Record<string, unknown> = selectedIssue) {
  state.navigate.mockReset();
  state.loadPage.mockReset();
  state.detailReads = [];
  const registry = AtomRegistry.make();
  state.registry = registry;
  state.search = search;
  state.issueRawQuery = true;
  useRightPanelStore.setState({ byThreadKey: {}, userActionRevisionByThreadKey: {} });
  return { registry, [Symbol.dispose]: () => registry.dispose() };
}

const panelSurfaces = () =>
  selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ISSUES_PANEL_REF).surfaces;

const GITHUB_TRACKER = {
  tracker: "github",
  host: "github.com",
  projectCount: 3,
  totalCount: 15,
  capabilities: {
    create: true,
    edit: true,
    comment: true,
    labels: true,
    assignees: true,
    reactions: true,
    templates: true,
    linkedPullRequests: true,
    events: true,
    search: true,
    rawQuery: true,
  },
  configured: true,
  detail: null,
};

const LINEAR_TRACKER = {
  ...GITHUB_TRACKER,
  tracker: "linear",
  host: "linear.app",
  totalCount: undefined,
  capabilities: { ...GITHUB_TRACKER.capabilities, rawQuery: false },
};

const SAMPLE_ENTRY = {
  tracker: "github",
  host: "github.com",
  scope: "octocat/widgets",
  key: "9",
  displayKey: "#9",
  title: "Fix table sorting",
  url: "https://github.com/octocat/widgets/issues/9",
  author: { login: "alice", name: null, avatarUrl: null },
  state: { category: "open", name: "Open" },
  createdAt: "2026-11-26T10:00:00Z",
  updatedAt: "2026-11-29T15:00:00Z",
  closedAt: null,
  assignees: [],
  labels: [],
  commentCount: 1,
  projectId: "project-1",
  projectTitle: "octocat/widgets",
};

function githubAnswers(extraTrackers: ReadonlyArray<unknown> = []) {
  return [
    [
      "env-1",
      {
        viewers: {},
        trackers: [GITHUB_TRACKER, ...extraTrackers],
        entries: [SAMPLE_ENTRY],
        errors: [],
        nextCursors: {},
      },
    ],
  ] as const;
}

describe("IssuesPage shortcuts", () => {
  it("closes the active issue tab on the right panel close shortcut", async () => {
    using _setup = setup();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await using _screen = await render(<IssuesPage />);
    expect(panelSurfaces()).toHaveLength(1);

    await act(() => {
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", { key: "w", ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });

    expect(panelSurfaces()).toEqual([]);
    expect(state.navigate).toHaveBeenCalledOnce();
    expect(state.navigate).toHaveBeenCalledWith({ search: { who: "all", status: "open" } });
  });

  it("ignores right panel shortcuts while a menu is open", async () => {
    using _setup = setup();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await using screen = await render(<IssuesPage />);
    await vi.waitFor(() => expect(panelSurfaces()).toHaveLength(1));

    await userEvent.click(screen.getByRole("button", { name: /^Sort issues:/ }));
    const menu = page.getByRole("menu");
    await expect.element(menu).toBeVisible();

    await act(() => {
      for (const init of [
        { key: "b", ctrlKey: true, altKey: true },
        { key: "w", ctrlKey: true },
      ]) {
        document.body.dispatchEvent(
          new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true }),
        );
      }
    });

    await expect.element(menu).toBeVisible();
    await vi.waitFor(() => {
      expect(
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ISSUES_PANEL_REF)
          .isOpen,
      ).toBe(true);
      expect(panelSurfaces()).toHaveLength(1);
    });
  });
});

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

describe("IssuesPage pagination", () => {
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
    expect(
      state.loadPage.mock.calls.map(([request]) => request.input.cursors?.[cursorKey]),
    ).toEqual(["old-2", "old-3", "new-2"]);
  });
});

describe("IssuesPage GitHub query", () => {
  it("renders query results, exits back to workspace projects, and drops incompatible host on preset", async () => {
    const rawQuery = "is:issue state:open archived:false user:octocat sort:updated-desc";
    using firstSetup = setup({ who: "all", status: "open", rawQuery });
    firstSetup.registry.set(answers, githubAnswers() as never);

    await using screen = await render(
      <RegistryContext value={firstSetup.registry}>
        <IssuesPage />
      </RegistryContext>,
    );
    const input = screen.getByRole("combobox", { name: "GitHub issue query" });
    await expect.element(input).toHaveValue(rawQuery);
    await expect.element(screen.getByText(/15 results/)).toBeInTheDocument();
    await expect.element(screen.getByText("octocat/widgets")).toBeInTheDocument();
    await expect.element(screen.getByText("Fix table sorting")).toBeInTheDocument();

    await screen.getByRole("button", { name: "Exit GitHub query" }).click();
    expect(state.navigate).toHaveBeenCalledWith({
      search: { who: "all", status: "open", q: undefined },
    });

    // A preset clears a remembered non-raw-query host like Linear and keeps the other filters.
    const filters = {
      who: "assigned",
      status: "closed",
      hideProjects: [["env-1", "project-1"]],
      label: ["bug"],
      assignee: "alice",
    };
    using linearSetup = setup({ ...filters, host: "linear.app" });
    linearSetup.registry.set(answers, githubAnswers([LINEAR_TRACKER]) as never);
    await using linearScreen = await render(
      <RegistryContext value={linearSetup.registry}>
        <IssuesPage />
      </RegistryContext>,
    );
    await linearScreen.getByRole("button", { name: "GitHub query views" }).click();
    await page.getByRole("menuitem", { name: /My repositories/ }).click();
    expect(state.navigate).toHaveBeenLastCalledWith({
      search: expect.objectContaining({
        ...filters,
        rawQuery: expect.stringContaining("user:@me"),
      }),
    });
    expect(state.navigate.mock.lastCall?.[0]?.search?.host).toBeUndefined();
  });

  it("keeps what was typed when an earlier keystroke's navigation settles late", async () => {
    using setupState = setup({ who: "all", status: "open", rawQuery: "is:issue" });
    setupState.registry.set(answers, githubAnswers() as never);

    await using screen = await render(
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>,
    );
    const input = screen.getByRole("combobox", { name: "GitHub issue query" });
    await input.fill("is:issue org");
    await input.fill("is:issue org:");
    state.search = { who: "all", status: "open", rawQuery: "is:issue org" };
    await screen.rerender(
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>,
    );
    await expect.element(input).toHaveValue("is:issue org:");

    state.search = { who: "all", status: "open", rawQuery: "is:issue user:octocat" };
    await screen.rerender(
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>,
    );
    await expect.element(input).toHaveValue("is:issue user:octocat");
  });

  it("saves the query being typed, and nothing while it is unfinished", async () => {
    using _storage = { [Symbol.dispose]: () => localStorage.removeItem("t3.issues.savedViews") };
    using setupState = setup({ who: "all", status: "open", label: ["bug"] });
    setupState.registry.set(answers, githubAnswers() as never);

    await using screen = await render(
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>,
    );
    await screen.getByRole("button", { name: "GitHub query views" }).click();
    await page.getByRole("menuitem", { name: /Custom query/ }).click();
    const input = screen.getByRole("combobox", { name: "GitHub issue query" });
    const views = screen.getByRole("button", { name: "Saved issue views" });
    const save = page.getByRole("menuitem", { name: /Save current view/ });

    await input.fill("is:issue org:");
    await views.click();
    await expect.element(save).toBeDisabled();
    await userEvent.keyboard("{Escape}");

    await input.fill("is:issue org:acme");
    await views.click();
    await save.click();
    await page.getByRole("textbox", { name: "View name" }).fill("Acme");
    await userEvent.keyboard("{Enter}");
    await expect
      .poll(() => JSON.parse(localStorage.getItem("t3.issues.savedViews") ?? "[]"))
      .toMatchObject([{ name: "Acme", preferences: { rawQuery: "is:issue org:acme" } }]);
  });

  it("asks for a server update when no environment can run the remembered query", async () => {
    using setupState = setup({ who: "all", status: "open", rawQuery: "is:issue org:acme" });
    state.issueRawQuery = false;

    await using screen = await render(
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>,
    );
    await expect.element(screen.getByText("GitHub queries unavailable")).toBeInTheDocument();
    await expect.element(screen.getByText("No trackers to read")).not.toBeInTheDocument();
  });

  it("handles keyboard autocomplete without hijacking Enter or trapping Tab", async () => {
    using setupState = setup({ who: "all", status: "open", rawQuery: "is:issue state:open" });
    setupState.registry.set(answers, githubAnswers() as never);

    await using screen = await render(
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>,
    );
    const input = screen.getByRole("combobox", { name: "GitHub issue query" });
    await input.click();

    // Enter submits a finished query verbatim even when longer suggestions share a substring.
    await input.fill("comments:0");
    await userEvent.keyboard("{Enter}");
    expect(state.navigate).toHaveBeenLastCalledWith({
      search: expect.objectContaining({ rawQuery: "comments:0" }),
    });

    // Tab and Shift+Tab move focus without inserting row 0; ArrowDown + Tab applies the option.
    await input.fill("is:issue org:");
    const listbox = screen.getByRole("listbox", { name: "GitHub query suggestions" });
    await expect.element(listbox).toBeInTheDocument();
    await userEvent.keyboard("{Tab}");
    await expect.element(input).toHaveValue("is:issue org:");
    await expect.element(input).not.toHaveFocus();

    await input.click();
    await userEvent.keyboard("{ArrowDown}{Shift>}{Tab}{/Shift}");
    await expect.element(input).toHaveValue("is:issue org:");
    await expect.element(input).not.toHaveFocus();

    await input.click();
    await userEvent.keyboard("{ArrowDown}{Tab}");
    await expect.element(input).toHaveValue("is:issue org:octocat ");

    // First Escape dismisses the open listbox; second Escape exits query mode.
    await expect.element(listbox).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await expect.element(listbox).not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    expect(state.navigate).toHaveBeenLastCalledWith({
      search: { who: "all", status: "open", q: undefined },
    });
  });
});

describe("IssuesPage selection", () => {
  it("marks the linked row current when the link omits the public host", async () => {
    using setupState = setup();
    const page = issuePage("7", "Public issue", "next");
    const enterprise = issuePage("7", "Enterprise issue", "next");
    const entry = enterprise.entries[0]!;
    const enterpriseEntry = {
      ...entry,
      host: "ghe.example.com",
      url: "https://ghe.example.com/owner/repo/issues/7",
      projectId: ProjectId.make("project-2"),
    };
    const tracker = { ...enterprise.trackers[0]!, host: "ghe.example.com" };
    setupState.registry.set(answers, [
      [
        environmentId,
        {
          ...page,
          trackers: [...page.trackers, tracker],
          entries: [...page.entries, enterpriseEntry],
        },
      ],
    ]);
    await using screen = await render(
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>,
    );

    await expect
      .element(screen.getByRole("button", { name: /Public issue/ }))
      .toHaveAttribute("aria-current", "true");
    await expect
      .element(screen.getByRole("button", { name: /Enterprise issue/ }))
      .not.toHaveAttribute("aria-current");
  });

  it("prefetches a rested-on row's detail under the key its panel reads", async () => {
    using setupState = setup();
    const page = issuePage("7", "Selected issue", "next");
    const hovered = issuePage("8", "Hovered issue", "next").entries[0]!;
    setupState.registry.set(answers, [
      [environmentId, { ...page, entries: [...page.entries, hovered] }],
    ]);
    await using screen = await render(
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>,
    );
    const row = screen.getByRole("button", { name: /Hovered issue/ });
    await expect.element(row).toBeVisible();
    using _timers = fakeTimers({ now: 0 });
    const rowReads = () => state.detailReads.filter((read) => read.includes('"key":"8"'));

    await userEvent.hover(row);
    await act(() => vi.advanceTimersByTime(150));
    const prefetched = new Set(rowReads());
    expect(prefetched.size).toBe(1);
    const readsBeforeClick = rowReads().length;

    await act(() => (row.element() as HTMLButtonElement).click());
    await expect.element(row).toHaveAttribute("aria-current", "true");
    expect(rowReads().length).toBeGreaterThan(readsBeforeClick);
    expect(new Set(rowReads())).toEqual(prefetched);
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
