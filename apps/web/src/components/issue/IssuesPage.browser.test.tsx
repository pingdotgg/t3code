import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  createMergedIssueCandidatesAtoms,
  type IssueCandidatesTarget,
} from "@t3tools/client-runtime/state/issues";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  IssueTrackerKind,
  type IssueCandidates,
  type IssueDetail,
  type IssueListInput,
  type IssueListResult,
} from "@t3tools/contracts/issue";
import type { WorkspaceEnvironment } from "@t3tools/client-runtime/state/workspace";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { Profiler } from "react";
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
  detailAtomFactory: null as
    | ((target: {
        readonly environmentId: EnvironmentId;
        readonly input: { readonly key: string };
      }) => Atom.Atom<AsyncResult.AsyncResult<IssueDetail, Error>>)
    | null,
  search: null as Record<string, unknown> | null,
  listError: null as string | null,
  reload: vi.fn(),
  candidatesHook: null as
    | ((targets: ReadonlyArray<IssueCandidatesTarget>) => {
        readonly labels: IssueCandidates["labels"];
        readonly assignees: IssueCandidates["assignees"];
        readonly error: string | null;
        readonly isPending: boolean;
        readonly truncated: boolean;
        readonly assigneeSearch: ReadonlyArray<IssueCandidatesTarget>;
      })
    | null,
}));
const environmentId = EnvironmentId.make("env-1");
const answers = Atom.make<ReadonlyArray<readonly [EnvironmentId, IssueListResult]>>([]);
const connections = Atom.make<ReadonlyArray<Partial<WorkspaceEnvironment>>>([]);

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
vi.mock(import("~/state/presentation"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentSummaries: {
      ...actual.environmentSummaries,
      get environmentsAtom() {
        return connections as never;
      },
    },
  };
});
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
        return state.detailAtomFactory?.(target) ?? actual.issueEnvironment.detail(target);
      }) as never,
    },
    useIssueList: () => ({
      answers: useAtomValue(answers),
      readAnswers: () => state.registry.get(answers),
      isPending: false,
      awaitingFirstAnswer: false,
      error: state.listError,
      refresh: () => {},
      reload: state.reload,
      retry: () => {},
    }),
    useIssueFilterCandidates: (targets: ReadonlyArray<IssueCandidatesTarget>) =>
      state.candidatesHook
        ? state.candidatesHook(targets)
        : {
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
          },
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
import { LIVE_REFRESH_MIN_INTERVAL_MS } from "~/hooks/useLiveRefresh";
import { IssuesPage } from "./IssuesPage";

function setup() {
  state.navigate.mockReset();
  state.loadPage.mockReset();
  state.reload.mockReset();
  state.detailReads = [];
  state.detailAtomFactory = null;
  state.search = null;
  state.listError = null;
  state.candidatesHook = null;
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
  it("names issues, not pull requests, when the issue list cannot load", async () => {
    using setupState = setup();
    state.search = { who: "all", status: "open" };
    state.listError = "The server could not be reached.";
    await using screen = await render(
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>,
    );
    await expect.element(screen.getByText("Could not load issues")).toBeVisible();
    expect(screen.container.textContent).not.toContain("pull requests");
    expect(
      screen.container.querySelector('[data-slot="empty-media"] svg.lucide-circle-dot'),
    ).not.toBeNull();
  });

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

  it("does not add a history entry for every character typed into the search", async () => {
    using setupState = setup();
    setupState.registry.set(answers, [[environmentId, issuePage("7", "Selected issue", "next")]]);
    const ui = () => (
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>
    );
    state.search = selectedIssue;
    await using screen = await render(ui());
    const input = screen.getByRole("searchbox", { name: "Search issues" });

    for (const q of ["a", "ab", "abc"]) {
      await input.fill(q);
      state.search = { ...selectedIssue, q };
      await screen.rerender(ui());
    }

    const edits = state.navigate.mock.calls.map(([options]) => options);
    expect(edits.at(-1)?.search).toMatchObject({ q: "abc", key: "7" });
    expect(edits.filter((options) => options.replace !== true).length).toBeLessThanOrEqual(1);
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

  it("mounts hovered issue detail without re-rendering IssuesPage when it loads", async () => {
    using setupState = setup();
    state.search = { who: "all", status: "open" };
    const page = issuePage("7", "First issue", "next");
    const saved = { ...page, saved: true };
    setupState.registry.set(answers, [[environmentId, saved]]);
    const detailAtom = Atom.make<AsyncResult.AsyncResult<IssueDetail, Error>>(
      AsyncResult.initial(true),
    );
    state.detailAtomFactory = () => detailAtom;
    let renderCount = 0;

    await using screen = await render(
      <RegistryContext value={setupState.registry}>
        <Profiler id="issues-page" onRender={() => (renderCount += 1)}>
          <IssuesPage />
        </Profiler>
      </RegistryContext>,
    );
    using _timers = fakeTimers();

    const row = screen.getByRole("button", { name: /First issue/ }).element() as HTMLElement;
    const rest = async () => {
      await act(() => row.blur());
      await act(() => row.focus());
      await act(() => vi.advanceTimersByTime(150));
      return setupState.registry.getNodes().has(detailAtom);
    };
    expect(await rest()).toBe(false);
    await act(() => setupState.registry.set(answers, [[environmentId, page]]));
    expect(await rest()).toBe(true);
    const rendersAfterHover = renderCount;

    const detail = { ...page.entries[0]!, comments: [], events: [] } as unknown as IssueDetail;
    await act(() => setupState.registry.set(detailAtom, AsyncResult.success(detail)));

    expect(renderCount).toBe(rendersAfterHover);
  });

  it("waits for a machine that connects, unless it failed to before its first answer", async () => {
    using setupState = setup();
    const { registry } = setupState;
    state.search = { who: "all", status: "open" };
    const live = issuePage("7", "First issue", "next");
    const saved = { ...live, saved: true };
    using _timers = fakeTimers();
    await using screen = await render(
      <RegistryContext value={registry}>
        <IssuesPage />
      </RegistryContext>,
    );
    const button = screen.getByRole("button", { name: "Refresh issues" });
    const cases: ReadonlyArray<
      [WorkspaceEnvironment["connectionState"], string | null, IssueListResult, boolean]
    > = [
      ["connected", null, live, true],
      ["connecting", null, saved, false],
      ["reconnecting", null, saved, false],
      ["reconnecting", "Down", saved, true],
      ["reconnecting", null, live, false],
      ["reconnecting", "Down", live, false],
      ["error", "Refused", live, true],
      ["offline", null, saved, true],
    ];
    for (const [connectionState, connectionError, answer, settled] of cases) {
      state.reload.mockClear();
      await act(() => {
        registry.set(connections, [{ environmentId, connectionState, connectionError }]);
        registry.set(answers, [[environmentId, answer]]);
      });
      await act(() => vi.advanceTimersByTime(LIVE_REFRESH_MIN_INTERVAL_MS));
      await act(() => window.dispatchEvent(new Event("focus")));
      const seen = [
        state.reload.mock.calls.length === 1,
        !button.element().hasAttribute("disabled"),
      ];
      expect(seen, `${connectionState}, ${connectionError}, ${"saved" in answer}`).toEqual([
        settled,
        settled,
      ]);
    }
  });

  it("merges labels and assignees case-insensitively and reconciles saved filter casing", async () => {
    using setupState = setup();
    const { registry } = setupState;
    const envTwo = EnvironmentId.make("env-2");
    const tracker = IssueTrackerKind.make("github");
    const capabilities = {
      create: true,
      edit: true,
      comment: true,
      labels: true,
      assignees: true,
      reactions: true,
      templates: false,
      linkedPullRequests: true,
      events: true,
      search: true,
    };
    const scopePage = (scope: string, projectId: string): IssueListResult => ({
      viewers: {},
      trackers: [
        {
          tracker,
          host: "github.com",
          projectCount: 1,
          configured: true,
          capabilities,
          detail: null,
        },
      ],
      errors: [],
      entries: [],
      nextCursors: {},
      scopes: [{ projectId: ProjectId.make(projectId), tracker, host: "github.com", scope }],
    });
    registry.set(answers, [
      [environmentId, scopePage("acme/app", "p1")],
      [envTwo, scopePage("acme/api", "p2")],
    ]);
    const firstCandidates = Atom.make<AsyncResult.AsyncResult<IssueCandidates, string>>(
      AsyncResult.success({
        labels: [{ name: "Bug", color: "d73a4a", description: "Something is broken" }],
        assignees: [{ id: "1", login: "Alice", name: "Alice Smith", avatarUrl: null }],
        truncated: false,
      }),
    );
    const secondCandidates = Atom.make<AsyncResult.AsyncResult<IssueCandidates, string>>(
      AsyncResult.success({
        labels: [{ name: "bug", color: "ff0000", description: null }],
        assignees: [{ id: "2", login: "alice", name: null, avatarUrl: null }],
        truncated: false,
      }),
    );
    const mergedCandidates = createMergedIssueCandidatesAtoms((target) =>
      target.environmentId === environmentId ? firstCandidates : secondCandidates,
    );
    state.candidatesHook = (targets) => {
      const view = useAtomValue(mergedCandidates.atom(targets));
      return { ...view, error: null };
    };
    // Saved filters use the old lowercase spelling while the merged candidates return Title Case.
    state.search = { who: "all", status: "open", label: ["bug"], assignee: "alice" };

    await using screen = await render(
      <RegistryContext value={registry}>
        <IssuesPage />
      </RegistryContext>,
    );

    await userEvent.click(screen.getByRole("button", { name: /Filters/ }));
    await userEvent.hover(page.getByRole("menuitem", { name: /Labels/ }));
    await userEvent.click(page.getByRole("menuitem", { name: /Labels/ }));
    await expect.element(page.getByRole("menuitemcheckbox", { name: "Bug" })).toBeVisible();

    const labelItems = page.getByRole("menuitemcheckbox").elements();
    expect(labelItems.map((el) => el.textContent?.trim())).toEqual(["Bug"]);
    await expect
      .element(page.getByRole("menuitemcheckbox", { name: "Bug" }))
      .toHaveAttribute("aria-checked", "true");

    // Toggling the offered "Bug" label clears the saved "bug" filter instead of adding a duplicate.
    await userEvent.click(page.getByRole("menuitemcheckbox", { name: "Bug" }));
    expect(state.navigate).toHaveBeenCalled();
    expect(state.navigate.mock.calls.at(-1)?.[0]?.search.label).toBeUndefined();

    // Close the Labels submenu and open Assignee submenu to verify only one "Alice" entry exists and is checked.
    await userEvent.keyboard("{Escape}");
    await userEvent.hover(page.getByRole("menuitem", { name: /Assignee/ }));
    await userEvent.click(page.getByRole("menuitem", { name: /Assignee/ }));
    await expect.element(page.getByRole("menuitemradio", { name: /Alice/ })).toBeVisible();
    const assigneeItems = page.getByRole("menuitemradio").elements();
    expect(assigneeItems.map((el) => el.textContent?.trim())).toEqual([
      "Anyone",
      "Alice · Alice Smith",
    ]);
    await expect
      .element(page.getByRole("menuitemradio", { name: /Alice/ }))
      .toHaveAttribute("aria-checked", "true");
    await userEvent.click(page.getByRole("menuitemradio", { name: "Anyone" }));
    expect(state.navigate.mock.calls.at(-1)?.[0]?.search.assignee).toBeUndefined();
  });
});
