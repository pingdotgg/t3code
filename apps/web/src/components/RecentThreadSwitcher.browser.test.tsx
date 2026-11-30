import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../test/render";
import { RECENT_THREAD_SWITCHER_REVEAL_DELAY_MS } from "./RecentThreadSwitcher.logic";

const ENV_ID = EnvironmentId.make("env-1");
const PROJECT_ID = ProjectId.make("project-1");

function makeProvider(driver: string, instanceId: string, displayName: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    displayName,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  };
}

function makeThreadShell(
  id: string,
  title: string,
  openedAt: number,
  providerInstanceId = "codex",
) {
  const threadId = ThreadId.make(id);
  const instanceId = ProviderInstanceId.make(providerInstanceId);
  return {
    environmentId: ENV_ID,
    id: threadId,
    projectId: PROJECT_ID,
    title,
    modelSelection: {
      instanceId,
      model: "default",
    },
    runtime: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    },
    archivedAt: null,
    deletedAt: null,
    updatedAt: new Date(openedAt).toISOString(),
    lastVisitedAt: null,
    opens: { openedAt, score: 1, picks: [] },
  };
}

const mockState = vi.hoisted(() => ({
  threads: [] as ReturnType<typeof makeThreadShell>[],
  projects: [] as Array<{
    environmentId: EnvironmentId;
    id: ProjectId;
    title: string;
    workspaceRoot: string;
    faviconPath: null;
    projectIcon: null;
  }>,
  providersByEnvironment: new Map<EnvironmentId, ReadonlyArray<ServerProvider>>(),
}));

vi.mock(import("../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig: compile } = await import("@t3tools/shared/keybindings");
  const compiled = compile([
    { key: "ctrl+tab", command: "thread.recentNext", when: "!terminalFocus" },
    { key: "ctrl+shift+tab", command: "thread.recentPrevious", when: "!terminalFocus" },
  ]);
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(compiled) };
});

vi.mock(import("../state/threads"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      visibleThreadShellsAtom: Atom.make(() => mockState.threads) as never,
      delegatedUnderParentAtom: Atom.make(() => new Set<string>()),
    },
  };
});

vi.mock(import("../state/entities"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useProjects: (() => mockState.projects) as never,
  };
});

vi.mock(import("../state/environments"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useEnvironmentProviders: () => mockState.providersByEnvironment,
  };
});

import { RecentThreadSwitcher } from "./RecentThreadSwitcher";

function setupFixtures() {
  mockState.threads = [
    makeThreadShell("thread-a", "Alpha thread", 3_000, "claudeAgent"),
    makeThreadShell("thread-b", "Beta thread", 2_000, "codex"),
    makeThreadShell("thread-c", "Gamma thread", 1_000, "antigravity"),
  ];
  mockState.projects = [
    {
      environmentId: ENV_ID,
      id: PROJECT_ID,
      title: "t3code",
      workspaceRoot: "/workspace/t3code",
      faviconPath: null,
      projectIcon: null,
    },
  ];
  mockState.providersByEnvironment = new Map([
    [
      ENV_ID,
      [
        makeProvider("claudeAgent", "claudeAgent", "Claude"),
        makeProvider("codex", "codex", "Codex"),
        makeProvider("antigravity", "antigravity", "Antigravity"),
      ],
    ],
  ]);
}

function createThreadTestRouter(initialPath: string) {
  const rootRoute = createRootRoute({
    component: () => (
      <>
        <Outlet />
        <RecentThreadSwitcher />
      </>
    ),
  });
  const threadRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/$environmentId/$threadId",
    component: () => null,
  });
  return createRouter({
    routeTree: rootRoute.addChildren([threadRoute]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
    disableGlobalCatchBoundary: true,
  });
}

function dispatchKeyDown(init: KeyboardEventInit) {
  window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
}

function dispatchKeyUp(init: KeyboardEventInit) {
  window.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, cancelable: true, ...init }));
}

describe("RecentThreadSwitcher", () => {
  it("toggles directly between the two most recent threads on quick Ctrl+Tab without showing the HUD", async () => {
    setupFixtures();
    const router = createThreadTestRouter(`/${ENV_ID}/thread-a`);
    await router.load();
    await using screen = await render(<RouterProvider router={router} />, {
      // Mounts its own router with /$environmentId/$threadId params.
      router: false,
    });
    using _timers = fakeTimers();

    await act(() => {
      dispatchKeyDown({ key: "Tab", code: "Tab", ctrlKey: true });
    });
    expect(screen.container.querySelector('[data-testid="recent-thread-switcher"]')).toBeNull();

    await act(() => {
      dispatchKeyUp({ key: "Control", code: "ControlLeft", ctrlKey: false });
    });
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe(`/${ENV_ID}/thread-b`);
    });

    await act(() => {
      dispatchKeyDown({ key: "Tab", code: "Tab", ctrlKey: true });
      dispatchKeyUp({ key: "Control", code: "ControlLeft", ctrlKey: false });
    });
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe(`/${ENV_ID}/thread-a`);
    });
  });

  it("shows thread titles while Ctrl is held, cycles on Tab, and commits on Ctrl release", async () => {
    setupFixtures();
    const router = createThreadTestRouter(`/${ENV_ID}/thread-a`);
    await router.load();
    await using screen = await render(<RouterProvider router={router} />, {
      // Mounts its own router with /$environmentId/$threadId params.
      router: false,
    });
    using _timers = fakeTimers();

    await act(() => {
      dispatchKeyDown({ key: "Tab", code: "Tab", ctrlKey: true });
      vi.advanceTimersByTime(RECENT_THREAD_SWITCHER_REVEAL_DELAY_MS);
    });

    const switcher = screen.getByTestId("recent-thread-switcher");
    await expect.element(switcher).toBeVisible();
    await expect
      .element(screen.getByRole("option", { name: /Beta thread/ }))
      .toHaveAttribute("aria-selected", "true");
    expect(
      screen.container.querySelector('[data-provider-driver="claudeAgent"] svg'),
    ).not.toBeNull();
    expect(screen.container.querySelector('[data-provider-driver="codex"] svg')).not.toBeNull();
    expect(
      screen.container.querySelector('[data-provider-driver="antigravity"] svg'),
    ).not.toBeNull();

    await act(() => {
      dispatchKeyDown({ key: "Tab", code: "Tab", ctrlKey: true });
    });
    await expect
      .element(screen.getByRole("option", { name: /Gamma thread/ }))
      .toHaveAttribute("aria-selected", "true");

    await act(() => {
      dispatchKeyUp({ key: "Control", code: "ControlLeft", ctrlKey: false });
    });
    expect(screen.container.querySelector('[data-testid="recent-thread-switcher"]')).toBeNull();
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe(`/${ENV_ID}/thread-c`);
    });
  });

  it("reveals immediately on a second Tab press and cancels on Escape without navigating", async () => {
    setupFixtures();
    const router = createThreadTestRouter(`/${ENV_ID}/thread-a`);
    await router.load();
    await using screen = await render(<RouterProvider router={router} />, {
      // Mounts its own router with /$environmentId/$threadId params.
      router: false,
    });
    using _timers = fakeTimers();

    await act(() => {
      dispatchKeyDown({ key: "Tab", code: "Tab", ctrlKey: true });
      dispatchKeyDown({ key: "Tab", code: "Tab", ctrlKey: true });
    });
    await expect.element(screen.getByTestId("recent-thread-switcher")).toBeVisible();

    await act(() => {
      dispatchKeyDown({ key: "Escape", code: "Escape", ctrlKey: true });
      dispatchKeyUp({ key: "Control", code: "ControlLeft", ctrlKey: false });
    });
    expect(screen.container.querySelector('[data-testid="recent-thread-switcher"]')).toBeNull();
    expect(router.state.location.pathname).toBe(`/${ENV_ID}/thread-a`);
  });
});
