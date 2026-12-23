import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  type IssueListInput,
  type IssueListResult,
} from "@t3tools/contracts";
import type { EnvironmentConnectionSummary } from "@t3tools/client-runtime/state/presentation";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";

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
  search: null as Record<string, string> | null,
  listError: null as string | null,
  reload: vi.fn(),
}));
const environmentId = EnvironmentId.make("env-1");
const answers = Atom.make<ReadonlyArray<readonly [EnvironmentId, IssueListResult]>>([]);
const connections = Atom.make<ReadonlyArray<Partial<EnvironmentConnectionSummary>>>([]);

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
vi.mock(import("~/state/issues"), async (original) => ({
  ...(await original()),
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
}));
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
  state.search = null;
  state.listError = null;
  const registry = AtomRegistry.make();
  state.registry = registry;
  useRightPanelStore.setState({ byThreadKey: {}, userActionRevisionByThreadKey: {} });
  return { registry, [Symbol.dispose]: () => registry.dispose() };
}

const panelSurfaces = () =>
  selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ISSUES_PANEL_REF).surfaces;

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

it("names issues, not pull requests, when the issue list cannot load", async () => {
  using setupState = setup();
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

it("waits for a machine that connects, unless it failed to before its first answer", async () => {
  using setupState = setup();
  const { registry } = setupState;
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
    [EnvironmentConnectionSummary["connectionState"], string | null, IssueListResult, boolean]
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
    const seen = [state.reload.mock.calls.length === 1, !button.element().hasAttribute("disabled")];
    expect(seen, `${connectionState}, ${connectionError}, ${"saved" in answer}`).toEqual([
      settled,
      settled,
    ]);
  }
});
