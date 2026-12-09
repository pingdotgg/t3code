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
  listTargets: [] as ReadonlyArray<{ environmentId: string }>,
  remoteEnabled: false,
  localEnabled: true,
  remoteConfigCached: true,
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
        entry: { enabled: state.localEnabled },
        serverConfig: { environment: { capabilities: { issues: true } } },
      },
      {
        environmentId: "env-2",
        label: "Switched off",
        entry: { enabled: state.remoteEnabled },
        serverConfig: state.remoteConfigCached
          ? { environment: { capabilities: { issues: true } } }
          : null,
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
    useIssueList: (targets: ReadonlyArray<{ environmentId: string }>) => {
      state.listTargets = targets;
      return {
        answers: useAtomValue(answers),
        readAnswers: () => state.registry.get(answers),
        isPending: false,
        error: null,
        refresh: () => {},
        reload: () => {},
        retry: () => {},
      };
    },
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
  state.remoteEnabled = false;
  state.localEnabled = true;
  state.remoteConfigCached = true;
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

describe("IssuesPage targets", () => {
  it("does not read an environment switched off in Settings", async () => {
    using setupState = setup();
    useRightPanelStore.getState().openIssue(ISSUES_PANEL_REF, {
      environmentId,
      projectId: ProjectId.make("project-1"),
      tracker: "github",
      scope: "owner/repo",
      key: "8",
    });
    state.search = { ...selectedIssue, selectedEnvironmentId: "env-2" };
    const ui = () => (
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>
    );
    await using screen = await render(ui());
    expect(state.listTargets.map((target) => target.environmentId)).toEqual(["env-1"]);
    await expect.element(screen.getByText("Turned off in settings.")).toBeVisible();
    await act(() => (screen.getByRole("button", { name: /^#8/ }).element() as HTMLElement).click());
    await vi.waitFor(() => {
      expect(state.detailReads.some((target) => target.includes('"key":"8"'))).toBe(true);
    });
    await act(() => (screen.getByRole("button", { name: /^#7/ }).element() as HTMLElement).click());
    await expect.element(screen.getByText("Turned off in settings.")).toBeVisible();
    expect(state.detailReads.filter((target) => target.includes('"env-2"'))).toEqual([]);
    state.remoteEnabled = true;
    await screen.rerender(ui());
    await vi.waitFor(() => {
      expect(state.detailReads.some((target) => target.includes('"env-2"'))).toBe(true);
    });
  });

  it("resolves an issue without a named environment to no server while one is off", async () => {
    using setupState = setup();
    // env-1 sorts first and is on; env-2 is off and, as after a cold launch, has no cached config.
    state.remoteConfigCached = false;
    const { selectedEnvironmentId: _named, ...unnamed } = selectedIssue;
    state.search = unnamed;
    const ui = () => (
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>
    );
    await using screen = await render(ui());
    await expect.element(screen.getByText("Turned off in settings.")).toBeVisible();
    expect(state.detailReads).toEqual([]);
    state.search = { ...selectedIssue, key: "9" };
    await screen.rerender(ui());
    await vi.waitFor(() => {
      expect(state.detailReads.some((target) => target.includes('"key":"9"'))).toBe(true);
    });
    expect(state.detailReads.filter((target) => target.includes('"key":"7"'))).toEqual([]);
    state.remoteEnabled = true;
    state.remoteConfigCached = true;
    state.search = unnamed;
    await screen.rerender(ui());
    await vi.waitFor(() => {
      expect(state.detailReads.some((target) => target.includes('"key":"7"'))).toBe(true);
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
});
