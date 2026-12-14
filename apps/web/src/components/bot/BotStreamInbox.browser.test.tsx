import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type BotRouterOverviewSnapshot,
} from "@t3tools/contracts";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { BotInboxPanel } from "./BotInboxPanel";
import { DraftBotSupervisionToggle } from "./DraftBotSupervisionToggle";
import { BotQueueDock } from "./BotQueueDock";
import { BotRouterHeaderAddon, BotRouterHeaderTrailing } from "./BotRouterHeader";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { useBotInboxActions } from "./useBotInboxActions";

const ENV = "env:test" as never;

const state = vi.hoisted(() => ({
  overview: null as unknown,
  commands: {} as Record<string, ReturnType<typeof vi.fn>>,
  onOpenLane: vi.fn(),
  onOpenLedger: vi.fn(),
  onOpenPanel: vi.fn(),
  onFocusItem: vi.fn(),
  navigate: vi.fn(),
  canUpdateBotSettings: true,
  serverConfigs: new Map() as ReadonlyMap<string, { readonly settings: unknown }>,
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
  toastManager: { add: vi.fn() },
  stackedThreadToast: vi.fn(() => ({})),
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
}: {
  readonly overview: BotRouterOverviewSnapshot | null;
  readonly directOpenDock?: boolean;
}) {
  const inbox = useBotInboxActions({
    environmentId: ENV,
    overview,
    onRefresh: () => {},
  });
  return (
    <>
      <BotInboxPanel
        environmentId={ENV}
        inbox={inbox}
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
        lanes={inbox.lanes}
        environmentSelector={null}
        onOpenLane={(laneThreadId) => state.onOpenLane(laneThreadId)}
      />
      <BotRouterHeaderTrailing onOpenLedger={() => state.onOpenLedger()} />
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
  state.onFocusItem.mockClear();
  state.navigate.mockClear();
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
  await userEvent.click(page.getByRole("menuitem", { name: "Add to Todo" }));

  // The item is still pending, so its receipt stays hidden.
  expect(screen.container.textContent).not.toContain("Added to the Todo list ·");

  state.overview = overview([]);
  await screen.rerender(<Harness overview={state.overview as BotRouterOverviewSnapshot | null} />);

  await userEvent.click(page.getByRole("button", { name: /Handled/ }));
  expect(screen.container.textContent).toContain(
    "Added to the Todo list · ONES #2048001 · Fix the narrow card",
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
    (button) => button.textContent?.trim() === "Start lane",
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
      .find((button) => button.textContent?.trim() === "Start lane")!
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
  await expect.element(page.getByRole("button", { name: "Open lane" })).not.toBeInTheDocument();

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

  await expect.element(page.getByRole("button", { name: "Confirm recovery" })).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Confirm recovery" }));

  state.overview = overview([]);
  await screen.rerender(<Harness overview={state.overview as BotRouterOverviewSnapshot | null} />);
  await userEvent.click(page.getByRole("button", { name: /Handled/ }));
  expect(screen.container.textContent).toContain("Confirmed recovery · Attention");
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
  expect(toggle.element().hasAttribute("disabled")).toBe(true);
  (toggle.element() as HTMLElement).click();
  expect(useComposerDraftStore.getState().getDraftSession(draftId)?.botSupervision).toBeUndefined();
});

it("shows active lane pill and Ledger action without redundant topbar counters", async () => {
  reset();
  state.overview = overview([approvalItem], [lane]);
  await using screen = await render(
    <Harness overview={state.overview as BotRouterOverviewSnapshot | null} />,
    { router: false },
  );

  const narrowCount = screen.container.querySelector('[class*="max-sm:inline"]');
  expect(narrowCount?.textContent).toBe("1");
  expect(screen.container.textContent).not.toContain("Bypassed");
  expect(screen.container.textContent).not.toContain("Needs a person");

  await expect.element(page.getByRole("button", { name: "Ledger" }).first()).toBeVisible();
  expect(page.getByRole("button", { name: "Watchdog" }).query()).toBeNull();
  expect(page.getByRole("button", { name: "More Bot actions" }).query()).toBeNull();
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

  const pill = page.getByRole("button", { name: "2 supervised tasks" });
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

  const runningPill = page.getByRole("button", { name: "1 task running" });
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
  const failedPill = page.getByRole("button", { name: "1 task failed" });
  await expect.element(failedPill).toBeVisible();
  expect(laneDot(failedPill.element())).toContain("bg-destructive");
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
  const attentionPill = page.getByRole("button", { name: "1 task needs input" });
  await expect.element(attentionPill).toBeVisible();
  expect(laneDot(attentionPill.element())).toContain("bg-warning");
  expect(screen.container.querySelector("[data-bot-queue-dock]")?.textContent).toContain(
    "1 task needs input",
  );
  expect(dockDotClass(screen.container)).toContain("text-warning");
});

it("sorts mixed lanes in the pill menu and keeps each lane's state color", async () => {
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
  await using _screen = await render(
    <Harness overview={state.overview as BotRouterOverviewSnapshot | null} />,
    { router: false },
  );

  const pill = page.getByRole("button", { name: "1 task failed" });
  await expect.element(pill).toBeVisible();
  expect(laneDot(pill.element())).toContain("bg-destructive");
  await userEvent.click(pill);

  const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  expect(items.map((item) => item.textContent?.trim())).toEqual([
    "Failed",
    "Needs approval",
    "Needs input",
    "Running",
    "Idle",
  ]);
  expect(laneDot(items[0]!)).toContain("bg-destructive");
  expect(laneDot(items[1]!)).toContain("bg-warning");
  expect(laneDot(items[2]!)).toContain("bg-warning");
  expect(laneDot(items[3]!)).toContain("bg-success");
  expect(laneDot(items[4]!)).toContain("bg-muted-foreground/50");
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

  const pill = page.getByRole("button", { name: "1 task failed" });
  await expect.element(pill).toBeVisible();
  expect(laneDot(pill.element())).toContain("bg-destructive");
  expect(screen.container.querySelector("[data-bot-queue-dock]")?.textContent).toContain(
    "1 task failed",
  );
  expect(dockDotClass(screen.container)).toContain("text-destructive");

  await userEvent.click(pill);
  const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  expect(items.map((item) => item.textContent?.trim())).toEqual(["Failed", "Running"]);
  expect(laneDot(items[0]!)).toContain("bg-destructive");
  expect(laneDot(items[1]!)).toContain("bg-success");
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

  const pill = page.getByRole("button", { name: "1 task needs input" });
  await expect.element(pill).toBeVisible();
  expect(laneDot(pill.element())).toContain("bg-warning");
  expect(screen.container.querySelector("[data-bot-queue-dock]")?.textContent).toContain(
    "1 task needs input",
  );
  expect(dockDotClass(screen.container)).toContain("text-warning");
});
