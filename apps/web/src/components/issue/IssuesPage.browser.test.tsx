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
  search: null as Record<string, string> | null,
  trackerConnections: null as unknown,
  listingPending: false,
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
      isPending: state.listingPending,
      error: null,
      refresh: () => {},
      reload: () => {},
      retry: () => {},
    }),
    useIssueTrackerConnections: () =>
      state.trackerConnections as unknown as ReturnType<typeof actual.useIssueTrackerConnections>,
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
  // A resolved connections answer (no standalone trackers), so the source toggle reads as ready.
  state.trackerConnections = new Map<string, never[]>([
    ["env-1", { trackers: [], accounts: [], bindings: {}, accountBindings: {} } as never],
  ]);
  state.listingPending = false;
  const registry = AtomRegistry.make();
  state.registry = registry;
  useRightPanelStore.setState({ byThreadKey: {}, userActionRevisionByThreadKey: {} });
  return { registry, [Symbol.dispose]: () => registry.dispose() };
}

const panelSurfaces = () =>
  selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ISSUES_PANEL_REF).surfaces;

function issuePage(key: string, title: string, next: string): IssueListResult {
  return issuePageOfKind("github", key, title, next);
}

function issuePageOfKind(
  kind: "github" | "linear",
  key: string,
  title: string,
  next: string,
): IssueListResult {
  const tracker = IssueTrackerKind.make(kind);
  const host = kind === "github" ? "github.com" : "linear.app";
  const scope = kind === "github" ? "owner/repo" : "ENG";
  const url =
    kind === "github"
      ? `https://github.com/owner/repo/issues/${key}`
      : `https://linear.app/example/ENG/${key.replace("ENG-", "")}`;
  return {
    viewers: {},
    trackers: [
      {
        tracker,
        host,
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
        host,
        scope,
        key,
        displayKey: kind === "github" ? `#${key}` : key,
        title,
        url,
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
    nextCursors: { [`${host} ${scope}`]: next },
  };
}

function mergedPage(...pages: IssueListResult[]): IssueListResult {
  const nextCursors: Record<string, string> = {};
  for (const page of pages) Object.assign(nextCursors, page.nextCursors);
  return {
    viewers: {},
    trackers: pages.flatMap((page) => page.trackers),
    entries: pages.flatMap((page) => page.entries),
    errors: [],
    nextCursors,
  };
}

/** One project with both a GitHub and a Linear scope, so an error's tracker can be told apart. */
function dualScopePage(
  githubError: { tracker: "github" | "linear"; host: string } | undefined,
  scopesKnown: boolean,
): IssueListResult {
  const tracker = (kind: "github" | "linear") => ({
    tracker: IssueTrackerKind.make(kind),
    host: kind === "github" ? "github.com" : "linear.app",
    projectCount: 1,
    configured: true,
    capabilities: null,
    detail: null,
  });
  return {
    viewers: {},
    trackers: [tracker("github"), tracker("linear")],
    entries: [],
    errors:
      githubError === undefined
        ? []
        : [
            {
              projectId: ProjectId.make("project-1"),
              projectTitle: "repo",
              message: "GitHub says no",
              tracker: IssueTrackerKind.make(githubError.tracker),
              host: githubError.host,
            },
          ],
    ...(scopesKnown
      ? {
          scopes: [
            {
              projectId: ProjectId.make("project-1"),
              tracker: IssueTrackerKind.make("github"),
              host: "github.com",
              scope: "owner/repo",
            },
            {
              projectId: ProjectId.make("project-1"),
              tracker: IssueTrackerKind.make("linear"),
              host: "linear.app",
              scope: "ENG",
            },
          ],
        }
      : {}),
    nextCursors: {},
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

describe("IssuesPage source and assignee filters", () => {
  const mixed = () =>
    mergedPage(
      issuePageOfKind("github", "8", "GitHub bug", "github-next"),
      issuePageOfKind("linear", "ENG-9", "Linear task", "linear-next"),
    );

  it("narrows the list to the chosen source and back to all", async () => {
    using setupState = setup();
    state.search = { who: "all", status: "open" };
    setupState.registry.set(answers, [[environmentId, mixed()]]);
    const ui = () => (
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>
    );
    await using screen = await render(ui());
    await expect.element(screen.getByRole("button", { name: /GitHub bug/ })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /Linear task/ })).toBeVisible();

    const linearToggle = screen.getByRole("button", {
      name: "Filter issues by Linear",
    });
    await act(() => (linearToggle.element() as HTMLButtonElement).click());
    expect(state.navigate).toHaveBeenCalledWith(
      expect.objectContaining({ search: expect.objectContaining({ source: "linear" }) }),
    );

    state.search = { who: "all", status: "open", source: "linear" };
    await screen.rerender(ui());
    await expect.element(screen.getByRole("button", { name: /Linear task/ })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /GitHub bug/ }))
      .not.toBeInTheDocument();

    const allToggle = screen.getByRole("button", { name: "All" });
    await act(() => (allToggle.element() as HTMLButtonElement).click());
    const lastCall = state.navigate.mock.calls.at(-1)?.[0] as { search: Record<string, unknown> };
    expect(lastCall?.search.source).toBeUndefined();
  });

  it("sends assigned to me through the listing's involvement", async () => {
    using setupState = setup();
    state.search = { who: "all", status: "open" };
    setupState.registry.set(answers, [[environmentId, mixed()]]);
    const ui = () => (
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>
    );
    await using screen = await render(ui());
    const assigned = screen.getByRole("button", { name: "Assigned to me" });
    await act(() => (assigned.element() as HTMLButtonElement).click());
    expect(state.navigate).toHaveBeenCalledWith(
      expect.objectContaining({ search: expect.objectContaining({ who: "assigned" }) }),
    );
  });

  it("sends a source with nothing listed to the tracker's settings row", async () => {
    using setupState = setup();
    state.search = { who: "all", status: "open" };
    setupState.registry.set(answers, [[environmentId, mixed()]]);
    const ui = () => (
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>
    );
    await using screen = await render(ui());
    // No jira tracker answers, so the option is a link to Settings instead of a filter.
    const jiraToggle = screen.getByRole("button", { name: "Filter issues by Jira" });
    await act(() => (jiraToggle.element() as HTMLButtonElement).click());
    expect(state.navigate).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "/settings/source-control",
        hash: "issue-tracker-jira",
      }),
    );
  });

  it("sends a sourceless GitHub to the source control provider's row", async () => {
    using setupState = setup();
    state.search = { who: "all", status: "open" };
    // Only Linear listed: GitHub's option points at its provider row, not a tracker row.
    setupState.registry.set(answers, [
      [environmentId, issuePageOfKind("linear", "ENG-9", "Linear task", "linear-next")],
    ]);
    const ui = () => (
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>
    );
    await using screen = await render(ui());
    const githubToggle = screen.getByRole("button", { name: "Filter issues by GitHub" });
    await act(() => (githubToggle.element() as HTMLButtonElement).click());
    expect(state.navigate).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "/settings/source-control",
        hash: "source-control-host-github",
      }),
    );
  });

  it("hides a GitHub error when Linear is the chosen source", async () => {
    using setupState = setup();
    state.search = { who: "all", status: "open", source: "linear" };
    setupState.registry.set(answers, [
      [environmentId, dualScopePage({ tracker: "github", host: "github.com" }, true)],
    ]);
    const ui = () => (
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>
    );
    await using screen = await render(ui());
    await expect.element(screen.getByText(/GitHub says no/)).not.toBeInTheDocument();
  });

  it("shows the error's own tracker under the chosen source", async () => {
    using setupState = setup();
    state.search = { who: "all", status: "open", source: "github" };
    setupState.registry.set(answers, [
      [environmentId, dualScopePage({ tracker: "github", host: "github.com" }, true)],
    ]);
    const ui = () => (
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>
    );
    await using screen = await render(ui());
    await expect.element(screen.getByText(/GitHub says no/)).toBeVisible();
  });

  it("keeps an error from a server that predates tracker identities on errors", async () => {
    using setupState = setup();
    state.search = { who: "all", status: "open", source: "linear" };
    setupState.registry.set(answers, [
      [
        environmentId,
        {
          ...dualScopePage(undefined, false),
          errors: [
            { projectId: ProjectId.make("project-1"), projectTitle: "repo", message: "old" },
          ],
        },
      ],
    ]);
    const ui = () => (
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>
    );
    await using screen = await render(ui());
    await expect.element(screen.getByText(/old/)).toBeVisible();
  });

  it("applies a source filter that has not answered yet instead of opening Settings", async () => {
    using setupState = setup();
    state.search = { who: "all", status: "open" };
    // The listing has not answered, so Jira's absence is only not-read-yet.
    state.listingPending = true;
    setupState.registry.set(answers, []);
    const ui = () => (
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>
    );
    await using screen = await render(ui());
    const jiraToggle = screen.getByRole("button", { name: "Filter issues by Jira" });
    await act(() => (jiraToggle.element() as HTMLButtonElement).click());
    expect(state.navigate).toHaveBeenCalledWith(
      expect.objectContaining({ search: expect.objectContaining({ source: "jira" }) }),
    );
  });
});
