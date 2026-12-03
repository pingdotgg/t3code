import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  CHAT_THREAD_TAG,
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import Sidebar from "../../components/Sidebar";
import { SidebarProvider } from "../../components/ui/sidebar";
import { useHandleNewThread } from "../../hooks/useHandleNewThread";
import { useNowMinute } from "../../hooks/useNowMinute";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import { useThreadRouteTarget } from "../../hooks/useThreadRouteTarget";
import {
  readEnvironmentServerConfigLoaded,
  readThreadShell,
  useProjects,
  useQuietThreadShells,
  useServerConfigs,
} from "../../state/entities";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { makeThreadFixture, type ThreadFixtureOverrides } from "../../test-fixtures";
import type { Project, Thread } from "../../types";
import { WORKERS_SHELF_EXPANDED_KEY } from "./workersShelf";

vi.mock("../../state/entities", { spy: true });
vi.mock("../../state/environments", { spy: true });
vi.mock("../../hooks/useHandleNewThread", { spy: true });
vi.mock("../../hooks/useNowMinute", { spy: true });
vi.mock("../../hooks/useThreadRouteTarget", { spy: true });
vi.mock("../../state/use-orchestration-command", { spy: true });
vi.mock("../../components/sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

const ENV_ID = EnvironmentId.make("local");

function makeProject(id: string, title = id): Project {
  return {
    id: ProjectId.make(id),
    environmentId: ENV_ID,
    title,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

function makeSidebarThread(
  overrides: Omit<ThreadFixtureOverrides, "id"> & {
    readonly id: string;
    readonly projectId: ProjectId;
    readonly title: string;
    readonly tags?: ReadonlyArray<string>;
  },
): Thread {
  const { id, tags, ...rest } = overrides;
  const thread = makeThreadFixture({
    environmentId: ENV_ID,
    id: ThreadId.make(id),
    ...rest,
  });
  return {
    ...thread,
    source: {
      ...thread.source,
      ...(tags === undefined ? {} : { tags }),
    },
  };
}

function setupSidebarEnvironment(
  stack: DisposableStack,
  options: {
    readonly projects: readonly Project[];
    readonly threads: readonly Thread[];
    readonly boringSidebarEnabled?: boolean;
    readonly routeThreadRef?: ScopedThreadRef | null;
    readonly settleCommand?: ReturnType<typeof vi.fn>;
  },
) {
  const previousSettings = getClientSettings();
  stack.defer(() => {
    __setClientSettingsForTests(previousSettings);
    window.localStorage.removeItem(WORKERS_SHELF_EXPANDED_KEY);
    vi.mocked(useProjects).mockReset();
    vi.mocked(useQuietThreadShells).mockReset();
    vi.mocked(useThreadRouteTarget).mockReset();
    vi.mocked(useHandleNewThread).mockReset();
    vi.mocked(useServerConfigs).mockReset();
    vi.mocked(useNowMinute).mockReset();
    vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
    vi.mocked(readThreadShell).mockReset();
    vi.mocked(useOrchestrationCommand).mockReset();
  });

  window.localStorage.removeItem(WORKERS_SHELF_EXPANDED_KEY);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: options.boringSidebarEnabled ?? false,
    sidebarWorkingShelfEnabled: false,
  });

  const routeThreadRef = options.routeThreadRef ?? null;
  vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
  vi.mocked(useProjects).mockReturnValue([...options.projects]);
  vi.mocked(useQuietThreadShells).mockReturnValue([...options.threads]);
  vi.mocked(useThreadRouteTarget).mockReturnValue(
    routeThreadRef ? { kind: "server", threadRef: routeThreadRef } : null,
  );
  vi.mocked(useHandleNewThread).mockReturnValue({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: options.projects[0]
      ? { environmentId: options.projects[0].environmentId, projectId: options.projects[0].id }
      : null,
    defaultProjectFallbackReady: true,
    handleNewThread: vi.fn().mockResolvedValue(null),
    routeDraftId: null,
    routeThreadRef,
  });
  vi.mocked(useServerConfigs).mockReturnValue(
    new Map([
      [ENV_ID, { environment: { capabilities: {} } } as unknown as EnvironmentServerConfig],
    ]),
  );
  vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
  if (options.settleCommand) {
    vi.mocked(useOrchestrationCommand).mockReturnValue(options.settleCommand as never);
  }
}

describe("Sidebar Workers shelf", () => {
  it("folds non-Chat threads into a collapsed Workers shelf by default and persists expansion", async () => {
    using stack = new DisposableStack();
    const project = makeProject("alpha", "Alpha");
    const chat = makeSidebarThread({
      id: "chat-1",
      projectId: project.id,
      title: "Chat discussion",
      tags: [CHAT_THREAD_TAG],
    });
    const workerClassic = makeSidebarThread({
      id: "worker-1",
      projectId: project.id,
      title: "Classic worker",
      tags: [],
    });
    const workerScheduled = makeSidebarThread({
      id: "worker-2",
      projectId: project.id,
      title: "Scheduled audit",
      tags: ["scheduled"],
    });
    setupSidebarEnvironment(stack, {
      projects: [project],
      threads: [chat, workerClassic, workerScheduled],
    });

    const tree = () => (
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} workersShelfEnabled />
      </SidebarProvider>
    );

    {
      await using screen = await render(tree());
      await expect.element(screen.getByText("Chat discussion", { exact: true })).toBeVisible();
      const toggle = screen.getByTestId("sidebar-workers-shelf-toggle");
      await expect.element(toggle).toBeVisible();
      await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
      await expect.element(toggle).toHaveTextContent("Workers2");
      expect(screen.container.textContent).not.toContain("Classic worker");
      expect(screen.container.textContent).not.toContain("Scheduled audit");

      await userEvent.click(toggle);
      await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
      await expect.element(screen.getByText("Classic worker", { exact: true })).toBeVisible();
      await expect.element(screen.getByText("Scheduled audit", { exact: true })).toBeVisible();
      expect(window.localStorage.getItem(WORKERS_SHELF_EXPANDED_KEY)).toBe("true");
    }

    // Remounting honors persisted expansion state.
    await using remounted = await render(tree());
    await expect
      .element(remounted.getByTestId("sidebar-workers-shelf-toggle"))
      .toHaveAttribute("aria-expanded", "true");
    await expect.element(remounted.getByText("Classic worker", { exact: true })).toBeVisible();

    await userEvent.click(remounted.getByTestId("sidebar-workers-shelf-toggle"));
    await expect
      .element(remounted.getByTestId("sidebar-workers-shelf-toggle"))
      .toHaveAttribute("aria-expanded", "false");
    expect(window.localStorage.getItem(WORKERS_SHELF_EXPANDED_KEY)).toBe("false");
  });

  it("hides worker-only project folders in Boring mode while keeping Chat folders visible", async () => {
    using stack = new DisposableStack();
    const chatProject = makeProject("chat-proj", "Chat Project");
    const workerOnlyProject = makeProject("worker-proj", "Worker Only Project");
    const chatThread = makeSidebarThread({
      id: "chat-in-folder",
      projectId: chatProject.id,
      title: "Team chat",
      tags: [CHAT_THREAD_TAG],
    });
    const workerThread = makeSidebarThread({
      id: "worker-in-other-proj",
      projectId: workerOnlyProject.id,
      title: "Background job",
      tags: [],
    });
    setupSidebarEnvironment(stack, {
      projects: [chatProject, workerOnlyProject],
      threads: [chatThread, workerThread],
      boringSidebarEnabled: true,
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} workersShelfEnabled />
      </SidebarProvider>,
    );

    await expect.element(screen.getByText("Chat Project", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Team chat", { exact: true })).toBeVisible();
    expect(screen.container.textContent).not.toContain("Worker Only Project");
    const toggle = screen.getByTestId("sidebar-workers-shelf-toggle");
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    await expect.element(toggle).toHaveTextContent("Workers1");
    expect(screen.container.textContent).not.toContain("Background job");

    await userEvent.click(toggle);
    await expect.element(screen.getByText("Background job", { exact: true })).toBeVisible();
  });

  it("reveals only the open worker thread while the Workers shelf stays collapsed", async () => {
    using stack = new DisposableStack();
    const project = makeProject("alpha", "Alpha");
    const openWorker = makeSidebarThread({
      id: "worker-open",
      projectId: project.id,
      title: "Open worker",
      tags: [],
    });
    const hiddenWorker = makeSidebarThread({
      id: "worker-hidden",
      projectId: project.id,
      title: "Hidden worker",
      tags: [],
    });
    setupSidebarEnvironment(stack, {
      projects: [project],
      threads: [openWorker, hiddenWorker],
      routeThreadRef: scopeThreadRef(ENV_ID, openWorker.id),
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} workersShelfEnabled />
      </SidebarProvider>,
    );

    await expect
      .element(screen.getByTestId("sidebar-workers-shelf-toggle"))
      .toHaveAttribute("aria-expanded", "false");
    await expect.element(screen.getByText("Open worker", { exact: true })).toBeVisible();
    expect(screen.container.textContent).not.toContain("Hidden worker");
  });

  it("keeps pinned, settled, and snoozed non-Chat threads out of Workers and settles workers out", async () => {
    using stack = new DisposableStack();
    const project = makeProject("alpha", "Alpha");
    const pinnedWorker = makeSidebarThread({
      id: "pinned-worker",
      projectId: project.id,
      title: "Pinned worker",
      pinnedAt: "2026-01-01T00:00:00.000Z",
      tags: [],
    });
    const settledWorker = makeSidebarThread({
      id: "settled-worker",
      projectId: project.id,
      title: "Settled worker",
      settledOverride: "settled",
      settledAt: "2026-01-01T00:00:00.000Z",
      tags: [],
    });
    const snoozedWorker = makeSidebarThread({
      id: "snoozed-worker",
      projectId: project.id,
      title: "Snoozed worker",
      snoozedAt: "2026-01-01T00:00:00.000Z",
      snoozedUntil: "2099-01-01T00:00:00.000Z",
      tags: [],
    });
    const activeWorker = makeSidebarThread({
      id: "active-worker",
      projectId: project.id,
      title: "Active worker",
      tags: [],
    });
    const settle = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
    setupSidebarEnvironment(stack, {
      projects: [project],
      threads: [pinnedWorker, settledWorker, snoozedWorker, activeWorker],
      settleCommand: settle,
    });

    const tree = () => (
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} workersShelfEnabled />
      </SidebarProvider>
    );
    await using screen = await render(tree());

    // Pinned stays visible at top; snoozed and settled go to their own shelves; only activeWorker is in Workers.
    await expect.element(screen.getByText("Pinned worker", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByTestId("sidebar-workers-shelf-toggle"))
      .toHaveTextContent("Workers1");
    await expect
      .element(screen.getByTestId("sidebar-snoozed-shelf-toggle"))
      .toHaveTextContent("Snoozed1");
    await expect
      .element(screen.getByTestId("sidebar-settled-shelf-toggle"))
      .toHaveTextContent("Settled1");

    await userEvent.click(screen.getByTestId("sidebar-workers-shelf-toggle"));
    const workerKey = scopedThreadKey(scopeThreadRef(ENV_ID, activeWorker.id));
    const workerRow = page.elementLocator(
      screen.container.querySelector(`[data-sidebar-row="${workerKey}"]`)!,
    );
    await expect.element(workerRow).toHaveAttribute("data-sidebar-parent", "shelf:workers");

    await userEvent.click(workerRow.getByRole("button", { name: "Settle thread", exact: true }));
    expect(settle).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: { threadId: activeWorker.id },
    });

    // Once server reflects settlement, the worker leaves Workers and moves to Settled.
    vi.mocked(useQuietThreadShells).mockReturnValue([
      pinnedWorker,
      settledWorker,
      snoozedWorker,
      { ...activeWorker, settledOverride: "settled", settledAt: "2026-01-01T01:00:00.000Z" },
    ]);
    await screen.rerender(tree());
    expect(
      screen.container.querySelector('[data-testid="sidebar-workers-shelf-toggle"]'),
    ).toBeNull();
    await expect
      .element(screen.getByTestId("sidebar-settled-shelf-toggle"))
      .toHaveTextContent("Settled2");
  });

  it("supports keyboard tree navigation on shelf:workers and includes collapsed workers in search", async () => {
    using stack = new DisposableStack();
    const project = makeProject("alpha", "Alpha");
    const worker = makeSidebarThread({
      id: "worker-nav",
      projectId: project.id,
      title: "Nightly verifier",
      tags: [],
    });
    setupSidebarEnvironment(stack, {
      projects: [project],
      threads: [worker],
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} workersShelfEnabled />
      </SidebarProvider>,
    );

    // Worker-only list must not render "No threads yet".
    expect(screen.container.textContent).not.toContain("No threads yet");

    const shelfButton = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:workers"]',
    )!;
    expect(shelfButton).not.toBeNull();
    await act(() => shelfButton.focus());
    await userEvent.keyboard("{ArrowRight}");
    await expect.element(page.elementLocator(shelfButton)).toHaveAttribute("aria-expanded", "true");

    await userEvent.keyboard("{ArrowRight}");
    const workerKey = scopedThreadKey(scopeThreadRef(ENV_ID, worker.id));
    const workerRow = screen.container.querySelector<HTMLElement>(
      `[data-sidebar-row="${workerKey}"]`,
    )!;
    await expect.element(page.elementLocator(workerRow)).toHaveFocus();

    await userEvent.keyboard("{ArrowLeft}");
    await expect.element(page.elementLocator(shelfButton)).toHaveFocus();
    await userEvent.keyboard("{ArrowLeft}");
    await expect
      .element(page.elementLocator(shelfButton))
      .toHaveAttribute("aria-expanded", "false");

    // Collapsed workers remain searchable via sidebar search.
    const searchInput = screen.getByRole("combobox", { name: "Search threads" });
    await userEvent.fill(searchInput, "Nightly");
    await expect.element(screen.getByText("Nightly verifier")).toBeVisible();
  });

  it("keeps non-Chat threads in Active when workersShelfEnabled is omitted", async () => {
    using stack = new DisposableStack();
    const project = makeProject("alpha", "Alpha");
    const worker = makeSidebarThread({
      id: "worker-default",
      projectId: project.id,
      title: "Default active classic",
      tags: [],
    });
    setupSidebarEnvironment(stack, {
      projects: [project],
      threads: [worker],
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await expect.element(screen.getByText("Default active classic", { exact: true })).toBeVisible();
    expect(
      screen.container.querySelector('[data-testid="sidebar-workers-shelf-toggle"]'),
    ).toBeNull();
  });
});
