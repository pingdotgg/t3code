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

import { act, render } from "../../../test/render";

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
  search: null as Record<string, unknown> | null,
  issueRawQuery: true,
}));
const environmentId = EnvironmentId.make("env-1");
const answers = Atom.make<ReadonlyArray<readonly [EnvironmentId, IssueListResult]>>([]);

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => state.navigate) as never,
  useSearch: (() => state.search ?? selectedIssue) as never,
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
      assigneeSearch: [],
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

  it("copies the open issue link on Cmd/Ctrl+Shift+C with feedback", async () => {
    using setupState = setup();
    setupState.registry.set(answers, [[environmentId, issuePage("7", "Selected issue", "next")]]);
    const writeText = vi.fn().mockResolvedValue(undefined);
    using _clipboard = vi.spyOn(navigator.clipboard, "writeText").mockImplementation(writeText);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const ui = () => (
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>
    );
    await using screen = await render(ui());
    const row = screen.getByRole("button", { name: /Selected issue/ });
    await act(() => (row.element() as HTMLButtonElement).click());

    await act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "C",
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    expect(writeText).toHaveBeenCalledWith("https://github.com/owner/repo/issues/7");
  });
});
