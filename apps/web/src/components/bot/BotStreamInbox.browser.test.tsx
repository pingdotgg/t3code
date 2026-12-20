import { summarizeBotSupervisionLanes } from "@t3tools/client-runtime/bot-inbox";
import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  WorkItemId,
  type BotRouterOverviewSnapshot,
} from "@t3tools/contracts";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { BotInboxPanel } from "./BotInboxPanel";
import { BotEnvironmentSwitcher } from "./BotEnvironmentSwitcher";
import { DraftBotSupervisionToggle } from "./DraftBotSupervisionToggle";
import { BotQueueDock } from "./BotQueueDock";
import { BotRouterHeaderAddon, BotRouterHeaderTrailing } from "./BotRouterHeader";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { useBotInboxActions } from "./useBotInboxActions";
import { BotEmptyWelcome } from "./BotEmptyWelcome";
import "../../index.css";

const ENV = "env:test" as never;

const state = vi.hoisted(() => ({
  overview: null as unknown,
  commands: {} as Record<string, ReturnType<typeof vi.fn>>,
  onOpenLane: vi.fn(),
  onOpenLedger: vi.fn(),
  onOpenPanel: vi.fn(),
  onOpenMissionPanel: vi.fn(),
  onOpenMemory: vi.fn(),
  onFocusItem: vi.fn(),
  navigate: vi.fn(),
  canUpdateBotSettings: true,
  serverConfigs: new Map() as ReadonlyMap<string, { readonly settings: unknown }>,
  toastAdd: vi.fn(),
}));

vi.mock("@effect/atom-react", () => ({ useAtomValue: () => state.canUpdateBotSettings }));
vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useServerConfigs: (() => state.serverConfigs) as never,
}));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal()),
  useNavigate: () => state.navigate,
}));
vi.mock(import("../../state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentQuery: (() => ({
    data: null,
    isPending: false,
    error: null,
    refresh: () => {},
  })) as never,
}));
vi.mock(import("../../state/server"), async (importOriginal) => {
  const serverToken = (kind: string) => ({ kind, permissionAtom: () => ({ kind }) });
  return {
    ...(await importOriginal()),
    serverEnvironment: {
      botWatchdogAction: serverToken("watchdogAction"),
      botRouterDismissInboxItem: serverToken("dismissInboxItem"),
      botRouterDismissInboxItems: serverToken("dismissInboxItems"),
      mutateWorkItem: serverToken("mutateWorkItem"),
      refreshWorkItemDelivery: serverToken("refreshWorkItemDelivery"),
      createWorkItemMcmPlan: serverToken("createWorkItemMcmPlan"),
      botRouterConfirmIssueCreate: serverToken("confirmIssueCreate"),
      botRouterActOnTriage: serverToken("actOnTriage"),
      updateSettings: serverToken("updateSettings"),
      workItemsLive: () => serverToken("workItemsLive"),
    } as never,
  };
});
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (resource: { readonly kind?: string }) =>
    state.commands[resource.kind ?? ""] ?? vi.fn(async () => ({ _tag: "Success" })),
}));
vi.mock("../ui/toast", () => ({
  toastManager: { add: state.toastAdd },
  stackedThreadToast: (input: unknown) => input,
}));
vi.mock(import("../../lib/botHandoff"), async (importOriginal) => ({
  ...(await importOriginal()),
  queueBotHandoff: vi.fn(),
}));

const triageItem = (id: string, title: string) => ({
  id,
  kind: "triage_proposal" as const,
  targetThreadId: null,
  targetTitle: title,
  laneThreadId: null,
  summary: "",
  detail: null,
  requestId: null,
  createdAt: "2026-01-01T00:00:00Z",
  resolvedAt: null,
  triage: {
    projectId: "proj:1",
    projectTitle: "Business",
    tracker: "meituan" as const,
    host: "ones.example",
    scope: "repo",
    issueKey: "2048001",
    displayKey: "#2048001",
    issueUrl: "https://ones.example/2048001",
    title,
    problemSummary: "The card overflows on narrow screens.",
    suspectedFiles: ["BotInboxCard.tsx"],
    missingInfo: "None.",
    clarificationPrompt: "",
  },
});

const matchedTriageItem = (id: string, title: string, threadId: ThreadId) => {
  const base = triageItem(id, title);
  return {
    ...base,
    triage: {
      ...base.triage,
      matchedThread: {
        threadId,
        projectId: ProjectId.make("proj:1"),
        projectTitle: "Business",
        title: "Asset inventory work",
        branch: "lg/asset-inventory-mvp",
        reason: "Touches the same inventory schema.",
      },
    },
  };
};

const multiProjectTriageItem = (id: string, title: string) => {
  const base = triageItem(id, title);
  return {
    ...base,
    triage: {
      ...base.triage,
      candidateProjects: [
        { projectId: ProjectId.make("proj:1"), projectTitle: "Business" },
        { projectId: ProjectId.make("proj:2"), projectTitle: "Platform" },
      ],
    },
  };
};

const matchedMultiProjectTriageItem = (id: string, title: string, threadId: ThreadId) => {
  const base = multiProjectTriageItem(id, title);
  return {
    ...base,
    triage: {
      ...base.triage,
      matchedThread: {
        threadId,
        projectId: ProjectId.make("proj:1"),
        projectTitle: "Business",
        title: "Asset inventory work",
        branch: "lg/asset-inventory-mvp",
        reason: "Touches the same inventory schema.",
      },
    },
  };
};

const watchdogItem = (title: string) => ({
  id: "watchdog:1",
  kind: "watchdog_confirmation" as const,
  targetThreadId: ThreadId.make("thread:1"),
  targetTitle: title,
  laneThreadId: null,
  summary: "",
  detail: null,
  requestId: null,
  createdAt: "2026-01-01T00:00:00Z",
  resolvedAt: null,
});

const approvalItem = {
  id: "approval:1",
  kind: "approval" as const,
  targetThreadId: ThreadId.make("thread:target"),
  targetTitle: "Approve the command",
  laneThreadId: ThreadId.make("bot:lane:thread:target"),
  summary: "",
  detail: null,
  requestId: null,
  createdAt: "2026-01-01T00:00:00Z",
  resolvedAt: null,
};

const lane = {
  targetThreadId: ThreadId.make("thread:target"),
  laneThreadId: ThreadId.make("bot:lane:thread:target"),
  targetTitle: "Lane work",
  laneStatus: null,
  laneExists: true,
  bypassedEventCount: 0,
  escalatedEventCount: 0,
  lastEventAt: null,
  lastEventSummary: null,
  lanePath: null,
};

const laneWith = (input: {
  readonly id: string;
  readonly title: string;
  readonly laneStatus?: string | null;
  readonly targetStatus?: string;
  readonly targetHasPendingApprovals?: boolean;
  readonly targetHasPendingUserInput?: boolean;
}) => ({
  targetThreadId: ThreadId.make(`thread:${input.id}`),
  laneThreadId: ThreadId.make(`bot:lane:thread:${input.id}`),
  targetTitle: input.title,
  laneStatus: input.laneStatus ?? null,
  laneExists: true,
  bypassedEventCount: 0,
  escalatedEventCount: 0,
  lastEventAt: null,
  lastEventSummary: null,
  lanePath: null,
  ...(input.targetStatus === undefined ? {} : { targetStatus: input.targetStatus }),
  ...(input.targetHasPendingApprovals === undefined
    ? {}
    : { targetHasPendingApprovals: input.targetHasPendingApprovals }),
  ...(input.targetHasPendingUserInput === undefined
    ? {}
    : { targetHasPendingUserInput: input.targetHasPendingUserInput }),
});

const laneDot = (container: Element) =>
  container.querySelector<HTMLElement>('span[aria-hidden][class*="rounded-full"]')?.className ?? "";

const dockDotClass = (container: HTMLElement) =>
  container.querySelector<HTMLElement>("[data-bot-queue-dock] [class*='bg-current']")?.className ??
  "";

const WORK_ITEM_ID = WorkItemId.make("wi:1");
const MCM_THREAD = ThreadId.make("thread:mcm");

const deliveryItem = (input?: { readonly activeMcmThreadId?: ThreadId }) => ({
  id: "delivery:1",
  kind: "delivery_attention" as const,
  targetThreadId: null,
  targetTitle: "Ship the delivery card",
  laneThreadId: null,
  summary: "",
  detail: null,
  requestId: null,
  createdAt: "2026-01-01T00:00:00Z",
  resolvedAt: null,
  delivery: {
    workItemId: WORK_ITEM_ID,
    projectId: ProjectId.make("proj:1"),
    workItemVersion: 1,
    scopeRevision: 1,
    provider: "meituan" as const,
    issueId: "42",
    issueUrl: "https://ones.example/42",
    repository: "repo",
    reason: "awaiting_plan" as const,
    progress: "awaiting_plan" as const,
    requiredPullRequests: 1,
    mergedPullRequests: 1,
    changedServices: 1,
    releasedServices: 0,
    canConfirmScope: false,
    canRefreshDelivery: true,
    canCreateMcm: true,
    canSkipRelease: true,
    ...(input?.activeMcmThreadId === undefined
      ? {}
      : { activeMcmThreadId: input.activeMcmThreadId }),
  },
});

const overview = (
  inboxItems: ReadonlyArray<unknown>,
  lanes: ReadonlyArray<unknown> = [],
): BotRouterOverviewSnapshot =>
  ({
    botThreadId: ThreadId.make("thread:bot"),
    inboxItems,
    lanes,
    routerContextTokens: 1200,
    routerContextWindowTokens: 200000,
    totalBypassedEventCount: 7,
  }) as unknown as BotRouterOverviewSnapshot;

function Harness({
  overview,
  directOpenDock = false,
  isLoading = false,
  error = null,
  onRetry,
}: {
  readonly overview: BotRouterOverviewSnapshot | null;
  readonly directOpenDock?: boolean;
  readonly isLoading?: boolean;
  readonly error?: string | null;
  readonly onRetry?: () => void;
}) {
  const inbox = useBotInboxActions({
    environmentId: ENV,
    overview,
    onRefresh: () => {},
  });
  const laneSummary = summarizeBotSupervisionLanes(inbox.lanes);
  const decisionCount = inbox.buckets.needsYou.length;
  const attentionCount = decisionCount + laneSummary.failedCount + laneSummary.attentionCount;
  return (
    <>
      <BotInboxPanel
        environmentId={ENV}
        inbox={inbox}
        isLoading={isLoading}
        error={error}
        onRetry={onRetry}
        highlightedItemId={null}
        onOpenLane={(laneThreadId) => state.onOpenLane(laneThreadId)}
        onOpenLedger={() => state.onOpenLedger()}
      />
      <BotQueueDock
        inbox={inbox}
        {...(directOpenDock ? { onOpenPanel: () => state.onOpenPanel() } : {})}
        onFocusItem={(itemId) => state.onFocusItem(itemId)}
        onOpenLane={(laneThreadId) => state.onOpenLane(laneThreadId)}
      />
      <BotRouterHeaderAddon
        pendingCount={attentionCount}
        runningCount={laneSummary.runningCount}
        supervisedCount={laneSummary.total}
        hasDanger={inbox.badge.danger || laneSummary.failedCount > 0}
        environmentSelector={null}
        onOpenMissionPanel={(tab) =>
          state.onOpenMissionPanel(tab === "queue" && decisionCount === 0 ? "fleet" : tab)
        }
      />
      <BotRouterHeaderTrailing onToggleMissionPanel={() => state.onOpenMemory()} />
    </>
  );
}

const deferred = () => {
  let resolve: (value: unknown) => void = () => {};
  const promise = new Promise<unknown>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
};

const triageSuccess = (action: string) => ({
  _tag: "Success" as const,
  value: {
    ok: true,
    action,
    threadId: null,
    laneThreadId: null,
    workItemId: null,
    clarificationPrompt: null,
    message: null,
  },
});

function reset() {
  state.overview = null;
  state.commands = {};
  state.onOpenLane.mockClear();
  state.onOpenLedger.mockClear();
  state.onOpenPanel.mockClear();
  state.onOpenMissionPanel.mockClear();
  state.onOpenMemory.mockClear();
  state.onFocusItem.mockClear();
  state.navigate.mockClear();
  state.toastAdd.mockClear();
  state.canUpdateBotSettings = true;
  state.serverConfigs = new Map();
}

const cardFor = (container: HTMLElement, itemId: string) =>
  container.querySelector<HTMLElement>(`[data-bot-inbox-card-id="${itemId}"]`)!;

it("shows one primary decision per card and reveals a receipt only after the item leaves", async () => {
  reset();
  state.overview = overview([triageItem("triage:1", "Fix the narrow card")]);
  state.commands.actOnTriage = vi.fn(async () => triageSuccess("add_todo"));
  await using screen = await render(
    <Harness overview={state.overview as BotRouterOverviewSnapshot | null} />,
    {
      router: false,
    },
  );

  const card = cardFor(screen.container, "triage:1");
  expect(
    [...card.querySelectorAll("button")].filter((button) =>
      button.className.includes("bg-primary"),
    ),
  ).toHaveLength(1);

  await userEvent.click(page.getByRole("button", { name: "More actions" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Save to To do" }));

  // The item is still pending, so its receipt stays hidden.
  expect(screen.container.textContent).not.toContain("Saved to To do ·");

  state.overview = overview([]);
  await screen.rerender(<Harness overview={state.overview as BotRouterOverviewSnapshot | null} />);

  await userEvent.click(page.getByRole("button", { name: /Handled/ }));
  expect(screen.container.textContent).toContain(
    "Saved to To do · ONES #2048001 · Fix the narrow card",
  );
});

it("omits the Missing row when a triage has nothing missing", async () => {
  reset();
  const item = triageItem("triage:1", "Fix the narrow card");
  state.overview = overview([{ ...item, triage: { ...item.triage, missingInfo: "  " } }]);
  await using screen = await render(
    <Harness overview={state.overview as BotRouterOverviewSnapshot | null} />,
    { router: false },
  );

  await userEvent.click(page.getByRole("button", { name: "Details" }));
  expect(screen.container.textContent).toContain("Problem");
  expect(screen.container.textContent).not.toContain("Missing");
});

it("protects against same-tick double clicks on one card", async () => {
  reset();
  const pending = deferred();
  state.overview = overview([triageItem("triage:1", "Fix the narrow card")]);
  state.commands.actOnTriage = vi.fn(() => pending.promise);
  await using screen = await render(
    <Harness overview={state.overview as BotRouterOverviewSnapshot | null} />,
    {
      router: false,
    },
  );

  const card = cardFor(screen.container, "triage:1");
  const start = [...card.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "Start thread",
  )!;
  await act(() => {
    start.click();
    start.click();
  });

  expect(state.commands.actOnTriage).toHaveBeenCalledTimes(1);
  await act(async () => pending.resolve(triageSuccess("start_lane")));
});

it("spins only the running card's primary action", async () => {
  reset();
  const pending = deferred();
  state.overview = overview([
    triageItem("triage:1", "Fix the narrow card"),
    triageItem("triage:2", "Fix the second card"),
  ]);
  state.commands.actOnTriage = vi.fn(() => pending.promise);
  await using screen = await render(
    <Harness overview={state.overview as BotRouterOverviewSnapshot | null} />,
    {
      router: false,
    },
  );

  const first = cardFor(screen.container, "triage:1");
  const second = cardFor(screen.container, "triage:2");
  await act(() => {
    [...first.querySelectorAll("button")]
      .find((button) => button.textContent?.trim() === "Start thread")!
      .click();
  });

  expect(first.querySelector('[role="status"]')).not.toBeNull();
  expect(second.querySelector('[role="status"]')).toBeNull();
  const secondPrimary = [...second.querySelectorAll("button")].find((button) =>
    button.className.includes("bg-primary"),
  )!;
  expect(secondPrimary.disabled).toBe(false);
  await act(async () => pending.resolve(triageSuccess("start_lane")));
});

it("expands the queue dock and focuses a pending card", async () => {
  reset();
  state.overview = overview([triageItem("triage:1", "Fix the narrow card")], [lane]);
  await using screen = await render(
    <Harness overview={state.overview as BotRouterOverviewSnapshot | null} />,
    { router: false },
  );

  const trigger = screen.container.querySelector<HTMLButtonElement>(
    "[data-bot-queue-dock] > button",
  )!;
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  await act(() => trigger.click());
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  await userEvent.click(page.getByRole("button", { name: "Fix the narrow card" }));
  expect(state.onFocusItem).toHaveBeenCalledWith("triage:1");
});

it("keeps Open thread on an escalated approval whose lane does not exist", async () => {
  reset();
  state.overview = overview([approvalItem], [{ ...lane, laneExists: false }]);
  await using _screen = await render(
    <Harness overview={state.overview as BotRouterOverviewSnapshot | null} />,
    { router: false },
  );

  await expect.element(page.getByRole("button", { name: "Open thread" })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Open supervision" }))
    .not.toBeInTheDocument();

  await userEvent.click(page.getByRole("button", { name: "Open thread" }));
  expect(state.navigate).toHaveBeenCalledWith(
    expect.objectContaining({
      to: "/$environmentId/$threadId",
      params: { environmentId: "env:test", threadId: "thread:target" },
    }),
  );
});

it("offers the imperative recovery action and settles to the past-tense receipt", async () => {
  reset();
  state.overview = overview([watchdogItem("Attention")]);
  state.commands.watchdogAction = vi.fn(async () => ({ _tag: "Success" }));
  await using screen = await render(
    <Harness overview={state.overview as BotRouterOverviewSnapshot | null} />,
    { router: false },
  );

  await expect.element(page.getByRole("button", { name: "Recover now" })).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Recover now" }));

  state.overview = overview([]);
  await screen.rerender(<Harness overview={state.overview as BotRouterOverviewSnapshot | null} />);
  await userEvent.click(page.getByRole("button", { name: /Handled/ }));
  expect(screen.container.textContent).toContain("Recovery started · Attention");
});

it("groups repeated mentions and milestones for one thread and clears them in one batch", async () => {
  reset();
  const threadId = ThreadId.make("thread:sync");
  state.commands.dismissInboxItems = vi.fn(async () => ({
    _tag: "Success",
    value: { ok: true, dismissedCount: 3, dismissedIds: ["ms:1", "m:2", "m:1"] },
  }));
  state.overview = overview([
    {
      id: "ms:1",
      kind: "milestone_ready",
      targetThreadId: threadId,
      targetTitle: "Sync upstream",
      laneThreadId: null,
      summary: "Run completed",
      detail: null,
      requestId: null,
      createdAt: "2026-01-01T01:00:00Z",
      resolvedAt: null,
    },
    {
      id: "m:1",
      kind: "mention",
      targetThreadId: threadId,
      targetTitle: "Sync upstream",
      laneThreadId: null,
      summary: "Mentioned",
      detail: null,
      requestId: null,
      createdAt: "2026-01-01T02:00:00Z",
      resolvedAt: null,
    },
    {
      id: "m:2",
      kind: "mention",
      targetThreadId: threadId,
      targetTitle: "Sync upstream",
      laneThreadId: null,
      summary: "Mentioned",
      detail: null,
      requestId: null,
      createdAt: "2026-01-01T03:00:00Z",
      resolvedAt: null,
    },
  ]);

  await using screen = await render(
    <Harness overview={state.overview as BotRouterOverviewSnapshot | null} directOpenDock />,
    { router: false },
  );

  expect(screen.container.querySelectorAll("[data-bot-update-group-key]")).toHaveLength(1);
  expect(screen.container.textContent).toContain("×3");
  expect(screen.container.textContent).toContain("Milestone ready · 2 mentions");

  await userEvent.click(page.getByRole("button", { name: /Open panel/ }));
  expect(state.onOpenPanel).toHaveBeenCalledTimes(1);

  await userEvent.click(page.getByRole("button", { name: "Clear all" }));
  expect(state.commands.dismissInboxItems).toHaveBeenCalledWith({
    environmentId: ENV,
    input: { itemIds: ["ms:1", "m:2", "m:1"] },
  });

  state.overview = overview([]);
  await screen.rerender(<Harness overview={state.overview as BotRouterOverviewSnapshot | null} />);
  await userEvent.click(page.getByRole("button", { name: /Handled/ }));
  expect(screen.container.textContent).toContain("Dismissed · Sync upstream");
});

it("does not record handled receipts when batch dismiss confirms zero dismissed items", async () => {
  reset();
  const threadId = ThreadId.make("thread:stale");
  state.commands.dismissInboxItems = vi.fn(async () => ({
    _tag: "Success",
    value: { ok: false, dismissedCount: 0, dismissedIds: [] },
  }));
  state.overview = overview([
    {
      id: "m:stale",
      kind: "mention",
      targetThreadId: threadId,
      targetTitle: "Stale update",
      laneThreadId: null,
      summary: "Mentioned",
      detail: null,
      requestId: null,
      createdAt: "2026-01-01T02:00:00Z",
      resolvedAt: null,
    },
  ]);

  await using screen = await render(
    <Harness overview={state.overview as BotRouterOverviewSnapshot | null} />,
    { router: false },
  );

  await userEvent.click(page.getByRole("button", { name: "Clear all" }));
  state.overview = overview([]);
  await screen.rerender(<Harness overview={state.overview as BotRouterOverviewSnapshot | null} />);
  expect(page.getByRole("button", { name: /Handled/ }).query()).toBeNull();
});

it("shows Create MCM and Skip release for an ONES delivery awaiting a plan", async () => {
  reset();
  state.overview = overview([deliveryItem()]);
  await using _screen = await render(
    <Harness overview={state.overview as BotRouterOverviewSnapshot | null} />,
    { router: false },
  );

  await expect.element(page.getByRole("button", { name: "Create MCM" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Skip release & finish" })).toBeVisible();
  expect(page.getByRole("button", { name: "Open MCM session" }).query()).toBeNull();
});

it("opens the active MCM session from a delivery card", async () => {
  reset();
  state.overview = overview([deliveryItem({ activeMcmThreadId: MCM_THREAD })]);
  await using _screen = await render(
    <Harness overview={state.overview as BotRouterOverviewSnapshot | null} />,
    { router: false },
  );

  await expect.element(page.getByRole("button", { name: "Open MCM session" })).toBeVisible();
  expect(page.getByRole("button", { name: "Create MCM" }).query()).toBeNull();
  await userEvent.click(page.getByRole("button", { name: "Open MCM session" }));
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: ENV, threadId: MCM_THREAD },
  });
});

it("skips release and refreshes the delivery from a delivery card", async () => {
  reset();
  state.overview = overview([deliveryItem()]);
  const mutateWorkItem = vi.fn(async () => ({ _tag: "Success" as const, value: {} }));
  const refreshWorkItemDelivery = vi.fn(async () => ({
    _tag: "Success" as const,
    value: { item: { delivery: { syncError: null } } },
  }));
  state.commands = { mutateWorkItem, refreshWorkItemDelivery };
  await using _screen = await render(
    <Harness overview={state.overview as BotRouterOverviewSnapshot | null} />,
    { router: false },
  );

  await userEvent.click(page.getByRole("button", { name: "Skip release & finish" }));
  await vi.waitFor(() => expect(refreshWorkItemDelivery).toHaveBeenCalledTimes(1));
  expect(mutateWorkItem).toHaveBeenCalledWith({
    environmentId: ENV,
    input: expect.objectContaining({
      type: "skip_release",
      id: WORK_ITEM_ID,
      expectedVersion: 1,
      scopeRevision: 1,
    }),
  });
  expect(refreshWorkItemDelivery).toHaveBeenCalledWith({
    environmentId: ENV,
    input: { id: WORK_ITEM_ID },
  });
});

function setupDraft(botEnabled: boolean, botGlobalSupervision: boolean) {
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  const environmentId = EnvironmentId.make("env:test");
  const draftId = DraftId.make("draft:1");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(environmentId, ProjectId.make("proj:1")), draftId, {
      threadId: ThreadId.make("thread:draft"),
    });
  state.serverConfigs = new Map([
    [
      environmentId,
      {
        settings: {
          botEnabled,
          botName: "Bot",
          botIcon: "cat",
          botGlobalSupervision,
        },
      },
    ],
  ]);
  return { environmentId, draftId };
}

it("defaults the draft supervision switch to the environment and stores an override", async () => {
  reset();
  const { environmentId, draftId } = setupDraft(true, true);
  await using _screen = await render(
    <DraftBotSupervisionToggle draftId={draftId} environmentId={environmentId} />,
    { router: false },
  );

  const toggle = page.getByRole("switch");
  await expect.element(toggle).toHaveAttribute("aria-checked", "true");
  await userEvent.click(toggle);
  expect(useComposerDraftStore.getState().getDraftSession(draftId)?.botSupervision).toBe(false);
  await expect.element(toggle).toHaveAttribute("aria-checked", "false");

  // Clicking back to the environment default clears the override instead of pinning it.
  await userEvent.click(toggle);
  expect(useComposerDraftStore.getState().getDraftSession(draftId)?.botSupervision).toBeUndefined();
  await expect.element(toggle).toHaveAttribute("aria-checked", "true");
});

it("defaults the draft supervision switch off when the environment default is off", async () => {
  reset();
  const { environmentId, draftId } = setupDraft(true, false);
  await using _screen = await render(
    <DraftBotSupervisionToggle draftId={draftId} environmentId={environmentId} />,
    { router: false },
  );
  await expect.element(page.getByRole("switch")).toHaveAttribute("aria-checked", "false");
});

it("hides the draft supervision switch when Bot is disabled", async () => {
  reset();
  const { environmentId, draftId } = setupDraft(false, true);
  await using _screen = await render(
    <DraftBotSupervisionToggle draftId={draftId} environmentId={environmentId} />,
    { router: false },
  );
  expect(page.getByRole("switch").query()).toBeNull();
});

it("disables the draft supervision switch without settings permission", async () => {
  reset();
  state.canUpdateBotSettings = false;
  const { environmentId, draftId } = setupDraft(true, true);
  await using _screen = await render(
    <DraftBotSupervisionToggle draftId={draftId} environmentId={environmentId} />,
    { router: false },
  );
  const toggle = page.getByRole("switch");
  expect(toggle.element().getAttribute("aria-disabled")).toBe("true");
  (toggle.element() as HTMLElement).click();
  expect(useComposerDraftStore.getState().getDraftSession(draftId)?.botSupervision).toBeUndefined();
});

it("shows a calm status pill and mission controls without redundant topbar counters", async () => {
  reset();
  state.overview = overview([approvalItem], [lane]);
  await using screen = await render(
    <Harness overview={state.overview as BotRouterOverviewSnapshot | null} />,
    { router: false },
  );

  expect(screen.container.textContent).not.toContain("Bypassed");
  expect(screen.container.textContent).not.toContain("Needs a person");

  const statusPill = page.getByRole("button", { name: "0 active · 1 needs your call" });
  await expect.element(statusPill).toBeVisible();
  await userEvent.click(statusPill);
  expect(state.onOpenMissionPanel).toHaveBeenCalledWith("queue");

  await expect.element(page.getByRole("button", { name: "Toggle mission panel" })).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Toggle mission panel" }));
  expect(state.onOpenMemory).toHaveBeenCalledTimes(1);

  expect(page.getByRole("button", { name: "Watchdog" }).query()).toBeNull();
  expect(page.getByRole("button", { name: "More Bot actions" }).query()).toBeNull();
  expect(page.getByRole("button", { name: "Bot settings" }).query()).toBeNull();
});

it("shows loading and error states in the inbox instead of a false empty state", async () => {
  reset();
  state.overview = overview([]);
  const onRetry = vi.fn();
  await using screen = await render(
    <Harness
      overview={state.overview as BotRouterOverviewSnapshot | null}
      isLoading
      onRetry={onRetry}
    />,
  );

  expect(screen.container.textContent).toContain("Loading inbox");
  expect(screen.container.textContent).not.toContain("All caught up.");

  await screen.rerender(
    <Harness
      overview={state.overview as BotRouterOverviewSnapshot | null}
      error="Temporary network error"
      onRetry={onRetry}
    />,
  );
  expect(screen.container.textContent).toContain("Temporary network error");
  expect(screen.container.textContent).not.toContain("All caught up.");
  await userEvent.click(page.getByRole("button", { name: "Retry" }));
  expect(onRetry).toHaveBeenCalledTimes(1);
});

it("offers starter prompts and supervision scope in the empty Bot welcome", async () => {
  reset();
  const onSelectPrompt = vi.fn();
  await using _screen = await render(
    <BotEmptyWelcome
      botName="Bot"
      botIcon="paw"
      globalSupervision={false}
      onSelectPrompt={onSelectPrompt}
    />,
  );

  await expect.element(page.getByText("Bot", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Mention supervision")).toBeVisible();
  await expect.element(page.getByRole("link", { name: "Bot settings" })).toBeVisible();

  const prompt = page.getByRole("button", {
    name: "Check open pull requests and failing checks",
  });
  await userEvent.click(prompt);
  expect(onSelectPrompt).toHaveBeenCalledWith("Check open pull requests and failing checks");
});

it("reports completed and idle lanes as supervised tasks rather than running", async () => {
  reset();
  state.overview = overview(
    [],
    [
      lane,
      laneWith({
        id: "completed",
        title: "Completed work",
        laneStatus: "completed",
        targetStatus: "completed",
      }),
    ],
  );
  await using screen = await render(
    <Harness overview={state.overview as BotRouterOverviewSnapshot | null} />,
    { router: false },
  );

  const pill = page.getByRole("button", { name: "2 supervised · All clear" });
  await expect.element(pill).toBeVisible();
  expect(laneDot(pill.element())).toContain("bg-muted-foreground/50");
  expect(screen.container.querySelector("[data-bot-queue-dock]")?.textContent).toContain(
    "2 supervised tasks",
  );
  expect(dockDotClass(screen.container)).toContain("text-muted-foreground");

  // With decisions present the expanded dock names the group Supervised tasks.
  state.overview = overview([approvalItem], [lane]);
  await screen.rerender(<Harness overview={state.overview as BotRouterOverviewSnapshot | null} />);
  const trigger = screen.container.querySelector<HTMLButtonElement>(
    "[data-bot-queue-dock] > button",
  )!;
  await act(() => trigger.click());
  expect(screen.container.textContent).toContain("Supervised tasks");
  expect(screen.container.querySelector('[class*="bg-muted-foreground/50"]')).not.toBeNull();
});

it("shows a failed lane on a completed target as a muted supervision error, not a failed task", async () => {
  reset();
  state.overview = overview(
    [],
    [
      laneWith({
        id: "completed",
        title: "Completed work",
        targetStatus: "completed",
        laneStatus: "failed",
      }),
    ],
  );
  await using screen = await render(
    <Harness overview={state.overview as BotRouterOverviewSnapshot | null} />,
    { router: false },
  );

  const pill = page.getByRole("button", { name: "1 supervised · All clear" });
  await expect.element(pill).toBeVisible();
  expect(page.getByRole("button", { name: "1 task failed" }).query()).toBeNull();
  expect(laneDot(pill.element())).toContain("bg-muted-foreground/50");
  expect(screen.container.querySelector("[data-bot-queue-dock]")?.textContent).toContain(
    "1 supervised task",
  );
  expect(dockDotClass(screen.container)).toContain("text-muted-foreground");

  await userEvent.click(pill);
  expect(state.onOpenMissionPanel).toHaveBeenCalledWith("fleet");

  const trigger = screen.container.querySelector<HTMLButtonElement>(
    "[data-bot-queue-dock] > button",
  )!;
  await act(() => trigger.click());
  expect(screen.container.textContent).toContain("Completed work");
  expect(screen.container.textContent).toContain("Supervision error");
});

it("keeps a failed lane on a completed target out of the failed headline beside a running task", async () => {
  reset();
  state.overview = overview(
    [],
    [
      laneWith({
        id: "completed",
        title: "Completed work",
        targetStatus: "completed",
        laneStatus: "failed",
      }),
      laneWith({ id: "running", title: "Running work", targetStatus: "running" }),
    ],
  );
  await using _screen = await render(
    <Harness overview={state.overview as BotRouterOverviewSnapshot | null} />,
    { router: false },
  );

  const pill = page.getByRole("button", { name: "1 active" });
  await expect.element(pill).toBeVisible();
  expect(page.getByRole("button", { name: "1 task failed" }).query()).toBeNull();
  expect(laneDot(pill.element())).toContain("bg-success");
});

it("maps running, failed, and attention lanes to their own pill and dock states", async () => {
  reset();
  state.overview = overview(
    [],
    [laneWith({ id: "running", title: "Running", targetStatus: "running" })],
  );
  await using screen = await render(
    <Harness overview={state.overview as BotRouterOverviewSnapshot | null} />,
    { router: false },
  );

  const runningPill = page.getByRole("button", { name: "1 active" });
  await expect.element(runningPill).toBeVisible();
  expect(laneDot(runningPill.element())).toContain("bg-success");
  expect(screen.container.querySelector("[data-bot-queue-dock]")?.textContent).toContain(
    "1 task running",
  );
  expect(dockDotClass(screen.container)).toContain("text-success");

  state.overview = overview(
    [],
    [laneWith({ id: "failed", title: "Failed", targetStatus: "failed" })],
  );
  await screen.rerender(<Harness overview={state.overview as BotRouterOverviewSnapshot | null} />);
  const failedPill = page.getByRole("button", { name: "0 active · 1 needs your call" });
  await expect.element(failedPill).toBeVisible();
  expect(laneDot(failedPill.element())).toContain("bg-destructive");
  await userEvent.click(failedPill);
  expect(state.onOpenMissionPanel).toHaveBeenCalledWith("fleet");
  expect(screen.container.querySelector("[data-bot-queue-dock]")?.textContent).toContain(
    "1 task failed",
  );
  expect(dockDotClass(screen.container)).toContain("text-destructive");

  state.overview = overview(
    [],
    [
      laneWith({
        id: "approval",
        title: "Needs approval",
        targetHasPendingApprovals: true,
      }),
    ],
  );
  await screen.rerender(<Harness overview={state.overview as BotRouterOverviewSnapshot | null} />);
  const attentionPill = page.getByRole("button", { name: "0 active · 1 needs your call" });
  await expect.element(attentionPill).toBeVisible();
  expect(laneDot(attentionPill.element())).toContain("bg-warning");
  expect(screen.container.querySelector("[data-bot-queue-dock]")?.textContent).toContain(
    "1 task needs input",
  );
  expect(dockDotClass(screen.container)).toContain("text-warning");
});

it("summarizes mixed lanes in the status pill and opens the mission panel", async () => {
  reset();
  state.overview = overview(
    [],
    [
      laneWith({ id: "idle", title: "Idle" }),
      laneWith({ id: "running", title: "Running", targetStatus: "running" }),
      laneWith({ id: "failed", title: "Failed", targetStatus: "failed" }),
      laneWith({
        id: "approval",
        title: "Needs approval",
        targetHasPendingApprovals: true,
      }),
      laneWith({
        id: "input",
        title: "Needs input",
        targetHasPendingUserInput: true,
      }),
    ],
  );
  await using screen = await render(
    <Harness overview={state.overview as BotRouterOverviewSnapshot | null} />,
    { router: false },
  );

  const pill = page.getByRole("button", { name: "1 active · 3 needs your call" });
  await expect.element(pill).toBeVisible();
  expect(laneDot(pill.element())).toContain("bg-destructive");
  await userEvent.click(pill);
  expect(state.onOpenMissionPanel).toHaveBeenCalledWith("fleet");
  expect(screen.container.querySelector("[data-bot-queue-dock]")?.textContent).toContain(
    "1 task failed",
  );
});

it("keeps the pill and dock aligned on a failed lane over a running one", async () => {
  reset();
  state.overview = overview(
    [],
    [
      laneWith({ id: "running", title: "Running", targetStatus: "running" }),
      laneWith({ id: "failed", title: "Failed", targetStatus: "failed" }),
    ],
  );
  await using screen = await render(
    <Harness overview={state.overview as BotRouterOverviewSnapshot | null} />,
    { router: false },
  );

  const pill = page.getByRole("button", { name: "1 active · 1 needs your call" });
  await expect.element(pill).toBeVisible();
  expect(laneDot(pill.element())).toContain("bg-destructive");
  expect(screen.container.querySelector("[data-bot-queue-dock]")?.textContent).toContain(
    "1 task failed",
  );
  expect(dockDotClass(screen.container)).toContain("text-destructive");

  await userEvent.click(pill);
  expect(state.onOpenMissionPanel).toHaveBeenCalledWith("fleet");
});

it("keeps the pill and dock aligned on an attention lane over a running one", async () => {
  reset();
  state.overview = overview(
    [],
    [
      laneWith({ id: "running", title: "Running", targetStatus: "running" }),
      laneWith({
        id: "approval",
        title: "Needs approval",
        targetHasPendingApprovals: true,
      }),
    ],
  );
  await using screen = await render(
    <Harness overview={state.overview as BotRouterOverviewSnapshot | null} />,
    { router: false },
  );

  const pill = page.getByRole("button", { name: "1 active · 1 needs your call" });
  await expect.element(pill).toBeVisible();
  expect(laneDot(pill.element())).toContain("bg-warning");
  expect(screen.container.querySelector("[data-bot-queue-dock]")?.textContent).toContain(
    "1 task needs input",
  );
  expect(dockDotClass(screen.container)).toContain("text-warning");
});

it("continues a matched active thread and keeps Start new thread in the overflow menu", async () => {
  reset();
  const threadId = ThreadId.make("thread:existing");
  const item = matchedTriageItem("triage:1", "Fix the narrow card", threadId);
  state.overview = overview([item]);
  state.commands.actOnTriage = vi.fn(async () => ({
    _tag: "Success" as const,
    value: {
      ok: true,
      action: "continue_thread",
      threadId,
      laneThreadId: null,
      workItemId: null,
      clarificationPrompt: null,
      message: null,
    },
  }));
  await using screen = await render(
    <Harness overview={state.overview as BotRouterOverviewSnapshot | null} />,
    { router: false },
  );

  const card = cardFor(screen.container, "triage:1");
  expect(card.textContent).toContain("Active thread");
  expect(card.textContent).toContain("Asset inventory work");
  expect(card.textContent).toContain("lg/asset-inventory-mvp");

  await userEvent.click(page.getByRole("button", { name: "Continue thread" }));
  expect(state.commands.actOnTriage).toHaveBeenCalledWith({
    environmentId: ENV,
    input: { itemId: "triage:1", action: "continue_thread", threadId },
  });
  await vi.waitFor(() =>
    expect(state.navigate).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "/$environmentId/$threadId",
        params: { environmentId: "env:test", threadId: "thread:existing" },
      }),
    ),
  );

  await userEvent.click(page.getByRole("button", { name: "Details" }));
  expect(card.textContent).toContain("Touches the same inventory schema.");

  await vi.waitFor(() => {
    expect(
      card.querySelector<HTMLButtonElement>('button[aria-label="More actions"]')?.disabled,
    ).toBe(false);
  });
  await userEvent.click(page.getByRole("button", { name: "More actions" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Start new thread" }));
  expect(state.commands.actOnTriage).toHaveBeenLastCalledWith({
    environmentId: ENV,
    input: { itemId: "triage:1", action: "start_lane" },
  });
});

it("switches the target project for a triage with multiple candidate projects", async () => {
  reset();
  state.overview = overview([multiProjectTriageItem("triage:1", "Fix the narrow card")]);
  state.commands.actOnTriage = vi.fn(async () => triageSuccess("start_lane"));
  await using screen = await render(
    <Harness overview={state.overview as BotRouterOverviewSnapshot | null} />,
    { router: false },
  );

  const card = cardFor(screen.container, "triage:1");
  await userEvent.click(page.getByRole("button", { name: "Business" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Platform" }));
  expect(card.textContent).toContain("Platform");

  await userEvent.click(page.getByRole("button", { name: "Start thread" }));
  expect(state.commands.actOnTriage).toHaveBeenCalledWith({
    environmentId: ENV,
    input: { itemId: "triage:1", action: "start_lane", projectId: "proj:2" },
  });

  await vi.waitFor(() => {
    expect(
      card.querySelector<HTMLButtonElement>('button[aria-label="More actions"]')?.disabled,
    ).toBe(false);
  });
  await userEvent.click(page.getByRole("button", { name: "More actions" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Save to To do" }));
  expect(state.commands.actOnTriage).toHaveBeenLastCalledWith({
    environmentId: ENV,
    input: { itemId: "triage:1", action: "add_todo", projectId: "proj:2" },
  });
});

it("keeps legacy triage cards free of projectId and threadId", async () => {
  reset();
  state.overview = overview([triageItem("triage:1", "Fix the narrow card")]);
  state.commands.actOnTriage = vi.fn(async () => triageSuccess("start_lane"));
  await using screen = await render(
    <Harness overview={state.overview as BotRouterOverviewSnapshot | null} />,
    { router: false },
  );

  const card = cardFor(screen.container, "triage:1");
  expect(card.textContent).toContain("Business");

  await userEvent.click(page.getByRole("button", { name: "Start thread" }));
  expect(state.commands.actOnTriage).toHaveBeenCalledWith({
    environmentId: ENV,
    input: { itemId: "triage:1", action: "start_lane" },
  });

  await vi.waitFor(() => {
    expect(
      card.querySelector<HTMLButtonElement>('button[aria-label="More actions"]')?.disabled,
    ).toBe(false);
  });
  await userEvent.click(page.getByRole("button", { name: "More actions" }));
  expect(page.getByRole("menuitem", { name: "Start new thread" }).query()).toBeNull();
  await userEvent.click(page.getByRole("menuitem", { name: "Save to To do" }));
  expect(state.commands.actOnTriage).toHaveBeenLastCalledWith({
    environmentId: ENV,
    input: { itemId: "triage:1", action: "add_todo" },
  });
});

it("switches a matched triage to start_lane when another candidate project is selected", async () => {
  reset();
  const threadId = ThreadId.make("thread:existing");
  state.overview = overview([
    matchedMultiProjectTriageItem("triage:1", "Fix the narrow card", threadId),
  ]);
  state.commands.actOnTriage = vi.fn(async () => triageSuccess("start_lane"));
  await using screen = await render(
    <Harness overview={state.overview as BotRouterOverviewSnapshot | null} />,
    { router: false },
  );

  const card = cardFor(screen.container, "triage:1");
  expect(card.textContent).toContain("Active thread");
  expect(
    [...card.querySelectorAll('[data-privacy="project"]')].some(
      (element) => element.textContent === "Business",
    ),
  ).toBe(true);
  await expect.element(page.getByRole("button", { name: "Continue thread" })).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: "Business" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Platform" }));
  await expect.element(page.getByRole("button", { name: "Start thread" })).toBeVisible();
  expect(page.getByRole("button", { name: "Continue thread" }).query()).toBeNull();

  // Switching back to the matched thread's project restores Continue thread.
  await userEvent.click(page.getByRole("button", { name: "Platform" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Business" }));
  await expect.element(page.getByRole("button", { name: "Continue thread" })).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: "Business" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Platform" }));
  await userEvent.click(page.getByRole("button", { name: "Start thread" }));
  expect(state.commands.actOnTriage).toHaveBeenCalledWith({
    environmentId: ENV,
    input: { itemId: "triage:1", action: "start_lane", projectId: "proj:2" },
  });

  await vi.waitFor(() => {
    expect(
      card.querySelector<HTMLButtonElement>('button[aria-label="More actions"]')?.disabled,
    ).toBe(false);
  });
  await userEvent.click(page.getByRole("button", { name: "More actions" }));
  expect(page.getByRole("menuitem", { name: "Start new thread" }).query()).toBeNull();
});

it("hides the compact Active thread strip while triage details are expanded", async () => {
  reset();
  const threadId = ThreadId.make("thread:existing");
  state.overview = overview([matchedTriageItem("triage:1", "Fix the narrow card", threadId)]);
  await using screen = await render(
    <Harness overview={state.overview as BotRouterOverviewSnapshot | null} />,
    { router: false },
  );

  const card = cardFor(screen.container, "triage:1");
  expect(card.textContent).toContain("Active thread");
  await userEvent.click(page.getByRole("button", { name: "Details" }));
  expect(card.textContent).not.toContain("Active thread");
  expect(card.textContent).toContain("Asset inventory work");
  expect(card.textContent).toContain("Thread");
});

it("shows the candidate project read-only without triage permission", async () => {
  reset();
  state.canUpdateBotSettings = false;
  const threadId = ThreadId.make("thread:existing");
  state.overview = overview([
    matchedMultiProjectTriageItem("triage:1", "Fix the narrow card", threadId),
  ]);
  await using screen = await render(
    <Harness overview={state.overview as BotRouterOverviewSnapshot | null} />,
    { router: false },
  );

  const card = cardFor(screen.container, "triage:1");
  expect(card.textContent).toContain("Business");
  expect(card.textContent).toContain("Active thread");
  expect(page.getByRole("button", { name: "Business" }).query()).toBeNull();
  expect(page.getByRole("button", { name: "Platform" }).query()).toBeNull();
});

it("localizes the continue_thread toast instead of showing the server message", async () => {
  reset();
  const threadId = ThreadId.make("thread:existing");
  state.overview = overview([matchedTriageItem("triage:1", "Fix the narrow card", threadId)]);
  state.commands.actOnTriage = vi.fn(async () => ({
    _tag: "Success" as const,
    value: {
      ok: true,
      action: "continue_thread",
      threadId,
      laneThreadId: null,
      workItemId: null,
      clarificationPrompt: null,
      message: "SERVER SENT",
    },
  }));
  await using _screen = await render(
    <Harness overview={state.overview as BotRouterOverviewSnapshot | null} />,
    { router: false },
  );

  await userEvent.click(page.getByRole("button", { name: "Continue thread" }));
  await vi.waitFor(() => expect(state.toastAdd).toHaveBeenCalled());
  const toast = state.toastAdd.mock.calls.at(-1)?.[0] as { readonly description?: string };
  expect(toast.description).toBe("The issue was sent to the existing thread.");
});

it("renders a collapsed inline pill switcher that expands on click or hover and hides when single", async () => {
  const onSelect = vi.fn();
  const envA = EnvironmentId.make("env:a");
  const envB = EnvironmentId.make("env:b");
  const envC = EnvironmentId.make("env:c");

  await using single = await render(
    <div className="@container/chat-header" style={{ width: 720 }}>
      <BotEnvironmentSwitcher
        items={[
          {
            environmentId: envA,
            label: "GM5pro",
            status: { tone: "working", pendingCount: 0 },
          },
        ]}
        activeEnvironmentId={envA}
        onSelectEnvironment={onSelect}
      />
    </div>,
    { router: false },
  );
  expect(single.container.textContent).toBe("");

  const items = [
    {
      environmentId: envA,
      label: "GM5pro",
      status: { tone: "working" as const, pendingCount: 0 },
    },
    {
      environmentId: envB,
      label: "MacMini",
      status: { tone: "attention" as const, pendingCount: 2 },
    },
    {
      environmentId: envC,
      label: "Cloud-VPS",
      status: { tone: "idle" as const, pendingCount: 0 },
    },
  ];

  await using screen = await render(
    <div className="@container/chat-header flex items-center gap-4" style={{ width: 720 }}>
      <BotEnvironmentSwitcher
        items={items}
        activeEnvironmentId={envA}
        onSelectEnvironment={onSelect}
      />
      <button type="button" data-testid="outside-hover-target">
        Outside
      </button>
    </div>,
    { router: false },
  );

  const switcher = page.getByTestId("bot-environment-switcher");
  const trigger = page.getByRole("button", {
    name: "Switch Bot machine, GM5pro, 2 pending elsewhere",
  });
  await expect.element(switcher).toHaveAttribute("data-expanded", "false");
  await expect.element(trigger).toHaveAttribute("aria-expanded", "false");

  // Click expands sibling machines horizontally on the same row.
  await userEvent.click(trigger);
  await expect.element(switcher).toHaveAttribute("data-expanded", "true");
  await expect.element(trigger).toHaveAttribute("aria-expanded", "true");
  const macMiniBtn = page.getByRole("button", { name: "MacMini, 2 pending" });
  await expect.element(macMiniBtn).toBeVisible();

  // Escape collapses and returns focus to the active machine pill.
  await userEvent.keyboard("{Escape}");
  await expect.element(switcher).toHaveAttribute("data-expanded", "false");
  await expect.element(trigger).toHaveFocus();

  // ArrowRight expands and moves keyboard focus across sibling machines; Enter selects.
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(switcher).toHaveAttribute("data-expanded", "true");
  await expect.element(macMiniBtn).toHaveFocus();
  await userEvent.keyboard("{End}");
  await expect.element(page.getByRole("button", { name: "Cloud-VPS" })).toHaveFocus();
  await userEvent.keyboard("{Home}");
  await expect.element(trigger).toHaveFocus();
  await userEvent.keyboard("{ArrowRight}{Enter}");
  expect(onSelect).toHaveBeenCalledWith(envB);
  await expect.element(switcher).toHaveAttribute("data-expanded", "false");

  // Mouse hover opens the horizontal strip after the short hover delay; clicking the active pill
  // while hover-open pins it open instead of collapsing under the cursor.
  const outside = page.getByTestId("outside-hover-target");
  await userEvent.hover(outside);
  await userEvent.hover(trigger);
  await expect.element(switcher).toHaveAttribute("data-expanded", "true");
  await userEvent.click(trigger);
  await userEvent.hover(outside);
  await expect.element(switcher).toHaveAttribute("data-expanded", "true");

  // Clicking outside dismisses the pinned switcher.
  await userEvent.click(outside);
  await expect.element(switcher).toHaveAttribute("data-expanded", "false");

  // Mouse hover leave without pinning collapses cleanly.
  await userEvent.hover(trigger);
  await expect.element(switcher).toHaveAttribute("data-expanded", "true");
  await userEvent.hover(outside);
  await expect.element(switcher).toHaveAttribute("data-expanded", "false");
  void screen;
});

it("keeps the inline switcher readable beside StatusPill in a narrow header and supports RTL", async () => {
  const onSelect = vi.fn();
  const fiveItems = [
    {
      environmentId: EnvironmentId.make("env:1"),
      label: "GM5pro",
      status: { tone: "working" as const, pendingCount: 0 },
    },
    {
      environmentId: EnvironmentId.make("env:2"),
      label: "MacMini",
      status: { tone: "attention" as const, pendingCount: 2 },
    },
    {
      environmentId: EnvironmentId.make("env:3"),
      label: "Cloud-VPS",
      status: { tone: "danger" as const, pendingCount: 1 },
    },
    {
      environmentId: EnvironmentId.make("env:4"),
      label: "Build-Box",
      status: { tone: "idle" as const, pendingCount: 0 },
    },
    {
      environmentId: EnvironmentId.make("env:5"),
      label: "Lab-Node",
      status: { tone: "idle" as const, pendingCount: 0 },
    },
  ];

  const onOpenMissionPanel = vi.fn();
  await using narrowScreen = await render(
    <div
      className="@container/chat-header flex items-center gap-2 overflow-hidden"
      style={{ width: 420 }}
    >
      <BotRouterHeaderAddon
        pendingCount={2}
        runningCount={1}
        supervisedCount={3}
        environmentSelector={
          <BotEnvironmentSwitcher
            items={fiveItems}
            activeEnvironmentId={fiveItems[0]!.environmentId}
            onSelectEnvironment={onSelect}
          />
        }
        onOpenMissionPanel={onOpenMissionPanel}
      />
    </div>,
    { router: false },
  );

  const switcher = page.getByTestId("bot-environment-switcher");
  const trigger = page.getByRole("button", {
    name: "Switch Bot machine, GM5pro, 3 pending and error elsewhere",
  });
  await userEvent.click(trigger);
  await expect.element(switcher).toHaveAttribute("data-expanded", "true");

  // Clicking StatusPill while expanded delivers its click and collapses the switcher.
  await userEvent.click(page.getByRole("button", { name: "1 active · 2 needs your call" }));
  expect(onOpenMissionPanel).toHaveBeenCalledWith("queue");
  await expect.element(switcher).toHaveAttribute("data-expanded", "false");

  // Re-expand and pick a sibling machine from the scrollable strip.
  await userEvent.click(trigger);
  const cloudVps = page.getByRole("button", { name: "Cloud-VPS, 1 pending, error" });
  await expect.element(cloudVps).toBeVisible();
  await userEvent.click(cloudVps);
  expect(onSelect).toHaveBeenCalledWith(fiveItems[2]!.environmentId);
  void narrowScreen;

  // RTL uses ArrowLeft to expand and navigate forward.
  await using rtlScreen = await render(
    <div dir="rtl" className="@container/chat-header" style={{ width: 640 }}>
      <BotEnvironmentSwitcher
        items={fiveItems.slice(0, 2)}
        activeEnvironmentId={fiveItems[0]!.environmentId}
        onSelectEnvironment={onSelect}
      />
    </div>,
    { router: false },
  );
  const rtlTrigger = page.getByRole("button", {
    name: "Switch Bot machine, GM5pro, 2 pending elsewhere",
  });
  (rtlTrigger.element() as HTMLButtonElement).focus();
  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(page.getByRole("button", { name: "MacMini, 2 pending" })).toHaveFocus();
  void rtlScreen;
});

it("announces danger elsewhere on the collapsed switcher when no pending items exist", async () => {
  const onSelect = vi.fn();
  const items = [
    {
      environmentId: EnvironmentId.make("env:1"),
      label: "GM5pro",
      status: { tone: "idle" as const, pendingCount: 0 },
    },
    {
      environmentId: EnvironmentId.make("env:2"),
      label: "MacMini",
      status: { tone: "danger" as const, pendingCount: 0 },
    },
  ];

  await using dangerScreen = await render(
    <div className="@container/chat-header" style={{ width: 720 }}>
      <BotEnvironmentSwitcher
        items={items}
        activeEnvironmentId={items[0]!.environmentId}
        onSelectEnvironment={onSelect}
      />
    </div>,
    { router: false },
  );
  const trigger = page.getByRole("button", {
    name: "Switch Bot machine, GM5pro, error elsewhere",
  });
  await expect.element(trigger).toBeVisible();
  await userEvent.click(trigger);
  await userEvent.click(page.getByRole("button", { name: "MacMini, error" }));
  expect(onSelect).toHaveBeenCalledWith(items[1]!.environmentId);
  void dangerScreen;
});
