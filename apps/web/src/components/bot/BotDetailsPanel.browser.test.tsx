import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  BotMemoryError,
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as React from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const state = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    configs: null as unknown,
    threads: [] as unknown[],
    projects: [] as unknown[],
    delegated: new Set<string>(),
    settings: null as Record<string, unknown> | null,
    watchdog: null as unknown,
    queryError: null as string | null,
    queryUpdatedAt: 1,
    listeners,
    setWatchdog(value: unknown, options?: { readonly error?: string | null }) {
      this.watchdog = value;
      if (options !== undefined && "error" in options) {
        this.queryError = options.error ?? null;
      }
      this.queryUpdatedAt += 1;
      for (const listener of listeners) listener();
    },
    commandHandler: null as ((call: unknown) => Promise<unknown>) | null,
    refresh: vi.fn(),
    navigate: vi.fn(),
  };
});

vi.mock(import("@tanstack/react-router"), async (importOriginal) => ({
  ...(await importOriginal()),
  useNavigate: () => state.navigate,
}));
// The permission atom resolves through the app registry, which this test does not build.
vi.mock(import("@effect/atom-react"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomValue: (() => true) as never,
}));
vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useServerConfigs: (() => state.configs) as never,
  useQuietThreadShells: (() => state.threads) as never,
  useQuietThreadShell: (() => null) as never,
  useChildThreadInputs: (() => []) as never,
  useProjects: (() => state.projects) as never,
  useDelegatedUnderParent: (() => state.delegated) as never,
}));
vi.mock(import("../../state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  // The panel only needs the query shape; the atom registry is not built in this test.
  useEnvironmentQuery: (() => {
    const version = React.useSyncExternalStore(
      (listener) => {
        state.listeners.add(listener);
        return () => state.listeners.delete(listener);
      },
      () => state.queryUpdatedAt,
    );
    return {
      data: state.watchdog,
      dataUpdatedAt: version,
      isPending: false,
      error: state.queryError,
      refresh: state.refresh,
    };
  }) as never,
}));
vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentProviders: (() => new Map()) as never,
}));
vi.mock(import("../../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  // Applying the patch in place lets a rerender observe the new supervision settings.
  useAtomCommand: (() => (call: { readonly input?: { readonly patch?: object } }) => {
    if (state.commandHandler !== null) {
      return state.commandHandler(call);
    }
    if (state.settings !== null && call.input?.patch !== undefined) {
      Object.assign(state.settings, call.input.patch);
    }
    return Promise.resolve({ _tag: "Success" });
  }) as never,
}));
// The card's popover and its measuring effects are covered elsewhere; rendering its body keeps
// these assertions about which Bot sections exist and what the context menu offers.
vi.mock(import("../chat/ThreadDetailsCard"), () => ({
  ThreadDetailsCard: ({
    children,
    onContextMenu,
  }: {
    children: (density: "full") => React.ReactNode;
    onContextMenu?: React.MouseEventHandler<HTMLDivElement>;
  }) => (
    <div data-thread-details-card onContextMenu={onContextMenu}>
      {children("full")}
    </div>
  ),
}));
// The other cards need projections this test does not build; markers prove the Bot card rendered them.
vi.mock(import("../chat/ThreadRelationshipsControl"), () => ({
  ThreadRelationshipsPanel: () => <div data-testid="bot-lineage">Lineage</div>,
}));
vi.mock(import("../chat/ThreadDetailsMachineLoad"), () => ({
  ThreadDetailsMachineLoad: () => <div data-testid="bot-machine-load">Machine load</div>,
}));

import { act, render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { PopoverCreateHandle } from "../ui/popover";
import { BotDetailsPanel } from "./BotDetailsPanel";
import { BotInstructionsPanel } from "./BotInstructionsPanel";
import { BotMemoryPanel } from "./BotMemoryPanel";
import { BotSupervisedThreadsPanel } from "./BotSupervisedThreadsPanel";
import "../../index.css";

const ENV = EnvironmentId.make("env:local");
const THREAD = ThreadId.make("bot-thread");

function shell(
  id: string,
  overrides: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell {
  return {
    environmentId: ENV,
    id: ThreadId.make(id),
    projectId: ProjectId.make("proj:1"),
    title: id,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    handoff: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    latestRun: null,
    runtime: null,
    pullRequests: [],
    updatedAt: "2026-08-07T10:00:00Z",
    lineage: { parentThreadId: null, relationshipToParent: null, sideChat: false },
    source: { status: "idle" },
    ...overrides,
  } as unknown as EnvironmentThreadShell;
}

function setupState(settings: Record<string, unknown>) {
  // Reset client settings so a case cannot inherit another case's panel preferences.
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  state.settings = settings;
  state.configs = new Map([
    [ENV, { settings, environment: { capabilities: { commandOutputStreaming: false } } }],
  ]);
  state.threads = [shell("alpha", { title: "Alpha" })];
  state.projects = [];
  state.delegated = new Set();
  state.watchdog = null;
  state.queryError = null;
  state.queryUpdatedAt = 1;
  state.commandHandler = null;
  state.refresh.mockClear();
  state.navigate.mockClear();
}

function setClientSettings(overrides: Partial<typeof DEFAULT_CLIENT_SETTINGS>) {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    ...overrides,
    uiLanguage: "en",
  });
}

function renderBotDetailsPanel() {
  return render(
    <BotDetailsPanel
      environmentId={ENV}
      threadId={THREAD}
      taskList={null}
      anchor={{ current: null }}
      handle={PopoverCreateHandle()}
    />,
  );
}

it("renders Bot details items independently of regular thread details items", async () => {
  setupState({
    ...DEFAULT_SERVER_SETTINGS,
    botEnabled: true,
    botThreadId: null,
    botGlobalSupervision: true,
    botExcludedThreadIds: [],
    botWatchedThreadIds: [],
  });
  setClientSettings({
    threadDetailsItems: { lineage: false, tasks: false, machineLoad: false },
    botDetailsItems: { lineage: true, machineLoad: true },
  });

  await using _screen = await renderBotDetailsPanel();

  // The Bot card shows its own sections even though the regular details card hides all three.
  await expect.element(page.getByTestId("bot-lineage")).toBeVisible();
  await expect.element(page.getByTestId("bot-machine-load")).toBeVisible();
  await expect.element(page.getByRole("region", { name: "Supervised threads" })).toBeVisible();
  await expect.element(page.getByRole("region", { name: "Inbox & work items" })).toBeVisible();
  await expect.element(page.getByRole("region", { name: "Memory" })).toBeVisible();
  expect(page.getByRole("region", { name: "Standing instructions" }).query()).toBeNull();
  await expect.element(page.getByRole("button", { name: /Customize/ })).toBeVisible();

  const card = document.querySelector("[data-thread-details-card]");
  await act(async () => {
    card?.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }),
    );
  });

  for (const name of [
    "Standing instructions",
    "Inbox & work items",
    "Supervised threads",
    "Lineage",
    "Memory",
    "Agent tasks",
    "Machine load",
  ]) {
    await expect.element(page.getByRole("menuitemcheckbox", { name })).toBeVisible();
  }
  await expect.element(page.getByRole("menuitem", { name: "Reset to default" })).toBeVisible();
  expect(page.getByRole("menuitemcheckbox", { name: "Automations" }).query()).toBeNull();
});

it("offers Customize when every Bot item is hidden and restores one", async () => {
  setupState({
    ...DEFAULT_SERVER_SETTINGS,
    botEnabled: true,
    botThreadId: null,
  });
  setClientSettings({
    botDetailsItems: {
      instructions: false,
      inbox: false,
      supervisedThreads: false,
      lineage: false,
      memory: false,
      tasks: false,
      machineLoad: false,
    },
  });

  await using _screen = await renderBotDetailsPanel();

  const choose = page.getByRole("button", { name: "Customize" });
  await expect.element(choose).toBeVisible();
  await choose.click();

  const lineage = page.getByRole("menuitemcheckbox", { name: "Lineage" });
  await expect.element(lineage).not.toBeChecked();
  await lineage.click();

  await expect.element(page.getByTestId("bot-lineage")).toBeVisible();
});

it("pauses and resumes supervision from the Bot details card", async () => {
  setupState({
    ...DEFAULT_SERVER_SETTINGS,
    botEnabled: true,
    botThreadId: null,
    botGlobalSupervision: true,
    botExcludedThreadIds: [],
    botWatchedThreadIds: [],
  });

  await using screen = await render(<BotSupervisedThreadsPanel environmentId={ENV} />);

  await expect.element(page.getByText("Alpha", { exact: true })).toBeVisible();
  await page.getByText("Alpha", { exact: true }).hover();

  await page.getByRole("button", { name: "Pause Bot supervision" }).click();
  await screen.rerender(<BotSupervisedThreadsPanel environmentId={ENV} />);

  await expect.element(page.getByText("No active threads to supervise.")).toBeVisible();
  const pausedGroup = page.getByRole("button", { name: /Paused/ });
  await expect.element(pausedGroup).toBeVisible();

  await pausedGroup.click();
  await page.getByText("Alpha", { exact: true }).hover();
  await expect.element(page.getByRole("button", { name: "Resume Bot supervision" })).toBeVisible();

  await page.getByRole("button", { name: "Resume Bot supervision" }).click();
  await screen.rerender(<BotSupervisedThreadsPanel environmentId={ENV} />);

  await expect.element(page.getByText("Alpha", { exact: true })).toBeVisible();
  expect(page.getByRole("button", { name: /Paused/ }).query()).toBeNull();
});

it("pauses and resumes supervision in mention-only mode from the Bot details card", async () => {
  setupState({
    ...DEFAULT_SERVER_SETTINGS,
    botEnabled: true,
    botThreadId: null,
    botGlobalSupervision: false,
    botExcludedThreadIds: [],
    botWatchedThreadIds: [ThreadId.make("alpha")],
  });

  await using screen = await render(<BotSupervisedThreadsPanel environmentId={ENV} />);

  await expect.element(page.getByText("Alpha", { exact: true })).toBeVisible();
  await page.getByText("Alpha", { exact: true }).hover();
  await page.getByRole("button", { name: "Pause Bot supervision" }).click();
  await screen.rerender(<BotSupervisedThreadsPanel environmentId={ENV} />);

  const pausedGroup = page.getByRole("button", { name: /Paused/ });
  await expect.element(pausedGroup).toBeVisible();
  await pausedGroup.click();
  await page.getByText("Alpha", { exact: true }).hover();
  await page.getByRole("button", { name: "Resume Bot supervision" }).click();
  await screen.rerender(<BotSupervisedThreadsPanel environmentId={ENV} />);

  await expect.element(page.getByText("Alpha", { exact: true })).toBeVisible();
  expect(page.getByRole("button", { name: /Paused/ }).query()).toBeNull();
});

it("merges Bot self-check and the Watchdog entry into the supervised threads section", async () => {
  setupState({
    ...DEFAULT_SERVER_SETTINGS,
    botEnabled: true,
    botThreadId: null,
    botName: "Bot",
  });
  state.watchdog = {
    botTarget: {
      threadId: THREAD,
      title: "Bot",
      targetKind: "bot_router",
      healthStatus: "healthy",
      circuitState: "closed",
      faultKind: null,
      recoveryCount: 0,
      maxRecoveryAttempts: 3,
      lastErrorFingerprint: null,
      lastErrorSummary: null,
      nextRetryAt: null,
      mutedUntil: null,
      lastCheckedAt: null,
      lastRecoveredAt: null,
      lanePath: null,
      confirmationReason: null,
    },
    targets: [],
  };

  await using _screen = await renderBotDetailsPanel();

  const section = page.getByRole("region", { name: "Supervised threads" });
  await expect.element(section).toBeVisible();
  // No separate Watchdog section survives the merge.
  expect(page.getByRole("region", { name: "Watchdog" }).query()).toBeNull();
  await expect.element(section.getByText("Bot", { exact: true })).toBeVisible();
  await expect.element(section.getByRole("button", { name: /Bot Healthy/ })).toBeVisible();

  const watchdogButton = section.getByRole("button", { name: "Watchdog" });
  await expect.element(watchdogButton).toBeVisible();
  await watchdogButton.click();
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/bot",
    search: { env: ENV, view: "watchdog" },
  });
});

it("explains how to opt in when no thread is supervised", async () => {
  setupState({
    ...DEFAULT_SERVER_SETTINGS,
    botEnabled: true,
    botThreadId: null,
    botGlobalSupervision: false,
  });

  await using _screen = await render(<BotSupervisedThreadsPanel environmentId={ENV} />);

  await expect.element(page.getByText(/No supervised threads yet/)).toBeVisible();
  await expect.element(page.getByText(/Mention @Bot in a thread/)).toBeVisible();
});

it("pins active background work at the top of Supervised threads with Stop", async () => {
  setupState({
    ...DEFAULT_SERVER_SETTINGS,
    botEnabled: true,
    botThreadId: null,
    botGlobalSupervision: false,
  });
  const onStop = vi.fn(async () => {});

  await using _screen = await render(
    <BotSupervisedThreadsPanel
      environmentId={ENV}
      lanes={[]}
      backgroundWork={{
        threadId: THREAD,
        tasks: [
          {
            taskId: "bg:1",
            kind: "subagent",
            description: "Inspect BotQueueDock count bug",
            status: "running",
          } as never,
        ],
        turnItems: [],
        stopDisabled: false,
        stopping: false,
        onStop,
        onOpenThread: vi.fn(),
      }}
    />,
  );

  await expect.element(page.getByText("Inspect BotQueueDock count bug")).toBeVisible();
  await page.getByRole("button", { name: "Stop" }).click();
  expect(onStop).toHaveBeenCalledTimes(1);
});

it("resets open standing instructions editor when switching environments", async () => {
  const ENV_TWO = EnvironmentId.make("env:remote");
  setupState({
    ...DEFAULT_SERVER_SETTINGS,
    botEnabled: true,
    botCustomInstructions: "Env one rule",
  });
  state.configs = new Map([
    [
      ENV,
      {
        settings: { ...DEFAULT_SERVER_SETTINGS, botCustomInstructions: "Env one rule" },
        environment: { capabilities: { commandOutputStreaming: false } },
      },
    ],
    [
      ENV_TWO,
      {
        settings: { ...DEFAULT_SERVER_SETTINGS, botCustomInstructions: "Env two rule" },
        environment: { capabilities: { commandOutputStreaming: false } },
      },
    ],
  ]);

  await using screen = await render(<BotInstructionsPanel environmentId={ENV} />);
  await page.getByRole("button", { name: "Edit standing instructions" }).click();
  await expect.element(page.getByRole("textbox", { name: "Standing instructions" })).toBeVisible();

  await screen.rerender(<BotInstructionsPanel environmentId={ENV_TWO} />);
  expect(page.getByRole("textbox", { name: "Standing instructions" }).query()).toBeNull();
  await expect.element(page.getByText("Env two rule")).toBeVisible();
});

it("passes expectedRevision when replacing MEMORY.md and surfaces conflict reload", async () => {
  setupState({ ...DEFAULT_SERVER_SETTINGS, botEnabled: true });
  state.watchdog = {
    exists: true,
    content: "- Keep PRs concise\n",
    updatedAt: "2026-08-07T10:00:00Z",
    revision: "rev-1",
  };
  const calls: Array<unknown> = [];
  state.commandHandler = vi.fn(async (call) => {
    calls.push(call);
    return {
      _tag: "Failure",
      cause: Cause.fail(new BotMemoryError({ reason: "conflict" })),
    };
  });

  await using _screen = await render(<BotMemoryPanel environmentId={ENV} />);
  await page.getByRole("button", { name: "Edit MEMORY.md" }).click();
  await expect.element(page.getByRole("textbox", { name: "MEMORY.md contents" })).toBeVisible();
  await page.getByRole("button", { name: "Save" }).click();

  expect(calls[0]).toEqual({
    environmentId: ENV,
    input: {
      mode: "replace",
      content: "- Keep PRs concise\n",
      expectedRevision: "rev-1",
    },
  });
  await expect.element(page.getByRole("alert")).toBeVisible();
  expect(state.refresh).toHaveBeenCalledTimes(1);

  // If the post-conflict refresh fails, Reload latest surfaces the error and retries refresh instead of clearing conflict.
  await act(async () => {
    state.setWatchdog(state.watchdog, { error: "Temporary network error" });
  });
  await expect.element(page.getByText("Temporary network error")).toBeVisible();
  await page.getByRole("button", { name: "Reload latest" }).click();
  expect(state.refresh).toHaveBeenCalledTimes(2);
  await expect.element(page.getByRole("alert")).toBeVisible();

  await act(async () => {
    state.setWatchdog(
      {
        exists: true,
        content: "- Keep PRs concise\n- Agent added line\n",
        updatedAt: "2026-08-07T10:05:00Z",
        revision: "rev-2",
      },
      { error: null },
    );
  });
  await page.getByRole("button", { name: "Reload latest" }).click();
  expect(page.getByRole("alert").query()).toBeNull();
  await expect
    .element(page.getByRole("textbox", { name: "MEMORY.md contents" }))
    .toHaveValue("- Keep PRs concise\n- Agent added line\n");

  // Successful save relies on botMemoryUpdate's onSuccess refresh rather than calling memoryQuery.refresh() again.
  state.commandHandler = vi.fn(async () => ({ _tag: "Success" }));
  await page.getByRole("button", { name: "Save" }).click();
  expect(state.refresh).toHaveBeenCalledTimes(2);
});
