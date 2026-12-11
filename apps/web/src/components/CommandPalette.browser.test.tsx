<<<<<<< HEAD
import { RegistryContext } from "@effect/atom-react";
import { Atom, AtomRegistry } from "effect/reactivity";
import { threadKey } from "@t3tools/client-runtime/state/entities";
||||||| 163c174803
import { threadKey } from "@t3tools/client-runtime/state/entities";
=======
>>>>>>> 48308f146c
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { useCommandPaletteStore } from "../commandPaletteStore";
import { LAST_USED_PROJECT_STORAGE_KEY } from "../hooks/useHandleNewThread";
import { removeLocalStorageItem } from "../hooks/useLocalStorage";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { slackEnvironment } from "../state/slack";
import { makeThreadFixture } from "../test-fixtures";
import type { Project, Thread } from "../types";
import { CommandPalette } from "./CommandPalette";
import Sidebar from "./Sidebar";
import { SidebarChromeFooter } from "./sidebar/SidebarChrome";
import { isSidebarUtilityPage, startMainAppLocationTracking } from "./sidebar/mainAppLocation";
import { SidebarProvider } from "./ui/sidebar";

const entities = vi.hoisted(() => ({
  slackEnvironmentId: null as EnvironmentId | null,
  projects: [] as ReadonlyArray<Project>,
  threads: [] as ReadonlyArray<Thread>,
<<<<<<< HEAD
  activeThread: null as Thread | null,
  delegatedUnderParent: new Set<string>() as ReadonlySet<string>,
||||||| 163c174803
  activeThread: undefined as Thread | undefined,
  delegatedUnderParent: new Set<string>() as ReadonlySet<string>,
=======
  activeThread: undefined as Thread | undefined,
>>>>>>> 48308f146c
  handleNewThread: vi.fn(async () => undefined),
}));
vi.mock("../state/server", async (original) => {
  const actual = await original<typeof import("../state/server")>();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const { THREAD_JUMP_KEYBINDING_COMMANDS } = await import("@t3tools/contracts");
  // The default jump bindings are desktop-only; these hold in the browser too.
  const jumpBindings = compileResolvedKeybindingsConfig(
    THREAD_JUMP_KEYBINDING_COMMANDS.map((command, index) => ({
      key: `mod+${index + 1}`,
      command,
    })),
  );
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(jumpBindings) };
});
vi.mock("../hooks/useHandleNewThread", async (original) => {
  const actual = await original<typeof import("../hooks/useHandleNewThread")>();
  return {
    ...actual,
    useHandleNewThread: () => ({
      ...actual.useHandleNewThread(),
      activeThread: entities.activeThread,
      handleNewThread: entities.handleNewThread,
    }),
  };
});
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  useProjects: () => entities.projects,
  useQuietThreadShells: () => entities.threads,
  useVisibleThreadShells: () => entities.threads,
}));

vi.mock("./slack/page/useSlackPageEnvironmentId", () => ({
  useSlackPageEnvironmentId: () => entities.slackEnvironmentId,
}));

function setup(state: Partial<typeof entities> = {}) {
  // Earlier browser test files share this origin's localStorage; a remembered project
  // that is not listed here hides the default "New thread in <project>" row.
  removeLocalStorageItem(LAST_USED_PROJECT_STORAGE_KEY);
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
  entities.slackEnvironmentId = state.slackEnvironmentId ?? null;
  entities.projects = state.projects ?? [];
  entities.threads = state.threads ?? [];
<<<<<<< HEAD
  entities.activeThread = state.activeThread ?? null;
  entities.delegatedUnderParent = state.delegatedUnderParent ?? new Set();
||||||| 163c174803
  entities.activeThread = state.activeThread;
  entities.delegatedUnderParent = state.delegatedUnderParent ?? new Set();
=======
  entities.activeThread = state.activeThread;
>>>>>>> 48308f146c
  entities.handleNewThread.mockClear();
}

function makeProject(title: string): Project {
  return {
    id: ProjectId.make(title),
    environmentId: EnvironmentId.make("local"),
    title,
    workspaceRoot: `/work/${title}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
    scripts: [],
  };
}

describe("CommandPalette open intents", () => {
<<<<<<< HEAD
  it("drags a searched thread into the current composer without navigating", async () => {
    const environmentId = EnvironmentId.make("remote");
    const threadId = ThreadId.make("dragged-thread");
    setup({
      threads: [makeThreadFixture({ environmentId, id: threadId, title: "Drag this thread" })],
    });
    const onDrop = vi.fn();
    await using screen = await render(
      <CommandPalette>
        <div
          data-thread-context-drop="true"
          ref={(node) => {
            node?.addEventListener("t3-thread-context-drop", onDrop);
          }}
          style={{ position: "fixed", bottom: 0, width: 300, height: 100 }}
        >
          Composer
        </div>
      </CommandPalette>,
    );
    const pathname = screen.router?.state.location.pathname;
    openCommandPalette({ query: "Drag this thread" });
    const row = page.getByRole("option", { name: /Drag this thread/ });
    await expect.element(row).toBeVisible();
    const bounds = row.element().getBoundingClientRect();
    const pointer = (type: string, x: number, y: number) =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        isPrimary: true,
        button: 0,
        buttons: type === "pointerup" ? 0 : 1,
        clientX: x,
        clientY: y,
      });
    await act(() => {
      row.element().dispatchEvent(pointer("pointerdown", bounds.x + 20, bounds.y + 10));
      document.dispatchEvent(pointer("pointermove", bounds.x + 30, bounds.y + 20));
    });
    expect(useCommandPaletteStore.getState().open).toBe(false);
    await act(() => {
      document.dispatchEvent(pointer("pointermove", 50, window.innerHeight - 30));
      document.dispatchEvent(pointer("pointerup", 50, window.innerHeight - 30));
    });
    expect(onDrop).toHaveBeenCalledOnce();
    expect((onDrop.mock.calls[0]![0] as CustomEvent).detail).toEqual([
      { environmentId, threadId, title: "Drag this thread" },
    ]);
    expect(screen.router?.state.location.pathname).toBe(pathname);
  });

  it("opens New thread in... with focus in the search input, not the Back button", async () => {
    setup();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ open: "new-thread-in" });

    await expect.element(page.getByPlaceholder("Search...")).toHaveFocus();
  });

  it("highlights the first project when New thread in... opens from the root list", async () => {
    const environmentId = EnvironmentId.make("local");
    const project = (id: string, title: string): Project => ({
      id: ProjectId.make(id),
      environmentId,
      title,
      workspaceRoot: `/work/${id}`,
      repositoryIdentity: null,
      defaultModelSelection: null,
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      scripts: [],
    });
    setup({
      projects: [project("acme", "Acme"), project("beta", "Beta"), project("gamma", "Gamma")],
    });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({});
    await expect
      .element(page.getByPlaceholder("Search commands, projects, and threads..."))
      .toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    await expect
      .element(page.getByRole("option", { name: /^New thread in\.\.\./ }))
      .toHaveAttribute("data-highlighted");
    await userEvent.keyboard("{Enter}");

    await expect.element(page.getByPlaceholder("Search...")).toHaveFocus();
    await expect.element(page.getByRole("option").first()).toHaveAttribute("data-highlighted");
    await expect.element(page.getByRole("option").nth(1)).not.toHaveAttribute("data-highlighted");
  });

  it("opens a search intent with its query in the focused input", async () => {
    setup();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "acme" });

    const input = page.getByPlaceholder("Search commands, projects, and threads...");
    await expect.element(input).toHaveFocus();
    await expect.element(input).toHaveValue("acme");
  });

  it.each([
    { label: "Open Slack", query: "slack", pathname: "/slack" },
    { label: "Open board", query: "board", pathname: "/board" },
  ])("navigates to $pathname from the palette", async ({ label, query, pathname }) => {
    setup();
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);
    openCommandPalette({ query });
    await page.getByRole("option", { name: label, exact: true }).click();
    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe(pathname));
  });

||||||| 163c174803
  it("drags a searched thread into the current composer without navigating", async () => {
    const environmentId = EnvironmentId.make("remote");
    const threadId = ThreadId.make("dragged-thread");
    setup({
      threads: [makeThreadFixture({ environmentId, id: threadId, title: "Drag this thread" })],
    });
    const onDrop = vi.fn();
    await using screen = await render(
      <CommandPalette>
        <div
          data-thread-context-drop="true"
          ref={(node) => {
            node?.addEventListener("t3-thread-context-drop", onDrop);
          }}
          style={{ position: "fixed", bottom: 0, width: 300, height: 100 }}
        >
          Composer
        </div>
      </CommandPalette>,
    );
    const pathname = screen.router?.state.location.pathname;
    openCommandPalette({ query: "Drag this thread" });
    const row = page.getByRole("option", { name: /Drag this thread/ });
    await expect.element(row).toBeVisible();
    const bounds = row.element().getBoundingClientRect();
    const pointer = (type: string, x: number, y: number) =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        isPrimary: true,
        button: 0,
        buttons: type === "pointerup" ? 0 : 1,
        clientX: x,
        clientY: y,
      });
    await act(() => {
      row.element().dispatchEvent(pointer("pointerdown", bounds.x + 20, bounds.y + 10));
      document.dispatchEvent(pointer("pointermove", bounds.x + 30, bounds.y + 20));
    });
    expect(useCommandPaletteStore.getState().open).toBe(false);
    await act(() => {
      document.dispatchEvent(pointer("pointermove", 50, window.innerHeight - 30));
      document.dispatchEvent(pointer("pointerup", 50, window.innerHeight - 30));
    });
    expect(onDrop).toHaveBeenCalledOnce();
    expect((onDrop.mock.calls[0]![0] as CustomEvent).detail).toEqual([
      { environmentId, threadId, title: "Drag this thread" },
    ]);
    expect(screen.router?.state.location.pathname).toBe(pathname);
  });

  it("opens New thread in... with focus in the search input, not the Back button", async () => {
    setup();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ open: "new-thread-in" });

    await expect.element(page.getByPlaceholder("Search...")).toHaveFocus();
  });

  it("highlights the first project when New thread in... opens from the root list", async () => {
    const environmentId = EnvironmentId.make("local");
    const project = (id: string, title: string): Project => ({
      id: ProjectId.make(id),
      environmentId,
      title,
      workspaceRoot: `/work/${id}`,
      repositoryIdentity: null,
      defaultModelSelection: null,
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      scripts: [],
    });
    setup({
      projects: [project("acme", "Acme"), project("beta", "Beta"), project("gamma", "Gamma")],
    });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({});
    await expect
      .element(page.getByPlaceholder("Search commands, projects, and threads..."))
      .toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    await expect
      .element(page.getByRole("option", { name: /^New thread in\.\.\./ }))
      .toHaveAttribute("data-highlighted");
    await userEvent.keyboard("{Enter}");

    await expect.element(page.getByPlaceholder("Search...")).toHaveFocus();
    await expect.element(page.getByRole("option").first()).toHaveAttribute("data-highlighted");
    await expect.element(page.getByRole("option").nth(1)).not.toHaveAttribute("data-highlighted");
  });

  it("opens a search intent with its query in the focused input", async () => {
    setup();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "acme" });

    const input = page.getByPlaceholder("Search commands, projects, and threads...");
    await expect.element(input).toHaveFocus();
    await expect.element(input).toHaveValue("acme");
  });

=======
>>>>>>> 48308f146c
  it("opens a searched project's latest listed thread, not a newer subagent, delegated task, or parked thread", async () => {
    const environmentId = EnvironmentId.make("local");
    const projectId = ProjectId.make("acme");
    const parentId = ThreadId.make("parent");
    const delegatedId = ThreadId.make("delegated");
    setup({
      projects: [
        {
          id: projectId,
          environmentId,
          title: "Acme",
          workspaceRoot: "/work/acme",
          repositoryIdentity: null,
          defaultModelSelection: null,
          createdAt: "2026-03-01T00:00:00.000Z",
          updatedAt: "2026-03-01T00:00:00.000Z",
          scripts: [],
        },
      ],
      threads: [
        makeThreadFixture({
          id: parentId,
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-02T00:00:00.000Z",
        }),
        makeThreadFixture({
          id: ThreadId.make("subagent"),
          environmentId,
          projectId,
          updatedAt: "2026-03-03T00:00:00.000Z",
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "subagent",
          },
        }),
        makeThreadFixture({
          id: delegatedId,
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-04T00:00:00.000Z",
          delegatedFrom: {
            environmentId,
            threadId: parentId,
            title: "Parent",
          },
        }),
        makeThreadFixture({
          id: ThreadId.make("settled"),
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-05T00:00:00.000Z",
          settledOverride: "settled",
        }),
        makeThreadFixture({
          id: ThreadId.make("snoozed"),
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-06T00:00:00.000Z",
          snoozedUntil: "2999-01-01T00:00:00.000Z",
        }),
      ],
    });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "Acme" });
    await page.getByRole("option", { name: /Acme/ }).first().click();

    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/local/parent"));
  });

  it("numbers filtered New thread in... rows from 1 and jumps to them", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    setup({ projects: [makeProject("server"), makeProject("lima")] });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ open: "new-thread-in" });
    await userEvent.fill(page.getByPlaceholder("Search..."), "li");
    await expect.element(page.getByRole("option", { name: /server/ })).not.toBeInTheDocument();
    await expect.element(page.getByRole("option", { name: /lima/ })).toMatchTextContent("Ctrl+1");
    await userEvent.keyboard("{Control>}1{/Control}");

    await vi.waitFor(() =>
      expect(entities.handleNewThread).toHaveBeenCalledWith({
        environmentId: EnvironmentId.make("local"),
        projectId: ProjectId.make("lima"),
      }),
    );
  });

  it("shows the environment label on scratch threads without a project", async () => {
    const environmentId = EnvironmentId.make("remote");
    setup({
      projects: [],
      threads: [
        makeThreadFixture({
          id: ThreadId.make("scratch-thread"),
          environmentId,
          projectId: ProjectId.make("missing-scratch-project"),
          title: "Scratchpad investigation",
          branch: null,
        }),
      ],
    });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "Scratchpad" });

    const option = page.getByRole("option", { name: /Scratchpad investigation/ });
    await expect.element(option).toBeVisible();
    await expect.element(option.getByText("Remote")).toBeVisible();
  });
});

describe("sidebar inbox and utility pages", () => {
  it("renders the inbox thread list with Slack and Board in its footer", async () => {
    const project = makeProject("acme-app");
    const thread = makeThreadFixture({
      environmentId: project.environmentId,
      projectId: project.id,
      title: "Checkout retries",
      settledOverride: "active",
    });
    setup({ projects: [project], threads: [thread] });
    const previousSettings = getClientSettings();
    using settings = new DisposableStack();
    settings.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...previousSettings, boringSidebarEnabled: false });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await expect
      .element(screen.getByTestId("sidebar-row-card").filter({ hasText: thread.title }))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Slack", exact: true })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Board", exact: true })).toBeVisible();
  });

  it.each([
    { state: "no environment", environmentId: null, count: 7, label: "Slack", text: "" },
    {
      state: "zero unseen",
      environmentId: EnvironmentId.make("local"),
      count: 0,
      label: "Slack",
      text: "",
    },
    {
      state: "one unseen",
      environmentId: EnvironmentId.make("local"),
      count: 1,
      label: "Slack, 1 new",
      text: "1",
    },
    {
      state: "several unseen",
      environmentId: EnvironmentId.make("local"),
      count: 12,
      label: "Slack, 12 new",
      text: "12",
    },
    {
      state: "the display limit",
      environmentId: EnvironmentId.make("local"),
      count: 99,
      label: "Slack, 99 new",
      text: "99",
    },
    {
      state: "above the display limit",
      environmentId: EnvironmentId.make("local"),
      count: 100,
      label: "Slack, 100 new",
      text: "99+",
    },
  ])("shows the Slack entry with $state", async ({ environmentId, count, label, text }) => {
    setup({ slackEnvironmentId: environmentId });
    const selectedCount = Atom.make(count);
    const otherCount = Atom.make(35);
    using _unseenCount = vi
      .spyOn(slackEnvironment, "unseenCount")
      .mockImplementation((id) => (id === environmentId ? selectedCount : otherCount));

    await using screen = await render(
      <SidebarProvider>
        <SidebarChromeFooter />
      </SidebarProvider>,
    );
    const slack = screen.getByRole("button", { name: label, exact: true });
    await expect.element(slack).toBeVisible();
    expect(slack.element().textContent).toBe(text);
  });

  it("updates the Slack count as unseen messages arrive and are read", async () => {
    setup({ slackEnvironmentId: EnvironmentId.make("local") });
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    const unseenCount = Atom.make(0);
    using _unseenCount = vi.spyOn(slackEnvironment, "unseenCount").mockReturnValue(unseenCount);
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <SidebarProvider>
          <SidebarChromeFooter />
        </SidebarProvider>
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByRole("button", { name: "Slack", exact: true })).toBeVisible();
    await act(() => registry.set(unseenCount, 2));
    const slack = screen.getByRole("button", { name: "Slack, 2 new", exact: true });
    await expect.element(slack).toBeVisible();
    expect(slack.element().textContent).toBe("2");
    await act(() => registry.set(unseenCount, 0));
    const cleared = screen.getByRole("button", { name: "Slack", exact: true });
    await expect.element(cleared).toBeVisible();
    expect(cleared.element().textContent).toBe("");
  });

  it.each([
    { label: "Slack", pathname: "/slack" },
    { label: "Board", pathname: "/board" },
  ])("returns to the inbox from $pathname", async ({ label, pathname }) => {
    setup();
    await using screen = await render(
      <SidebarProvider>
        <SidebarChromeFooter />
      </SidebarProvider>,
    );
    const router = screen.router!;
    using _tracking = { [Symbol.dispose]: startMainAppLocationTracking(router) };

    await screen.getByRole("button", { name: label, exact: true }).click();
    await vi.waitFor(() => expect(router.state.location.pathname).toBe(pathname));
    await screen.getByRole("button", { name: "Back", exact: true }).click();
    await vi.waitFor(() => expect(router.state.location.pathname).toBe("/"));
  });

  it.each([
    ["/workflows", true],
    ["/issues", true],
    ["/pull-requests", true],
    ["/projects/local/project", true],
    ["/slack/settings", false],
    ["/boardwalk", false],
    ["/", false],
    ["", false],
  ])("classifies the utility route %j as %s", (pathname, expected) => {
    expect(isSidebarUtilityPage(pathname)).toBe(expected);
  });
});
