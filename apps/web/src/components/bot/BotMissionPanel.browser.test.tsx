// oxlint-disable t3code/no-mock-soup-in-tests -- renders the panel against mocked environment queries and commands, matching the existing bot browser tests.
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ProjectId,
  ThreadId,
  WorkItemId,
  type BotRouterInboxItem,
  type BotRouterOverviewSnapshot,
  type BotSupervisionLaneSummary,
  type BotWatchdogSnapshot,
  type WorkItemSummary,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { useRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { BotMemoryInstructionsPanel, type BotMemoryTab } from "./BotMemoryInstructionsPanel";
import { BotMissionFallbackPopover, type BotMissionDetailsView } from "./BotMissionDetailsCard";
import { BotMissionPanel, type BotMissionPanelTab } from "./BotMissionPanel";
import { BotSettingsPanel } from "./BotSettingsPanel";
import { BotRouterHeaderAddon, BotRouterHeaderTrailing } from "./BotRouterHeader";
import { useBotInboxActions } from "./useBotInboxActions";
import "../../index.css";

const ENV = EnvironmentId.make("env:test");
const PROJECT_ID = ProjectId.make("proj:1");
const THREAD_ID = ThreadId.make("thread:work");
const BOT_THREAD_ID = ThreadId.make("thread:bot");
const WORK_ITEM_ID = WorkItemId.make("wi:todo");
const NOW = Date.parse("2026-12-16T12:00:00Z");

const state = vi.hoisted(() => ({
  overview: null as BotRouterOverviewSnapshot | null,
  watchdog: null as BotWatchdogSnapshot | null,
  workItems: [] as ReadonlyArray<WorkItemSummary>,
  shellThreads: [] as ReadonlyArray<EnvironmentThreadShell>,
  lanes: [] as ReadonlyArray<BotSupervisionLaneSummary>,
  projects: [] as unknown[],
  configs: new Map() as ReadonlyMap<string, unknown>,
  settings: null as Record<string, unknown> | null,
  memoryContent: "- Remember the deploy checklist\n",
  laneContract: null as string | null,
  canActOnTriage: true,
  queryKinds: [] as string[],
  commands: {} as Record<string, ReturnType<typeof vi.fn>>,
  toasts: [] as unknown[],
  refreshOverview: vi.fn(),
  refreshWatchdog: vi.fn(),
  refreshWorkItems: vi.fn(),
  queueBotHandoff: vi.fn(),
  updateBotSupervision: vi.fn(async (..._args: unknown[]) => ({ _tag: "Success", value: {} })),
  navigate: vi.fn(),
  onOpenLane: vi.fn(),
  onOpenLedger: vi.fn(),
}));

vi.mock(import("@tanstack/react-router"), async (importOriginal) => ({
  ...(await importOriginal()),
  useNavigate: () => state.navigate,
}));
vi.mock(import("@effect/atom-react"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomValue: ((atom: { readonly kind?: string }) =>
    atom?.kind === "actOnTriage" ? state.canActOnTriage : true) as never,
}));
vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useServerConfigs: (() => state.configs) as never,
  useProjects: (() => state.projects) as never,
  useQuietThreadShells: (() => state.shellThreads) as never,
}));
vi.mock(import("../../state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentQuery: ((atom: { readonly __kind?: string } | null) => {
    if (atom?.__kind !== undefined) state.queryKinds.push(atom.__kind);
    const base = {
      dataUpdatedAt: 1,
      error: null as string | null,
      failure: null,
      isPending: false,
      isSuccess: true,
      refresh: () => {},
    };
    if (atom?.__kind === "watchdog") {
      return { ...base, data: state.watchdog, refresh: state.refreshWatchdog };
    }
    if (atom?.__kind === "workItems") {
      return {
        ...base,
        data: { items: state.workItems },
        refresh: state.refreshWorkItems,
      };
    }
    if (atom?.__kind === "laneRead") {
      return {
        ...base,
        data: state.laneContract === null ? null : { exists: true, content: state.laneContract },
      };
    }
    if (atom?.__kind === "memory") {
      return {
        ...base,
        data: {
          exists: true,
          content: state.memoryContent,
          updatedAt: "2026-01-01T00:00:00Z",
          revision: "rev-1",
        },
      };
    }
    return { ...base, data: null, isPending: false };
  }) as never,
}));
vi.mock(import("../../state/server"), async (importOriginal) => {
  const token = (kind: string) => ({ kind, permissionAtom: () => ({ kind }) });
  const query = (kind: string) => () => ({ __kind: kind });
  return {
    ...(await importOriginal()),
    serverEnvironment: {
      botWatchdogSnapshot: query("watchdog"),
      workItemsLive: query("workItems"),
      botLaneRead: query("laneRead"),
      botMemory: query("memory"),
      botMemoryUpdate: token("memoryUpdate"),
      botWatchdogAction: token("watchdogAction"),
      botRouterDismissInboxItem: token("dismissInboxItem"),
      botRouterDismissInboxItems: token("dismissInboxItems"),
      mutateWorkItem: {
        ...token("mutateWorkItem"),
        permissionAtom: () => ({ kind: "mutateWorkItem" }),
      },
      refreshWorkItemDelivery: token("refreshWorkItemDelivery"),
      createWorkItemMcmPlan: token("createWorkItemMcmPlan"),
      botRouterConfirmIssueCreate: token("confirmIssueCreate"),
      botRouterActOnTriage: token("actOnTriage"),
      updateSettings: token("updateSettings"),
    } as never,
  };
});
vi.mock(import("../../state/threads"), async (importOriginal) => ({
  ...(await importOriginal()),
  threadEnvironment: {
    respondToApproval: { kind: "respondToApproval" },
    respondToUserInput: { kind: "respondToUserInput" },
  } as never,
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (resource: { readonly kind?: string }) =>
    state.commands[resource.kind ?? ""] ?? vi.fn(async () => ({ _tag: "Success" })),
}));
vi.mock(import("../../lib/botHandoff"), async (importOriginal) => ({
  ...(await importOriginal()),
  queueBotHandoff: (...args: unknown[]) => state.queueBotHandoff(...args),
}));
vi.mock("../../lib/botSupervisionUpdates", () => ({
  updateBotSupervision: (...args: unknown[]) => state.updateBotSupervision(...args),
}));
vi.mock("../ui/toast", () => ({
  toastManager: { add: (toast: unknown) => state.toasts.push(toast) },
  stackedThreadToast: (toast: unknown) => toast,
}));

function settings(overrides: Record<string, unknown> = {}) {
  return {
    botEnabled: true,
    botThreadId: null,
    botName: "Bot",
    botIcon: "cat",
    botGlobalSupervision: true,
    botExcludedThreadIds: [],
    botWatchedThreadIds: [],
    botCustomInstructions: "Always keep changes small.",
    ...overrides,
  };
}

function threadShell(overrides: Partial<EnvironmentThreadShell> = {}): EnvironmentThreadShell {
  return {
    environmentId: ENV,
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Running lane work",
    branch: "lg/feat",
    archivedAt: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: THREAD_ID },
    handoff: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    source: { status: "running", pendingBackgroundTasks: [] },
    pullRequests: [],
    updatedAt: new Date(NOW).toISOString(),
    ...overrides,
  } as unknown as EnvironmentThreadShell;
}

function watchdogTarget(overrides: Record<string, unknown> = {}) {
  return {
    threadId: THREAD_ID,
    title: "Running lane work",
    targetKind: "supervised_thread",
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
    ...overrides,
  };
}

function watchdogSnapshot(
  targets: ReadonlyArray<unknown>,
  botTarget: unknown = null,
): BotWatchdogSnapshot {
  return {
    enabled: true,
    tier1IntervalSeconds: 45,
    botTarget,
    targets,
    logs: [],
    updatedAt: new Date(NOW).toISOString(),
    tier2Enabled: false,
  } as unknown as BotWatchdogSnapshot;
}

function overview(items: ReadonlyArray<BotRouterInboxItem>): BotRouterOverviewSnapshot {
  return {
    enabled: true,
    botThreadId: BOT_THREAD_ID,
    routerContextTokens: 100,
    routerContextWindowTokens: 200000,
    totalBypassedEventCount: 0,
    totalEscalatedEventCount: 0,
    inboxItems: items,
    lanes: state.lanes,
    updatedAt: new Date(NOW).toISOString(),
  } as unknown as BotRouterOverviewSnapshot;
}

function approvalItem(): BotRouterInboxItem {
  return {
    id: "approval:1",
    kind: "approval",
    targetThreadId: THREAD_ID,
    targetTitle: "Release candidate",
    laneThreadId: null,
    summary: "Waiting for approval to run the release command.",
    detail: null,
    requestId: "req-1",
    createdAt: new Date(NOW - 5 * 60 * 1000).toISOString(),
    resolvedAt: null,
    requestThreadId: THREAD_ID,
    approval: {
      requestId: "req-1",
      requestKind: "command_execution",
      prompt: "rm -rf /tmp/dist && pnpm build",
      responseCapability: "live",
      options: [
        { decision: "accept", label: "Allow" },
        { decision: "acceptForSession", label: "Allow for session" },
      ],
    },
  } as unknown as BotRouterInboxItem;
}

function questionItem(): BotRouterInboxItem {
  return {
    id: "question:1",
    kind: "user_input",
    targetThreadId: THREAD_ID,
    targetTitle: "Deploy the build",
    laneThreadId: null,
    summary: "Asked a question about the deploy target.",
    detail: null,
    requestId: "req-2",
    createdAt: new Date(NOW - 11 * 60 * 1000).toISOString(),
    resolvedAt: null,
    requestThreadId: THREAD_ID,
    userInput: {
      requestId: "req-2",
      responseCapability: "live",
      questions: [
        {
          id: "q1",
          header: "Environment",
          question: "Which environment should I deploy to?",
          multiSelect: false,
          options: [
            { label: "Staging", description: "Deploy to staging", value: "staging" },
            { label: "Production", description: "Deploy to production", value: "prod" },
          ],
        },
      ],
    },
  } as unknown as BotRouterInboxItem;
}

function todoItem(): WorkItemSummary {
  return {
    id: WORK_ITEM_ID,
    projectId: PROJECT_ID,
    title: "Write release notes",
    description: "",
    specRevision: 1,
    version: 2,
    status: "todo",
    priority: "P2",
    archived: false,
    createdAt: new Date(NOW).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    executionCount: 0,
    activeExecutionCount: 0,
  } as unknown as WorkItemSummary;
}

function reset(overrides: { readonly settings?: Record<string, unknown> } = {}) {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  state.settings = settings(overrides.settings);
  state.overview = overview([]);
  state.watchdog = watchdogSnapshot([]);
  state.workItems = [];
  state.shellThreads = [];
  state.lanes = [];
  state.projects = [
    {
      environmentId: ENV,
      id: PROJECT_ID,
      title: "Project One",
      workspaceRoot: "/repo",
      isScratch: false,
      archivedAt: null,
    },
  ];
  state.configs = new Map([[ENV, { settings: state.settings, workItems: true }]]);
  state.memoryContent = "- Remember the deploy checklist\n";
  state.laneContract = null;
  state.canActOnTriage = true;
  state.queryKinds = [];
  state.commands = {};
  state.toasts = [];
  state.refreshOverview.mockClear();
  state.refreshWatchdog.mockClear();
  state.refreshWorkItems.mockClear();
  state.queueBotHandoff.mockClear();
  state.updateBotSupervision.mockClear();
  state.navigate.mockClear();
  state.onOpenLane.mockClear();
  state.onOpenLedger.mockClear();
}

function Harness() {
  const inbox = useBotInboxActions({
    environmentId: ENV,
    overview: state.overview,
    onRefresh: () => state.refreshOverview(),
  });
  return (
    <BotMissionPanel
      environmentId={ENV}
      botName="Bot"
      botIcon="cat"
      overview={state.overview}
      overviewLoading={false}
      overviewError={null}
      onRetryOverview={() => state.refreshOverview()}
      inbox={inbox}
      lanes={state.lanes}
      onOpenLane={(laneThreadId) => state.onOpenLane(laneThreadId)}
      onOpenLedger={() => state.onOpenLedger()}
    />
  );
}

it("renders a compact queue header and allows or declines an approval inline", async () => {
  reset();
  state.overview = overview([approvalItem()]);
  state.commands.respondToApproval = vi.fn(async () => ({ _tag: "Success", value: {} }));
  await using screen = await render(<Harness />, { router: false });

  const card = screen.container.querySelector<HTMLElement>(
    '[data-bot-inbox-card-id="approval:1"]',
  )!;
  expect(card.textContent).toContain("Approval");
  expect(card.textContent).toContain("Release candidate");
  expect(card.firstElementChild?.children.length).toBe(2);
  expect(card.querySelector(".tabular-nums")?.textContent?.trim().length).toBeGreaterThan(0);
  expect(card.textContent).toContain("rm -rf /tmp/dist && pnpm build");
  expect(card.querySelector('[data-privacy="title"]')?.textContent).toBe("Release candidate");

  await userEvent.click(page.getByRole("button", { name: "Allow" }));
  await vi.waitFor(() =>
    expect(state.commands.respondToApproval).toHaveBeenCalledWith({
      environmentId: ENV,
      input: { threadId: THREAD_ID, requestId: "req-1", decision: "accept" },
    }),
  );
  expect(state.refreshOverview).toHaveBeenCalledTimes(1);

  await userEvent.click(page.getByRole("button", { name: "Decline" }));
  await vi.waitFor(() =>
    expect(state.commands.respondToApproval).toHaveBeenLastCalledWith({
      environmentId: ENV,
      input: { threadId: THREAD_ID, requestId: "req-1", decision: "decline" },
    }),
  );

  await userEvent.click(page.getByRole("button", { name: "More approval actions" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Allow for session" }));
  await vi.waitFor(() =>
    expect(state.commands.respondToApproval).toHaveBeenLastCalledWith({
      environmentId: ENV,
      input: { threadId: THREAD_ID, requestId: "req-1", decision: "acceptForSession" },
    }),
  );
});

it("answers a single-question user input inline", async () => {
  reset();
  state.overview = overview([questionItem()]);
  state.commands.respondToUserInput = vi.fn(async () => ({ _tag: "Success", value: {} }));
  await using screen = await render(<Harness />, { router: false });

  expect(screen.container.textContent).toContain("Which environment should I deploy to?");
  await userEvent.click(page.getByRole("button", { name: "Staging" }));
  await vi.waitFor(() =>
    expect(state.commands.respondToUserInput).toHaveBeenCalledWith({
      environmentId: ENV,
      input: {
        threadId: THREAD_ID,
        requestId: "req-2",
        answers: { q1: "staging" },
      },
    }),
  );
  expect(state.refreshOverview).toHaveBeenCalledTimes(1);
  await expect.element(page.getByRole("button", { name: "Open thread" })).toBeVisible();
});

it("opens lane-originated approvals and user input on the lane thread", async () => {
  reset();
  const laneThreadId = ThreadId.make("bot:lane:thread-1");
  state.overview = overview([
    {
      ...questionItem(),
      id: "question:lane",
      requestThreadId: laneThreadId,
      laneThreadId,
      userInput: {
        requestId: "req-lane",
        responseCapability: "live",
        questions: [
          {
            id: "q1",
            header: "Environment",
            question: "Which environments should I deploy to?",
            multiSelect: true,
            options: [
              { label: "Staging", description: "Deploy to staging", value: "staging" },
              { label: "Production", description: "Deploy to production", value: "prod" },
            ],
          },
        ],
      },
    } as unknown as BotRouterInboxItem,
  ]);
  await using screen = await render(<Harness />, { router: false });

  const card = screen.container.querySelector<HTMLElement>(
    '[data-bot-inbox-card-id="question:lane"]',
  )!;
  const titleButton = card.querySelector<HTMLButtonElement>('button[data-privacy="title"]')!;
  const openThreadButton = Array.from(card.querySelectorAll<HTMLButtonElement>("button")).find(
    (button) => button.textContent?.includes("Open thread"),
  )!;

  await userEvent.click(titleButton);
  expect(state.onOpenLane).toHaveBeenCalledWith(laneThreadId);
  expect(state.navigate).not.toHaveBeenCalled();

  state.onOpenLane.mockClear();
  await userEvent.click(openThreadButton);
  expect(state.onOpenLane).toHaveBeenCalledWith(laneThreadId);
  expect(state.onOpenLane).toHaveBeenCalledTimes(1);
  expect(state.navigate).not.toHaveBeenCalled();
});

it("expands a fleet row for diagnosis and quick-adds a todo", async () => {
  reset();
  state.shellThreads = [threadShell()];
  state.lanes = [
    {
      targetThreadId: THREAD_ID,
      laneThreadId: ThreadId.make(`bot:lane:${THREAD_ID}`),
      targetTitle: "Running lane work",
      laneStatus: "running",
      laneExists: true,
      bypassedEventCount: 0,
      escalatedEventCount: 0,
      lastEventAt: new Date(NOW).toISOString(),
      lastEventSummary: "Patch applied",
      lanePath: null,
      targetStatus: "running",
    } as unknown as BotSupervisionLaneSummary,
  ];
  state.watchdog = watchdogSnapshot(
    [
      watchdogTarget({
        healthStatus: "circuit_open",
        circuitState: "open",
        faultKind: "repeated_failure",
        recoveryCount: 3,
        lastErrorSummary: "Repeated failing command",
      }),
    ],
    {
      ...watchdogTarget({
        threadId: BOT_THREAD_ID,
        title: "Bot",
        targetKind: "bot_router",
        healthStatus: "healthy",
      }),
    },
  );
  state.workItems = [todoItem()];
  state.laneContract =
    "## Goal\n\nKeep the release lane green\n\n## User Constraints\n\n- (none)\n";
  state.commands.watchdogAction = vi.fn(async () => ({ _tag: "Success", value: {} }));
  state.commands.mutateWorkItem = vi.fn(async () => ({ _tag: "Success", value: {} }));
  await using screen = await render(<Harness />, { router: false });

  await userEvent.click(page.getByRole("tab", { name: /Active & deliveries/ }));
  await expect.element(page.getByText("Running lane work")).toBeVisible();
  expect(screen.container.textContent).toContain("Project One");
  expect(screen.container.textContent).toContain("Auto-retry paused");
  expect(screen.container.textContent).toContain("0 running · 0 waiting · 1 paused");

  await userEvent.click(page.getByRole("button", { name: "1 attention" }));
  await expect.element(page.getByText("Bot self-check")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Refresh" }));
  expect(state.refreshWatchdog).toHaveBeenCalledTimes(1);
  await expect.element(page.getByRole("link", { name: "Full diagnostics" })).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: "Diagnosis" }));
  await expect.element(page.getByText("Fault diagnosis")).toBeVisible();
  await expect.element(page.getByText("Repeated failing command")).toBeVisible();
  await expect.element(page.getByText("Supervision goal")).toBeVisible();
  await expect.element(page.getByText("Keep the release lane green")).toBeVisible();
  await expect.element(page.getByText("Latest supervision note")).toBeVisible();
  await expect.element(page.getByText("Patch applied")).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: "Resume & retry" }));
  await vi.waitFor(() =>
    expect(state.commands.watchdogAction).toHaveBeenCalledWith({
      environmentId: ENV,
      input: { threadId: THREAD_ID, action: "reset_circuit" },
    }),
  );
  expect(state.refreshWatchdog).toHaveBeenCalled();
  expect(state.refreshOverview).toHaveBeenCalled();

  const todoInput = page.getByRole("textbox", { name: "New todo" });
  await userEvent.type(todoInput, "Ship the mission panel{Enter}");
  await vi.waitFor(() =>
    expect(state.commands.mutateWorkItem).toHaveBeenCalledWith({
      environmentId: ENV,
      input: expect.objectContaining({
        type: "create",
        projectId: PROJECT_ID,
        title: "Ship the mission panel",
        priority: "P2",
      }),
    }),
  );
  expect(state.refreshWorkItems).toHaveBeenCalledTimes(1);

  await userEvent.click(page.getByRole("button", { name: "Start thread" }));
  expect(state.queueBotHandoff).toHaveBeenCalledWith(
    ENV,
    expect.stringContaining("Write release notes"),
  );
});

it("expands bot config inside the unified details card, jumps to deliveries from watchdog, and switches to memory", async () => {
  reset();
  localStorage.removeItem(`bot-details-config-expanded:${ENV}`);
  state.overview = overview([approvalItem()]);
  state.commands.updateSettings = vi.fn(async () => ({ _tag: "Success", value: {} }));
  await using _screen = await render(<FallbackPopoverHarness />);

  await userEvent.click(page.getByRole("button", { name: /needs your call/i }));
  const dialog = page.getByRole("dialog", { name: "Thread details" });
  await expect.element(dialog).toBeVisible();
  await expect.element(dialog.getByText("Release candidate")).toBeVisible();
  // Config starts collapsed so Mission tabs stay front-and-center.
  expect(dialog.getByRole("switch", { name: "Supervision scope" }).query()).toBeNull();

  await userEvent.click(dialog.getByRole("button", { name: /Bot/ }));
  const supervisionSwitch = dialog.getByRole("switch", { name: "Supervision scope" });
  await expect.element(supervisionSwitch).toBeVisible();
  await userEvent.click(supervisionSwitch);
  await vi.waitFor(() =>
    expect(state.commands.updateSettings).toHaveBeenCalledWith({
      environmentId: ENV,
      input: { patch: { botGlobalSupervision: false } },
    }),
  );

  await userEvent.click(dialog.getByRole("button", { name: /Background watchdog/i }));
  await expect
    .element(dialog.getByRole("tab", { name: /Active & deliveries/i }))
    .toHaveAttribute("aria-selected", "true");

  await userEvent.click(dialog.getByRole("button", { name: "Memory", exact: true }));
  await expect.element(dialog.getByText("Remember the deploy checklist")).toBeVisible();
  await userEvent.click(dialog.getByRole("button", { name: "Back" }));
  await expect.element(dialog.getByRole("tab", { name: /Active & deliveries/i })).toBeVisible();
});

it("does not repeat a watchdog fingerprint as its detail when both match", async () => {
  reset();
  state.overview = overview([
    {
      id: "watchdog:duplicate-fingerprint",
      kind: "watchdog_confirmation",
      targetThreadId: THREAD_ID,
      targetTitle: "Stalled work",
      laneThreadId: null,
      summary: "Automatic resume withheld",
      detail: "  deadbeef  ",
      requestId: null,
      createdAt: new Date(NOW - 60_000).toISOString(),
      resolvedAt: null,
      watchdog: { fingerprint: "deadbeef", tier2Stagnant: false, withheldReason: "Waiting" },
    } as unknown as BotRouterInboxItem,
  ]);
  await using screen = await render(<Harness />, { router: false });

  const card = screen.container.querySelector<HTMLElement>(
    '[data-bot-inbox-card-id="watchdog:duplicate-fingerprint"]',
  )!;
  expect(card.textContent?.match(/deadbeef/g) ?? []).toHaveLength(1);
});

it("localizes the shared scratch project label in Chinese", async () => {
  reset({ settings: { botGlobalSupervision: true } });
  const scratchId = ProjectId.make("proj:scratch");
  state.projects = [
    {
      environmentId: ENV,
      id: scratchId,
      title: "No project",
      workspaceRoot: "/scratch",
      isScratch: true,
      archivedAt: null,
    },
  ];
  state.shellThreads = [threadShell({ projectId: scratchId })];
  await using screen = await render(<Harness />, { router: false, locale: "zh" });

  const fleetTab = screen.container.querySelectorAll<HTMLElement>('[role="tab"]')[1]!;
  await userEvent.click(fleetTab);
  await vi.waitFor(() => {
    expect(screen.container.textContent).toContain("无项目");
    expect(screen.container.textContent).not.toContain("No project");
  });
});

it("renders Memory & instructions as a panel, switches tabs, and returns via Back", async () => {
  reset();
  const onBack = vi.fn();
  await using _screen = await render(
    <BotMemoryInstructionsPanel environmentId={ENV} onBack={onBack} />,
    {
      router: false,
    },
  );

  await expect
    .element(page.getByRole("tab", { name: "Memory" }))
    .toHaveAttribute("aria-selected", "true");
  await expect.element(page.getByText("Remember the deploy checklist")).toBeVisible();

  await userEvent.click(page.getByRole("tab", { name: "Standing instructions" }));
  await expect.element(page.getByText("Always keep changes small.")).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: "Back" }));
  expect(onBack).toHaveBeenCalledTimes(1);
});

it("keeps triage details expandable for read-only viewers and defers fleet queries off the queue tab", async () => {
  reset();
  state.canActOnTriage = false;
  state.overview = overview([
    {
      id: "triage:ro",
      kind: "triage_proposal",
      targetThreadId: null,
      targetTitle: "Check the invoice job",
      laneThreadId: null,
      summary: "New issue needs review.",
      detail: null,
      requestId: null,
      createdAt: new Date(NOW - 60_000).toISOString(),
      resolvedAt: null,
      triage: {
        projectId: PROJECT_ID,
        projectTitle: "Project One",
        tracker: "github",
        host: "github.com",
        scope: "org/repo",
        issueKey: "99",
        displayKey: "#99",
        issueUrl: "https://github.com/org/repo/issues/99",
        title: "Check the invoice job",
        problemSummary: "Invoice sync skipped yesterday.",
        suspectedFiles: ["src/invoice.ts"],
        missingInfo: "Missing tenant id",
        clarificationPrompt: "",
      },
    } as unknown as BotRouterInboxItem,
  ]);
  await using screen = await render(<Harness />, { router: false });

  expect(state.queryKinds).not.toContain("watchdog");
  expect(state.queryKinds).not.toContain("workItems");

  await userEvent.click(page.getByRole("button", { name: "More actions" }));
  await expect.element(page.getByRole("menuitem", { name: "Details" })).toBeVisible();
  expect(screen.container.textContent).not.toContain("Clarify");
  expect(screen.container.textContent).not.toContain("Ignore");
  await userEvent.click(page.getByRole("menuitem", { name: "Details" }));
  await expect.element(page.getByText("src/invoice.ts")).toBeVisible();
});

function deliveryAttentionItem({
  id = "delivery:1",
  ...overrides
}: { readonly id?: string } & Record<string, unknown> = {}): BotRouterInboxItem {
  return {
    id,
    kind: "delivery_attention",
    targetThreadId: null,
    targetTitle: "Ship the delivery",
    laneThreadId: null,
    summary: "Raw server English summary",
    detail: null,
    requestId: null,
    createdAt: new Date(NOW - 3 * 60 * 1000).toISOString(),
    resolvedAt: null,
    delivery: {
      workItemId: WORK_ITEM_ID,
      projectId: PROJECT_ID,
      workItemVersion: 1,
      scopeRevision: 1,
      provider: "meituan",
      issueId: "42",
      issueUrl: "https://ones.example/42",
      repository: "repo",
      reason: "needs_confirmation",
      progress: "needs_confirmation",
      requiredPullRequests: 1,
      mergedPullRequests: 1,
      changedServices: 0,
      releasedServices: 0,
      canConfirmScope: true,
      canRefreshDelivery: true,
      pullRequests: [{ url: "https://github.com/acme/app/pull/118", merged: true }],
      ...overrides,
    },
  } as unknown as BotRouterInboxItem;
}

it("renders delivery metadata chips and localized summary with inline actions", async () => {
  reset();
  state.overview = overview([
    deliveryAttentionItem(),
    deliveryAttentionItem({
      id: "delivery:2",
      reason: "awaiting_plan",
      progress: "awaiting_plan",
      changedServices: 1,
      canConfirmScope: false,
      canCreateMcm: true,
      canSkipRelease: true,
      pullRequests: [{ url: "https://github.com/acme/app/pull/119", merged: false }],
      services: [{ appkey: "app.foo", target: "prod", released: false }],
    }),
  ]);
  await using screen = await render(<Harness />, { router: false });

  const first = screen.container.querySelector<HTMLElement>(
    '[data-bot-inbox-card-id="delivery:1"]',
  )!;
  expect(first.textContent).not.toContain("Raw server English summary");
  expect(first.textContent).toContain(
    "Confirm PR-only delivery for #42 (1/1 PRs merged, no MCM services).",
  );
  expect(first.textContent).toContain("app #118 · Merged");
  expect(first.textContent).toContain("No MCM services (PR-only)");
  expect(first.textContent).toContain("Confirm scope");
  expect(first.textContent).toContain("View requirement");
  expect(first.textContent).not.toContain("Open thread");

  const second = screen.container.querySelector<HTMLElement>(
    '[data-bot-inbox-card-id="delivery:2"]',
  )!;
  expect(second.textContent).toContain("app #119 · Awaiting merge");
  expect(second.textContent).toContain("app.foo");
  expect(second.textContent).toContain("Create MCM");
  expect(second.textContent).toContain("Skip release & finish");
});

it("explains when an approval can no longer be answered inline", async () => {
  reset();
  const approval = approvalItem();
  state.overview = overview([
    {
      ...approval,
      approval: { ...approval.approval!, responseCapability: "not_resumable" },
    } as BotRouterInboxItem,
  ]);
  await using screen = await render(<Harness />, { router: false });

  expect(screen.container.textContent).toContain(
    "This request can no longer be approved here. Open the thread to continue.",
  );
  expect(page.getByRole("button", { name: "Allow" }).query()).toBeNull();
  await expect.element(page.getByRole("button", { name: "Open thread" })).toBeVisible();
});

it("shows a compact issue preview for issue_create_confirm", async () => {
  reset();
  state.overview = overview([
    {
      id: "issue-create:1",
      kind: "issue_create_confirm",
      targetThreadId: THREAD_ID,
      targetTitle: "Fix crash on save",
      laneThreadId: null,
      summary: "",
      detail: null,
      requestId: null,
      createdAt: new Date(NOW - 2 * 60 * 1000).toISOString(),
      resolvedAt: null,
      issueCreate: {
        projectId: PROJECT_ID,
        projectTitle: "Project One",
        tracker: "github",
        scope: "acme/app",
        title: "Fix crash on save",
        body: "Steps to reproduce the crash",
        labels: ["bug", "urgent"],
      },
    } as unknown as BotRouterInboxItem,
  ]);
  await using screen = await render(<Harness />, { router: false });

  const card = screen.container.querySelector<HTMLElement>(
    '[data-bot-inbox-card-id="issue-create:1"]',
  )!;
  expect(card.textContent).toContain(
    "Confirm creating GitHub issue in acme/app: Fix crash on save",
  );
  expect(card.textContent).toContain("Project One · acme/app");
  expect(card.textContent).toContain("Steps to reproduce the crash");
  expect(card.textContent).toContain("bug");
  expect(card.textContent).toContain("urgent");
  await expect.element(page.getByRole("button", { name: "Confirm create" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Dismiss" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Open thread" })).toBeVisible();
});

it("offers Open supervision and Dismiss for a lane_attention item", async () => {
  reset();
  const laneThreadId = ThreadId.make("bot:lane:thread-1");
  state.lanes = [
    {
      targetThreadId: THREAD_ID,
      laneThreadId,
      targetTitle: "Fix lane",
      laneStatus: "failed",
      laneExists: true,
      bypassedEventCount: 0,
      escalatedEventCount: 0,
      lastEventAt: null,
      lastEventSummary: null,
      lanePath: null,
      targetStatus: "running",
    } as unknown as BotSupervisionLaneSummary,
  ];
  state.commands.dismissInboxItem = vi.fn(async () => ({ _tag: "Success", value: { ok: true } }));
  state.overview = overview([
    {
      id: "lane:1",
      kind: "lane_attention",
      targetThreadId: null,
      targetTitle: "Fix lane",
      laneThreadId,
      summary: "Supervision error detail",
      detail: null,
      requestId: null,
      createdAt: new Date(NOW - 60_000).toISOString(),
      resolvedAt: null,
    } as unknown as BotRouterInboxItem,
  ]);
  await using screen = await render(<Harness />, { router: false });

  expect(screen.container.textContent).toContain("Supervision error detail");
  await userEvent.click(page.getByRole("button", { name: "Open supervision" }));
  expect(state.onOpenLane).toHaveBeenCalledWith(laneThreadId);
  await userEvent.click(page.getByRole("button", { name: "Dismiss" }));
  await vi.waitFor(() =>
    expect(state.commands.dismissInboxItem).toHaveBeenCalledWith({
      environmentId: ENV,
      input: { itemId: "lane:1" },
    }),
  );
});

it("confirms delivery scope, triggers a delivery refresh, and reports refresh failures", async () => {
  reset();
  state.overview = overview([deliveryAttentionItem()]);
  state.commands.mutateWorkItem = vi.fn(async () => ({ _tag: "Success", value: {} }));
  const refreshDelivery = vi.fn(async () => ({
    _tag: "Failure",
    cause: Cause.fail(new Error("PR provider unavailable")),
  }));
  state.commands.refreshWorkItemDelivery = refreshDelivery;
  await using _screen = await render(<Harness />, { router: false });

  await userEvent.click(page.getByRole("button", { name: "Confirm scope" }));
  await vi.waitFor(() =>
    expect(refreshDelivery).toHaveBeenCalledWith({
      environmentId: ENV,
      input: { id: WORK_ITEM_ID },
    }),
  );
  await vi.waitFor(() => expect(state.refreshOverview).toHaveBeenCalled());
  expect(state.toasts).toEqual([
    expect.objectContaining({
      type: "error",
      title: "Delivery scope confirmed, but refreshing delivery status failed.",
    }),
  ]);
});

it("shows delivery service targets as separate chips and caps overflow with +N badges", async () => {
  reset();
  state.overview = overview([
    deliveryAttentionItem({
      id: "delivery:overflow",
      reason: "awaiting_plan",
      progress: "awaiting_plan",
      requiredPullRequests: 8,
      mergedPullRequests: 0,
      changedServices: 8,
      canConfirmScope: false,
      canCreateMcm: true,
      canSkipRelease: true,
      pullRequests: Array.from({ length: 6 }, (_, index) => ({
        url: `https://github.com/acme/app/pull/${index + 1}`,
        merged: false,
      })),
      services: [
        { appkey: "acme.api", target: "prod", released: false },
        { appkey: "acme.api", target: "staging", released: true },
        ...Array.from({ length: 4 }, (_, index) => ({
          appkey: `acme.app${index}`,
          target: "prod",
          released: false,
        })),
      ],
    }),
  ]);
  await using screen = await render(<Harness />, { router: false });

  const card = screen.container.querySelector<HTMLElement>(
    '[data-bot-inbox-card-id="delivery:overflow"]',
  )!;
  expect(card.textContent).toContain("acme.api · prod");
  expect(card.textContent).toContain("acme.api · staging");
  expect(card.textContent?.match(/acme\.api/g)).toHaveLength(2);
  expect(card.textContent?.match(/\+2/g)).toHaveLength(2);
});

it("shows disabled watchdog as Off instead of Healthy in the settings panel", async () => {
  reset();
  state.watchdog = { ...watchdogSnapshot([]), enabled: false } as BotWatchdogSnapshot;
  await using _screen = await render(
    <BotSettingsPanel
      environmentId={ENV}
      botName="Bot"
      botIcon="cat"
      forceExpanded
      onOpenMemory={() => {}}
      onOpenWatchdog={() => {}}
    />,
  );
  await expect.element(page.getByText("Off")).toBeVisible();
  expect(page.getByText("Healthy").query()).toBeNull();
});

it("shows a collapsed pending badge and toggles the mission panel from the header", async () => {
  reset();
  const onToggleMissionPanel = vi.fn();
  await using _screen = await render(
    <BotRouterHeaderTrailing
      missionPanelOpen={false}
      pendingCount={2}
      hasDanger={false}
      onToggleMissionPanel={onToggleMissionPanel}
    />,
    { router: false },
  );

  const toggle = page.getByRole("button", { name: "Toggle mission panel" });
  await expect.element(toggle).toBeVisible();
  expect(toggle.element().textContent).toContain("2");
  await userEvent.click(toggle);
  expect(onToggleMissionPanel).toHaveBeenCalledTimes(1);
});

it("opens memory and toggles supervision inside the bot settings panel", async () => {
  reset();
  state.commands.updateSettings = vi.fn(async () => ({ _tag: "Success", value: {} }));
  const onOpenMemory = vi.fn();
  const onOpenWatchdog = vi.fn();
  await using _screen = await render(
    <BotSettingsPanel
      environmentId={ENV}
      botName="Bot"
      botIcon="cat"
      forceExpanded
      onOpenMemory={onOpenMemory}
      onOpenWatchdog={onOpenWatchdog}
    />,
  );
  await userEvent.click(page.getByRole("button", { name: "Memory & instructions" }));
  expect(onOpenMemory).toHaveBeenCalledTimes(1);
  await userEvent.click(page.getByRole("button", { name: /Background watchdog/ }));
  expect(onOpenWatchdog).toHaveBeenCalledTimes(1);
  const supervisionSwitch = page.getByRole("switch", { name: "Supervision scope" });
  await expect.element(supervisionSwitch).toBeVisible();
  await userEvent.click(supervisionSwitch);
  await vi.waitFor(() =>
    expect(state.commands.updateSettings).toHaveBeenCalledWith({
      environmentId: ENV,
      input: { patch: { botGlobalSupervision: false } },
    }),
  );
  await expect.element(page.getByRole("link", { name: "Open full settings" })).toBeVisible();
});

function FallbackPopoverHarness() {
  const headerRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<BotMissionDetailsView>("mission");
  const [missionTab, setMissionTab] = useState<BotMissionPanelTab>("queue");
  const [memoryTab, setMemoryTab] = useState<BotMemoryTab>("memory");
  const inbox = useBotInboxActions({
    environmentId: ENV,
    overview: state.overview,
    onRefresh: () => state.refreshOverview(),
  });
  return (
    <div>
      <div ref={headerRef} className="flex items-center justify-between gap-2 p-2">
        <BotRouterHeaderAddon
          pendingCount={inbox.buckets.needsYou.length}
          runningCount={0}
          supervisedCount={0}
          environmentSelector={null}
          onOpenMissionPanel={(tab) => {
            setView("mission");
            setMissionTab(tab);
            setOpen(true);
          }}
        />
        <BotRouterHeaderTrailing
          missionPanelOpen={open}
          pendingCount={inbox.buckets.needsYou.length}
          hasDanger={inbox.badge.danger}
          onToggleMissionPanel={() => {
            setView("mission");
            setOpen((current) => !current);
          }}
        />
      </div>
      <BotMissionFallbackPopover
        environmentId={ENV}
        anchor={headerRef}
        open={open}
        onOpenChange={setOpen}
        details={{
          runtime: {
            botName: "Bot",
            botIcon: "cat",
            overview: state.overview,
            overviewLoading: false,
            overviewError: null,
            onRetryOverview: () => state.refreshOverview(),
            inbox,
            lanes: state.lanes,
            onOpenLane: (laneThreadId) => state.onOpenLane(laneThreadId),
            onOpenLedger: () => state.onOpenLedger(),
          },
          view,
          missionTab,
          memoryTab,
          onViewChange: setView,
          onMissionTabChange: setMissionTab,
          onMemoryTabChange: setMemoryTab,
        }}
      />
    </div>
  );
}

it("switches between Mission and Memory inside the fallback details popover without closing on header triggers", async () => {
  reset();
  state.overview = overview([approvalItem()]);
  await using screen = await render(<FallbackPopoverHarness />);
  const headerToggleTrigger = screen.container.querySelector<HTMLButtonElement>(
    'button[data-bot-details-trigger][aria-label="Toggle mission panel"]',
  )!;

  await userEvent.click(page.getByRole("button", { name: /needs your call/i }));
  await expect.element(page.getByRole("dialog", { name: "Thread details" })).toBeVisible();
  await expect.element(page.getByText("Release candidate")).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: "Memory", exact: true }));
  await expect.element(page.getByText("Remember the deploy checklist")).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: "Back" }));
  await expect.element(page.getByText("Release candidate")).toBeVisible();

  await userEvent.click(headerToggleTrigger);
  await expect
    .element(page.getByRole("dialog", { name: "Thread details" }))
    .not.toBeInTheDocument();
});

it("applies botDetailsItems visibility inside the mission details card", async () => {
  reset();
  state.overview = overview([approvalItem()]);
  state.shellThreads = [threadShell()];
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    uiLanguage: "en",
    botDetailsItems: {
      inbox: false,
      supervisedThreads: true,
      memory: false,
      instructions: true,
    },
  });
  await using _screen = await render(<FallbackPopoverHarness />);

  await userEvent.click(page.getByRole("button", { name: /needs your call/i }));
  const dialog = page.getByRole("dialog", { name: "Thread details" });
  await expect.element(dialog).toBeVisible();
  // With inbox off and supervisedThreads on, Mission skips the tab bar and opens directly to fleet.
  expect(dialog.getByRole("tablist", { name: "Mission tabs" }).query()).toBeNull();
  await expect.element(dialog.getByText("Running lane work")).toBeVisible();

  // With only instructions on, the header button adapts its label and opens directly to Standing instructions without tabs.
  await userEvent.click(dialog.getByRole("button", { name: "Standing instructions", exact: true }));
  expect(dialog.getByRole("tablist", { name: "Memory and instructions" }).query()).toBeNull();
  await expect.element(dialog.getByText("Always keep changes small.")).toBeVisible();
});
