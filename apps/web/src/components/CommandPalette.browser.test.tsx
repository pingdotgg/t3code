import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ThreadRuntimeSummary } from "@t3tools/client-runtime/state/shell";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { toastManager } from "./ui/toast";
import { openCommandPalette } from "../commandPaletteBus";
import { useCommandPaletteStore } from "../commandPaletteStore";
import { LAST_USED_PROJECT_STORAGE_KEY } from "../hooks/useHandleNewThread";
import { removeLocalStorageItem } from "../hooks/useLocalStorage";
import { makeThreadFixture } from "../test-fixtures";
import type { Project, Thread } from "../types";
import { CommandPalette } from "./CommandPaletteHost";
import { filterCommandPaletteGroups } from "./CommandPalette.logic";

const entities = vi.hoisted(() => ({
  projects: [] as ReadonlyArray<Project>,
  threads: [] as ReadonlyArray<Thread>,
  activeThread: undefined as Thread | undefined,
  liveThreadShell: null as Thread | null,
  readThreadShell: vi.fn(),
  handleNewThread: vi.fn(async () => undefined),
  preloadThreadPullRequestsPanel: vi.fn(),
  confirm: vi.fn(),
  stopSession: vi.fn(async () => ({ _tag: "Success", value: undefined })),
  interruptTurn: vi.fn(async () => ({ _tag: "Success", value: undefined })),
  refreshProviders: vi.fn(async () => ({ _tag: "Success", value: undefined })),
  noopCommand: vi.fn(async () => ({ _tag: "Success", value: undefined })),
}));
vi.mock("./CommandPalette.logic", { spy: true });
vi.mock("../localApi", async (original) => {
  const actual = await original<typeof import("../localApi")>();
  return {
    ...actual,
    readLocalApi: () => {
      const api = actual.readLocalApi();
      if (!api) return undefined;
      return {
        ...api,
        dialogs: {
          ...api.dialogs,
          confirm: entities.confirm,
          pickFolder: async () => null,
        },
      };
    },
  };
});
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: (command: { readonly label: string }) => {
    if (command.label.endsWith(":stop-session")) return entities.stopSession;
    if (command.label.endsWith(":refresh-providers")) return entities.refreshProviders;
    return entities.noopCommand;
  },
}));
vi.mock("../state/use-orchestration-command", async (original) => ({
  ...(await original<typeof import("../state/use-orchestration-command")>()),
  useOrchestrationCommand: (command: { readonly label: string }) => {
    if (command.label.endsWith(":interrupt-turn")) return entities.interruptTurn;
    return entities.noopCommand;
  },
}));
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
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  useProjects: () => entities.projects,
  usePaletteThreadShells: () => entities.threads,
  readVisibleThreadShells: () => entities.threads,
  readThreadShell: entities.readThreadShell,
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
  entities.liveThreadShell = null;
  entities.readThreadShell.mockImplementation(() => entities.liveThreadShell);
  entities.handleNewThread.mockClear();
  entities.preloadThreadPullRequestsPanel.mockClear();
  entities.confirm.mockReset();
  entities.stopSession.mockClear();
  entities.interruptTurn.mockClear();
  entities.refreshProviders.mockClear();
  entities.noopCommand.mockClear();
}

function makeRuntime(status: ThreadRuntimeSummary["status"], activeRunId: RunId | null) {
  return {
    status,
    activeRunId,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: null,
    lastError: null,
    updatedAt: "2026-12-27T00:00:00.000Z",
  } satisfies ThreadRuntimeSummary;
}

function makeLatestRun(runId: RunId, status: "completed" | "waiting") {
  return {
    runId,
    status,
    requestedAt: null,
    startedAt: null,
    completedAt: status === "completed" ? "2026-12-27T00:00:01.000Z" : null,
    assistantMessageId: null,
  } as const;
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

  it("interrupts the confirmed turn before stopping the session", async () => {
    const thread = makeThreadFixture({
      id: ThreadId.make("restart-thread"),
      environmentId: EnvironmentId.make("local"),
    });
    const initialRuntime = makeRuntime("running", RunId.make("initial-run"));
    setup({ threads: [thread], activeThread: { ...thread, runtime: null } });
    entities.liveThreadShell = { ...thread, runtime: initialRuntime };
    let resolveInterrupt!: () => void;
    entities.interruptTurn.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveInterrupt = () => resolve({ _tag: "Success", value: undefined });
        }),
    );

    let confirmRestart!: (confirmed: boolean) => void;
    entities.confirm.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          confirmRestart = resolve;
        }),
    );
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({});
    await page.getByRole("option", { name: "Restart agent session" }).click();
    await vi.waitFor(() => expect(entities.confirm).toHaveBeenCalledOnce());
    expect(entities.interruptTurn).not.toHaveBeenCalled();
    expect(entities.stopSession).not.toHaveBeenCalled();

    confirmRestart(true);

    await vi.waitFor(() => expect(entities.interruptTurn).toHaveBeenCalledOnce());
    expect(entities.stopSession).not.toHaveBeenCalled();
    resolveInterrupt();
    await vi.waitFor(() => expect(entities.stopSession).toHaveBeenCalledOnce());
    expect(entities.interruptTurn).toHaveBeenCalledOnce();
    expect(entities.interruptTurn).toHaveBeenCalledWith({
      environmentId: thread.environmentId,
      input: { threadId: thread.id, runId: initialRuntime.activeRunId },
    });
    expect(entities.stopSession).toHaveBeenCalledWith({
      environmentId: thread.environmentId,
      input: { threadId: thread.id, expectedRunId: initialRuntime.activeRunId },
    });
    expect(entities.interruptTurn.mock.invocationCallOrder[0]!).toBeLessThan(
      entities.stopSession.mock.invocationCallOrder[0]!,
    );
  });

  it("stops a waiting session with its latest run identity", async () => {
    const waitingRunId = RunId.make("waiting-run");
    const thread = makeThreadFixture({
      id: ThreadId.make("restart-thread-waiting"),
      environmentId: EnvironmentId.make("local"),
      latestRun: makeLatestRun(waitingRunId, "waiting"),
      runtime: makeRuntime("waiting", null),
    });
    setup({ threads: [thread], activeThread: { ...thread, runtime: null } });
    entities.liveThreadShell = thread;

    let confirmRestart!: (confirmed: boolean) => void;
    entities.confirm.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          confirmRestart = resolve;
        }),
    );
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({});
    await page.getByRole("option", { name: "Restart agent session" }).click();
    await vi.waitFor(() => expect(entities.confirm).toHaveBeenCalledOnce());

    confirmRestart(true);
    await vi.waitFor(() => expect(entities.stopSession).toHaveBeenCalledOnce());
    expect(entities.interruptTurn).not.toHaveBeenCalled();
    expect(entities.stopSession).toHaveBeenCalledWith({
      environmentId: thread.environmentId,
      input: { threadId: thread.id, expectedRunId: waitingRunId },
    });
  });

  it("continues when the confirmed run settled before interruption reached the server", async () => {
    const runId = RunId.make("settled-run");
    const thread = makeThreadFixture({
      id: ThreadId.make("restart-thread-settled"),
      environmentId: EnvironmentId.make("local"),
      latestRun: makeLatestRun(runId, "completed"),
      runtime: makeRuntime("running", runId),
    });
    setup({ threads: [thread], activeThread: { ...thread, runtime: null } });
    entities.liveThreadShell = thread;
    entities.confirm.mockResolvedValue(true);
    entities.interruptTurn.mockResolvedValue({
      _tag: "Failure",
      cause: new Error("run is not interruptible"),
    } as never);

    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    openCommandPalette({});
    await page.getByRole("option", { name: "Restart agent session" }).click();
    await vi.waitFor(() => expect(entities.stopSession).toHaveBeenCalledOnce());

    expect(entities.stopSession).toHaveBeenCalledWith({
      environmentId: thread.environmentId,
      input: { threadId: thread.id, expectedRunId: runId },
    });
  });

  it("does not stop a new turn that starts while interrupting the confirmed turn", async () => {
    const thread = makeThreadFixture({
      id: ThreadId.make("restart-thread-races"),
      environmentId: EnvironmentId.make("local"),
    });
    setup({ threads: [thread], activeThread: { ...thread, runtime: null } });
    entities.liveThreadShell = {
      ...thread,
      runtime: makeRuntime("running", RunId.make("confirmed-run")),
    };

    let confirmRestart!: (confirmed: boolean) => void;
    let resolveInterrupt!: () => void;
    entities.confirm.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          confirmRestart = resolve;
        }),
    );
    entities.interruptTurn.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveInterrupt = () => resolve({ _tag: "Success", value: undefined });
        }),
    );
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    using toast = vi.spyOn(toastManager, "add");

    openCommandPalette({});
    await page.getByRole("option", { name: "Restart agent session" }).click();
    await vi.waitFor(() => expect(entities.confirm).toHaveBeenCalledOnce());

    confirmRestart(true);
    await vi.waitFor(() => expect(entities.interruptTurn).toHaveBeenCalledOnce());
    expect(entities.stopSession).not.toHaveBeenCalled();

    entities.liveThreadShell = {
      ...thread,
      runtime: makeRuntime("running", RunId.make("new-run")),
    };
    resolveInterrupt();
    await Promise.resolve();
    await Promise.resolve();

    expect(entities.stopSession).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
    expect(entities.refreshProviders).not.toHaveBeenCalled();
  });

  it("does not stop a thread that disappears while restart confirmation is open", async () => {
    const thread = makeThreadFixture({
      id: ThreadId.make("restart-thread-disappears"),
      environmentId: EnvironmentId.make("local"),
    });
    setup({ threads: [thread], activeThread: { ...thread, runtime: null } });
    entities.liveThreadShell = {
      ...thread,
      runtime: makeRuntime("running", RunId.make("initial-run")),
    };

    let confirmRestart!: (confirmed: boolean) => void;
    entities.confirm.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          confirmRestart = resolve;
        }),
    );
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    using toast = vi.spyOn(toastManager, "add");

    openCommandPalette({});
    await page.getByRole("option", { name: "Restart agent session" }).click();
    await vi.waitFor(() => expect(entities.confirm).toHaveBeenCalledOnce());

    entities.liveThreadShell = null;
    confirmRestart(true);
    await Promise.resolve();
    await Promise.resolve();

    expect(entities.stopSession).not.toHaveBeenCalled();
    expect(entities.interruptTurn).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
    expect(entities.refreshProviders).not.toHaveBeenCalled();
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
});
