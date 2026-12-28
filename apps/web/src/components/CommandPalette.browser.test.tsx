import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { FilesystemBrowseResult } from "@t3tools/contracts/filesystem";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { useCommandPaletteStore } from "../commandPaletteStore";
import { LAST_USED_PROJECT_STORAGE_KEY } from "../hooks/useHandleNewThread";
import { removeLocalStorageItem } from "../hooks/useLocalStorage";
import { filesystemEnvironment } from "../state/filesystem";
import { projectEnvironment } from "../state/projects";
import { makeThreadFixture } from "../test-fixtures";
import type { Project, Thread } from "../types";
import { CommandPalette } from "./CommandPaletteHost";
import { filterCommandPaletteGroups } from "./CommandPalette.logic";

interface MockBrowseEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isPrimary: boolean;
  readonly os: "linux" | "darwin" | "windows";
  readonly addProjectBaseDirectory?: string;
}

const entities = vi.hoisted(() => ({
  projects: [] as ReadonlyArray<Project>,
  threads: [] as ReadonlyArray<Thread>,
  activeThread: undefined as Thread | undefined,
  environments: [] as ReadonlyArray<MockBrowseEnvironment>,
  browseResults: new Map<string, FilesystemBrowseResult>(),
  handleNewThread: vi.fn(async () => undefined),
  preloadThreadPullRequestsPanel: vi.fn(),
  createProject: vi.fn(
    async (command?: {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly projectId: ProjectId; readonly workspaceRoot: string };
    }) => ({
      _tag: "Success" as const,
      value: {
        id: command?.input.projectId ?? ProjectId.make("created"),
        title: "created",
        workspaceRoot: command?.input.workspaceRoot ?? "/",
      },
    }),
  ),
}));
vi.mock("./CommandPalette.logic", { spy: true });
vi.mock("./chat/rightPanelSurfacePreload", async (original) => ({
  ...(await original<typeof import("./chat/rightPanelSurfacePreload")>()),
  preloadThreadPullRequestsPanel: entities.preloadThreadPullRequestsPanel,
}));
vi.mock("../state/server", async (original) => {
  const actual = await original<typeof import("../state/server")>();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const { THREAD_JUMP_KEYBINDING_COMMANDS } = await import("@t3tools/contracts/keybindings");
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
vi.mock("../state/environments", async (original) => {
  const actual = await original<typeof import("../state/environments")>();
  return {
    ...actual,
    useEnvironments: () => {
      const real = actual.useEnvironments();
      if (entities.environments.length === 0) return real;
      const environments = entities.environments.map((environment) => ({
        environmentId: environment.environmentId,
        label: environment.label,
        displayUrl: null,
        relayManaged: false,
        pinned: false,
        connection: { phase: "connected" as const, error: null, i18nError: null },
        entry: {
          target: environment.isPrimary
            ? { _tag: "PrimaryConnectionTarget" as const, label: environment.label }
            : {
                _tag: "BearerConnectionTarget" as const,
                connectionId: `saved:${environment.environmentId}`,
                label: environment.label,
              },
        },
        serverConfig: {
          environment: { platform: { os: environment.os }, capabilities: {} },
          settings: environment.addProjectBaseDirectory
            ? { addProjectBaseDirectory: environment.addProjectBaseDirectory }
            : {},
          providers: [],
        },
      }));
      return { ...real, isReady: true, environments } as unknown as ReturnType<
        typeof actual.useEnvironments
      >;
    },
  };
});
vi.mock("../state/session", async (original) => {
  const actual = await original<typeof import("../state/session")>();
  return {
    ...actual,
    useEnvironmentScope: (
      environmentId: EnvironmentId | null,
      scope: Parameters<typeof actual.useEnvironmentScope>[1],
    ) =>
      entities.environments.length > 0
        ? environmentId !== null
        : actual.useEnvironmentScope(environmentId, scope),
    readEnvironmentScope: (
      environmentId: EnvironmentId,
      scope: Parameters<typeof actual.readEnvironmentScope>[1],
    ) =>
      entities.environments.length > 0 ? true : actual.readEnvironmentScope(environmentId, scope),
  };
});
vi.mock("../state/filesystem", async (original) => {
  const actual = await original<typeof import("../state/filesystem")>();
  return {
    ...actual,
    useFilesystemReadAccess: (
      environmentId: EnvironmentId | null,
      resolve?: Parameters<typeof actual.useFilesystemReadAccess>[1],
    ) =>
      entities.environments.length > 0
        ? { canReadFiles: environmentId !== null, isPending: false, error: null }
        : actual.useFilesystemReadAccess(environmentId, resolve),
  };
});
vi.mock("../state/query", async (original) => {
  const actual = await original<typeof import("../state/query")>();
  return {
    ...actual,
    useEnvironmentQuery: (
      atom: unknown,
      resolve?: Parameters<typeof actual.useEnvironmentQuery>[1],
    ) => {
      const real = actual.useEnvironmentQuery(
        atom as Parameters<typeof actual.useEnvironmentQuery>[0],
        resolve,
      );
      if (entities.browseResults.size === 0 || atom === null) return real;
      for (const [key, data] of entities.browseResults) {
        const separator = key.indexOf(":");
        const environmentId = EnvironmentId.make(key.slice(0, separator));
        const partialPath = key.slice(separator + 1);
        if (atom === filesystemEnvironment.browse({ environmentId, input: { partialPath } })) {
          return { ...real, data, isLoading: false, isPending: false, error: null };
        }
      }
      return real;
    },
  };
});
vi.mock("../state/use-atom-command", async (original) => {
  const actual = await original<typeof import("../state/use-atom-command")>();
  return {
    ...actual,
    useAtomCommand: (command: unknown, options?: Parameters<typeof actual.useAtomCommand>[1]) => {
      const real = actual.useAtomCommand(
        command as Parameters<typeof actual.useAtomCommand>[0],
        options,
      );
      if (entities.environments.length > 0 && command === projectEnvironment.create) {
        return entities.createProject as unknown as typeof real;
      }
      return real;
    },
  };
});
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  useProjects: () => entities.projects,
  usePaletteThreadShells: () => entities.threads,
  readVisibleThreadShells: () => entities.threads,
  useServerConfigs: () =>
    new Map([[EnvironmentId.make("local"), { environment: { capabilities: {} } }]]),
}));

function setup(state: Partial<typeof entities> = {}) {
  // Earlier browser test files share this origin's localStorage; a remembered project
  // that is not listed here hides the default "New thread in <project>" row.
  removeLocalStorageItem(LAST_USED_PROJECT_STORAGE_KEY);
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
  entities.projects = state.projects ?? [];
  entities.threads = state.threads ?? [];
  entities.activeThread = state.activeThread;
  entities.environments = state.environments ?? [];
  entities.browseResults = state.browseResults ?? new Map();
  entities.handleNewThread.mockClear();
  entities.preloadThreadPullRequestsPanel.mockClear();
  entities.createProject.mockClear();
}

function setupThreadWithLinkedPullRequest() {
  const thread = makeThreadFixture({
    environmentId: EnvironmentId.make("local"),
    pullRequests: [
      {
        host: "github.com",
        repository: "acme/app",
        number: 1,
        url: "https://github.com/acme/app/pull/1",
        source: "manual",
        linkedAt: "2026-03-01T00:00:00.000Z",
        snapshot: null,
        stack: null,
      },
    ],
  });
  setup({ threads: [thread], activeThread: thread });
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

/** Newest first, so `alpha N` is the Nth search result. */
function makeSearchableThreads(count: number) {
  return Array.from({ length: count }, (_, index) =>
    makeThreadFixture({
      id: ThreadId.make(`alpha-${index}`),
      environmentId: EnvironmentId.make("local"),
      title: `alpha ${index}`,
      updatedAt: new Date(Date.UTC(2026, 2, 1, 0, count - index)).toISOString(),
    }),
  );
}

describe("CommandPalette open intents", () => {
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
    await expect.element(page.getByRole("option", { name: /lima/ })).toMatchTextContent("Ctrl1");
    await userEvent.keyboard("{Control>}1{/Control}");

    await vi.waitFor(() =>
      expect(entities.handleNewThread).toHaveBeenCalledWith({
        environmentId: EnvironmentId.make("local"),
        projectId: ProjectId.make("lima"),
      }),
    );
  });

  it("lets Shift+Home and Shift+End select text in the search input", async () => {
    setup({ projects: [makeProject("server"), makeProject("lima")] });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "lima" });
    const input = page.getByRole("combobox");
    await expect.element(input).toHaveValue("lima");
    await expect.element(page.getByRole("option", { name: /lima/ }).first()).toBeVisible();
    const element = input.element() as HTMLInputElement;
    element.setSelectionRange(4, 4);

    await userEvent.keyboard("{Shift>}{Home}{/Shift}");
    expect([element.selectionStart, element.selectionEnd]).toEqual([0, 4]);

    element.setSelectionRange(0, 0);
    await userEvent.keyboard("{Shift>}{End}{/Shift}");
    expect([element.selectionStart, element.selectionEnd]).toEqual([0, 4]);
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

  it("preloads the linked items panel when hover after typing highlights its row", async () => {
    setupThreadWithLinkedPullRequest();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({});
    await userEvent.fill(page.getByRole("combobox"), "linked");
    const option = page.getByRole("option", { name: /Show linked items/ });
    await option.hover();

    await expect.element(option).toHaveAttribute("data-highlighted");
    expect(entities.preloadThreadPullRequestsPanel).toHaveBeenCalled();
  });

  it("highlights the first row after typing, and one ArrowDown reaches and preloads the second", async () => {
    setupThreadWithLinkedPullRequest();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({});
    await userEvent.fill(page.getByRole("combobox"), "stack");
    const rows = page.getByRole("option");
    await expect.element(rows.nth(1)).toMatchTextContent("Show linked items");
    await expect.element(rows.first()).toHaveAttribute("data-active");
    expect(entities.preloadThreadPullRequestsPanel).not.toHaveBeenCalled();
    await userEvent.keyboard("{ArrowDown}");

    await expect.element(rows.nth(1)).toHaveAttribute("data-active");
    await expect.element(rows.first()).not.toHaveAttribute("data-active");
    expect(entities.preloadThreadPullRequestsPanel).toHaveBeenCalled();
  });

  it("moves the highlight without filtering again, and Enter opens the row it reached", async () => {
    setup({ threads: makeSearchableThreads(20) });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);

    // Typing would leave a debounced message search to land among the moves.
    openCommandPalette({ query: "alpha" });
    const rows = page.getByRole("option", { name: /alpha/ });
    // The first move also records that the user reached the results.
    await rows.nth(1).hover();
    await expect.element(rows.nth(1)).toHaveAttribute("data-active");

    const filterPasses = vi.mocked(filterCommandPaletteGroups);
    filterPasses.mockClear();
    await rows.nth(2).hover();
    await expect.element(rows.nth(2)).toHaveAttribute("data-active");
    await userEvent.keyboard("{ArrowDown>15/}");

    const active = page.getByRole("option", { name: /alpha 17/ });
    await expect.element(active).toHaveAttribute("data-active");
    await expect.element(active).toBeInViewport();
    expect(document.querySelectorAll('[role="option"][data-active]')).toHaveLength(1);
    expect(filterPasses.mock.calls.length, "redundant palette filter passes").toBe(0);

    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/local/alpha-17"));
  });

  it.each([
    { name: "opens the typed thread", text: "alpha 7", opens: "/local/alpha-7" },
    {
      name: "keeps a mouse choice that still matches",
      settled: "alpha",
      text: "alpha 1",
      hover: /alpha 12/,
      opens: "/local/alpha-12",
    },
  ])("Enter before the rows follow the text $name", async (row) => {
    const { settled = "", text, hover, opens } = row;
    setup({ projects: [makeProject("server")], threads: makeSearchableThreads(20) });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);
    openCommandPalette({ query: settled });
    const oldRow = page.getByRole("option", { name: hover ?? /New thread in server/ });
    await expect.element(oldRow).toBeVisible();
    const oldRowElement = oldRow.element();

    // One task: the browser gets no chance to render the deferred rows between the events.
    const input = page.getByRole("combobox").element() as HTMLInputElement;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setValue.call(input, text);
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    if (hover) oldRowElement.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );

    await expect.element(oldRow).not.toBeInTheDocument();
    expect(entities.handleNewThread).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe(opens));
  });

  it("switches environments while browsing folders, adapts OS path prefixes, and keeps Enter submitting the typed path", async () => {
    const winId = EnvironmentId.make("win");
    const wslId = EnvironmentId.make("wsl");
    setup({
      environments: [
        {
          environmentId: winId,
          label: "Windows",
          isPrimary: true,
          os: "windows",
          addProjectBaseDirectory: "C:\\work\\",
        },
        {
          environmentId: wslId,
          label: "WSL2",
          isPrimary: false,
          os: "linux",
        },
      ],
      browseResults: new Map([
        [
          "win:C:\\",
          {
            parentPath: "C:\\",
            entries: [{ name: "win-app", fullPath: "C:\\win-app" }],
          },
        ],
        [
          "win:C:\\work\\",
          {
            parentPath: "C:\\work",
            entries: [{ name: "win-repo", fullPath: "C:\\work\\win-repo" }],
          },
        ],
        [
          "wsl:~/",
          {
            parentPath: "/home/dev",
            entries: [{ name: "wsl-app", fullPath: "/home/dev/wsl-app" }],
          },
        ],
        [
          "wsl:/",
          {
            parentPath: "/",
            entries: [{ name: "srv", fullPath: "/srv" }],
          },
        ],
      ]),
    });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ open: "add-project" });
    const input = page.getByRole("combobox");
    await userEvent.fill(input, "C:\\");
    await expect.element(page.getByRole("option", { name: "win-app" })).toBeVisible();
    await expect.element(page.getByRole("option", { name: /WSL2/ })).toBeVisible();

    // Switching from Windows to Linux adapts C:\ -> ~/ and loads WSL2's folders.
    await page.getByRole("option", { name: /WSL2/ }).click();
    await expect.element(input).toHaveValue("~/");
    await expect.element(page.getByRole("option", { name: "wsl-app" })).toBeVisible();
    await expect.element(page.getByRole("option", { name: "win-app" })).not.toBeInTheDocument();

    // Switching from POSIX / back to Windows via keyboard adapts / -> C:\work\ without submitting /.
    await userEvent.fill(input, "/");
    await expect.element(page.getByRole("option", { name: "srv" })).toBeVisible();
    await userEvent.keyboard("{ArrowDown}{Enter}");
    await expect.element(input).toHaveValue("C:\\work\\");
    await expect.element(page.getByRole("option", { name: "win-repo" })).toBeVisible();
    expect(entities.createProject).not.toHaveBeenCalled();

    // Switch back to WSL2, type a path matching the other environment's name, and press Enter.
    await page.getByRole("option", { name: /WSL2/ }).click();
    await expect.element(input).toHaveValue("~/");
    await userEvent.fill(input, "~/Windows");
    await userEvent.keyboard("{Enter}");

    await vi.waitFor(() =>
      expect(entities.createProject).toHaveBeenCalledWith(
        expect.objectContaining({
          environmentId: wslId,
          input: expect.objectContaining({ workspaceRoot: "~/Windows" }),
        }),
      ),
    );
  });
});
