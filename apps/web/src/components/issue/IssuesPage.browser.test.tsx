import "~/index.css";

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
import { page } from "vite-plus/test/browser";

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
  issuesSupported: true,
  listPending: false,
  listError: null as string | null,
  retry: vi.fn(),
  search: null as Record<string, string> | null,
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
        serverConfig: { environment: { capabilities: { issues: true } } },
      },
    ],
  })) as never,
  useIssuesSupported: () => state.issuesSupported,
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
      isPending: state.listPending,
      error: state.listError,
      refresh: () => {},
      reload: () => {},
      retry: state.retry,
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

function setup() {
  state.navigate.mockReset();
  state.loadPage.mockReset();
  state.detailReads = [];
  state.search = null;
  state.issuesSupported = true;
  state.listPending = false;
  state.listError = null;
  state.retry.mockReset();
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

function noteEntry(title: string): IssueListResult["entries"][number] {
  const key = "2026-12-01-aaaaaaaa";
  return {
    tracker: IssueTrackerKind.make("notes"),
    host: "notes",
    scope: "notes",
    key,
    displayKey: key,
    title,
    url: `file:///notes/${key}.md`,
    projectId: ProjectId.make("project-1"),
    projectTitle: "repo",
    state: { category: "open", name: "Open" },
    createdAt: "2026-12-01T09:00:00.000Z",
    updatedAt: "2026-12-01T09:00:00.000Z",
    closedAt: null,
    author: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    repository: "acme/widgets",
  };
}

it("lists no note when the answers include the notes tracker", async () => {
  using setupState = setup();
  state.search = { who: "all", status: "open" };
  const issues = issuePage("9", "Checkout button misaligned", "next");
  setupState.registry.set(answers, [
    [
      environmentId,
      {
        ...issues,
        trackers: [
          ...issues.trackers,
          {
            tracker: IssueTrackerKind.make("notes"),
            host: "notes",
            projectCount: 1,
            configured: true,
            capabilities: null,
            detail: null,
          },
        ],
        entries: [...issues.entries, noteEntry("Buy more coffee filters")],
      },
    ],
  ]);
  await using screen = await render(
    <RegistryContext value={setupState.registry}>
      <IssuesPage />
    </RegistryContext>,
  );

  await expect.element(screen.getByText("Checkout button misaligned")).toBeVisible();
  expect(screen.getByText("Buy more coffee filters").query()).toBeNull();
  expect(screen.getByRole("heading", { name: "Notes" }).query()).toBeNull();
  await act(() =>
    (screen.getByRole("button", { name: /^Filter by tracker/ }).element() as HTMLElement).click(),
  );
  await expect.element(page.getByRole("menuitemradio", { name: /github\.com/ })).toBeVisible();
  expect(page.getByRole("menuitemradio", { name: /Notes/ }).query()).toBeNull();
});

describe("IssuesPage list availability", () => {
  it.each([
    {
      supported: false,
      pending: true,
      error: null,
      content: "Update this environment's RuCode server to browse issues.",
    },
    { supported: true, pending: false, error: null, content: "No trackers to read" },
  ])(
    "shows $content when no list can be displayed",
    async ({ supported, pending, error, content }) => {
      using setupState = setup();
      state.search = { who: "all", status: "open" };
      state.issuesSupported = supported;
      state.listPending = pending;
      state.listError = error;
      await using screen = await render(
        <RegistryContext value={setupState.registry}>
          <IssuesPage />
        </RegistryContext>,
      );
      await expect.element(screen.getByText(content, { exact: true })).toBeVisible();
    },
  );

  it("shows loading until the first issue list arrives", async () => {
    using setupState = setup();
    state.search = { who: "all", status: "open" };
    state.listPending = true;
    const view = () => (
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>
    );
    await using screen = await render(view());
    const loading = screen.getByRole("status", { name: "Loading pull requests" });
    await expect.element(loading).toBeVisible();
    state.listPending = false;
    setupState.registry.set(answers, [
      [environmentId, issuePage("9", "Checkout button misaligned", "next")],
    ]);
    await screen.rerender(view());
    await expect.element(screen.getByText("Checkout button misaligned")).toBeVisible();
    await expect.element(loading).not.toBeInTheDocument();
  });

  it("shows a failed first read and lets the user retry", async () => {
    using setupState = setup();
    state.search = { who: "all", status: "open" };
    state.listError = "Could not read GitHub issues";
    await using screen = await render(
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>,
    );
    await expect.element(screen.getByText("Could not read GitHub issues")).toBeVisible();
    await screen.getByRole("button", { name: "Retry" }).click();
    expect(state.retry).toHaveBeenCalledTimes(1);
  });
});
