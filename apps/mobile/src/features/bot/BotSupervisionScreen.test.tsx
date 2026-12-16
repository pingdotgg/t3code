import { EnvironmentId, ProjectId, ThreadId, WorkItemId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { Children, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    alert: vi.fn(),
    actOnTriage: vi.fn(async (): Promise<unknown> => ({
      _tag: "Success" as const,
      value: {
        ok: true,
        action: "add_todo",
        threadId: null,
        laneThreadId: null,
        workItemId: null,
        clarificationPrompt: null,
        message: "Added to the Todo list.",
      },
    })),
    refresh: vi.fn(),
    overview: null as unknown,
    overviewPending: false,
    overviewError: null as string | null,
    watchdog: null as unknown,
    watchdogPending: false,
    watchdogError: null as string | null,
    projects: [] as ReadonlyArray<unknown>,
    workItems: [] as ReadonlyArray<unknown>,
    workItemsPending: false,
    workItemsError: null as string | null,
    workItemsData: undefined as unknown,
    threadShells: [] as ReadonlyArray<unknown>,
    serverConfigs: new Map() as ReadonlyMap<string, { readonly settings: unknown }>,
    onOpenThread: vi.fn(),
    mutateWorkItem: vi.fn(async (): Promise<unknown> => ({
      _tag: "Success" as const,
      value: {},
    })),
    refreshDelivery: vi.fn(async (): Promise<unknown> => ({
      _tag: "Success" as const,
      value: { item: { delivery: { syncError: null } } },
    })),
    createMcmPlan: vi.fn(async (): Promise<unknown> => ({
      _tag: "Success" as const,
      value: { threadId: ThreadId.make("thread:mcm"), reused: false, item: {} },
    })),
  },
}));

vi.mock("react-native", () => ({
  View: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
  TextInput: () => <input />,
  ActivityIndicator: () => <span data-testid="activity-indicator" />,
  Pressable: ({
    children,
    onPress,
    disabled,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {children}
    </button>
  ),
  ScrollView: ({
    children,
    refreshControl,
  }: {
    children?: ReactNode;
    refreshControl?: ReactNode;
  }) => (
    <div>
      {refreshControl}
      {children}
    </div>
  ),
  RefreshControl: ({ refreshing, onRefresh }: { refreshing?: boolean; onRefresh?: () => void }) => (
    <button
      data-testid="refresh-control"
      data-refreshing={String(refreshing === true)}
      onClick={onRefresh}
    >
      refresh
    </button>
  ),
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => true }));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ goBack: vi.fn(), dispatch: vi.fn() }),
  StackActions: { push: (...args: unknown[]) => ({ type: "PUSH", args }) },
}));
vi.mock("../../components/ui/AppBar", () => ({ AppBar: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: () => <input />,
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    tone,
    onPress,
    disabled,
  }: {
    label: ReactNode;
    tone?: string;
    onPress?: () => void;
    disabled?: boolean;
  }) => (
    <button data-tone={tone ?? "secondary"} disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: mocks.alert }));
vi.mock("../../components/ui/ScreenContent", () => ({ ScreenContent: Children }));
vi.mock("../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({
    children,
    refreshControl,
  }: {
    children?: ReactNode;
    refreshControl?: ReactNode;
  }) => (
    <div>
      {refreshControl}
      {children}
    </div>
  ),
}));
vi.mock("../../lib/cn", () => ({ cn: (...values: unknown[]) => values.filter(Boolean).join(" ") }));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "receipt-1" }));
vi.mock("../../state/entities", () => ({
  useProjects: () => mocks.projects,
  useQuietThreadShells: () => mocks.threadShells,
  useServerConfigs: () => mocks.serverConfigs,
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (atom: { readonly kind?: string } | null) => {
    if (atom?.kind === "overview") {
      return {
        data: mocks.overview,
        refresh: mocks.refresh,
        isPending: mocks.overviewPending,
        error: mocks.overviewError,
      };
    }
    if (atom?.kind === "workItems") {
      return {
        data: mocks.workItemsData === undefined ? { items: mocks.workItems } : mocks.workItemsData,
        refresh: mocks.refresh,
        isPending: mocks.workItemsPending,
        error: mocks.workItemsError,
      };
    }
    if (atom?.kind === "watchdog") {
      return {
        data: mocks.watchdog,
        refresh: mocks.refresh,
        isPending: mocks.watchdogPending,
        error: mocks.watchdogError,
      };
    }
    return { data: null, refresh: mocks.refresh, isPending: false, error: null };
  },
}));
vi.mock("../../state/use-composer-drafts", () => ({
  appendComposerDraftText: vi.fn(),
  getComposerDraftSnapshot: () => ({ text: "" }),
}));
vi.mock("../../state/server", () => {
  const token = (kind: string) => ({ kind, permissionAtom: () => ({ kind }) });
  return {
    serverEnvironment: {
      botWatchdogAction: token("watchdogAction"),
      botRouterDismissInboxItem: token("dismiss"),
      botRouterDismissInboxItems: token("dismissMany"),
      mutateWorkItem: token("mutateWorkItem"),
      refreshWorkItemDelivery: token("refreshDelivery"),
      createWorkItemMcmPlan: token("createWorkItemMcmPlan"),
      botRouterConfirmIssueCreate: token("confirmIssueCreate"),
      botRouterActOnTriage: token("actOnTriage"),
      botLaneEnsure: token("laneEnsure"),
      botRouterOverview: () => token("overview"),
      botWatchdogSnapshot: () => token("watchdog"),
      workItemsLive: () => token("workItems"),
      botLaneRead: () => token("laneRead"),
    },
  };
});
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (resource: { readonly kind?: string }) => {
    if (resource.kind === "actOnTriage") return mocks.actOnTriage;
    if (resource.kind === "mutateWorkItem") return mocks.mutateWorkItem;
    if (resource.kind === "refreshDelivery") return mocks.refreshDelivery;
    if (resource.kind === "createWorkItemMcmPlan") return mocks.createMcmPlan;
    return vi.fn(async () => ({ _tag: "Success" }));
  },
}));

import { BotSupervisionScreen } from "./BotSupervisionScreen";

const ENV = EnvironmentId.make("env:1");

const triageItem = {
  id: "triage:1",
  kind: "triage_proposal" as const,
  targetThreadId: null,
  targetTitle: "Fix the narrow card",
  laneThreadId: null,
  summary: "",
  detail: null,
  requestId: null,
  createdAt: "2026-01-01T00:00:00Z",
  resolvedAt: null,
  triage: {
    projectId: ProjectId.make("proj:1"),
    projectTitle: "Business A",
    tracker: "meituan" as const,
    host: "ones.example",
    scope: "repo",
    issueKey: "2048001",
    displayKey: "#2048001",
    issueUrl: "https://ones.example/issues/2048001",
    title: "Fix the narrow card",
    problemSummary: "The card overflows on narrow screens.",
    suspectedFiles: ["BotInboxCard.tsx"],
    missingInfo: "None.",
    clarificationPrompt: "",
  },
};

const MATCHED_THREAD = ThreadId.make("thread:matched");
const matchedTriageItem = {
  ...triageItem,
  triage: {
    ...triageItem.triage,
    matchedThread: {
      threadId: MATCHED_THREAD,
      projectId: ProjectId.make("proj:1"),
      projectTitle: "Business A",
      title: "Asset inventory work",
      branch: "lg/asset-inventory-mvp",
      reason: "Touches the same inventory schema.",
    },
  },
};

const multiProjectTriageItem = {
  ...triageItem,
  triage: {
    ...triageItem.triage,
    candidateProjects: [
      { projectId: ProjectId.make("proj:1"), projectTitle: "Business A" },
      { projectId: ProjectId.make("proj:2"), projectTitle: "Business B" },
    ],
  },
};

const overview = {
  botThreadId: ThreadId.make("thread:bot"),
  routerContextTokens: 1200,
  routerContextWindowTokens: 200000,
  totalBypassedEventCount: 7,
  inboxItems: [triageItem],
  lanes: [],
};

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  mocks.alert.mockClear();
  mocks.actOnTriage.mockClear();
  mocks.refresh.mockClear();
  mocks.overview = overview;
  mocks.overviewPending = false;
  mocks.overviewError = null;
  mocks.watchdog = null;
  mocks.watchdogPending = false;
  mocks.watchdogError = null;
  mocks.projects = [];
  mocks.workItems = [];
  mocks.workItemsPending = false;
  mocks.workItemsError = null;
  mocks.workItemsData = undefined;
  mocks.threadShells = [];
  mocks.serverConfigs = new Map([
    [
      ENV,
      {
        settings: {
          meituanIntegrationEnabled: true,
          meituanRequirementsEnabled: true,
        },
      },
    ],
  ]);
  mocks.onOpenThread.mockClear();
  mocks.mutateWorkItem.mockClear();
  mocks.refreshDelivery.mockClear();
  mocks.createMcmPlan.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
});

const renderScreen = () =>
  act(() =>
    root.render(
      <BotSupervisionScreen
        embedded
        environmentId={ENV}
        botName="Bot"
        onClose={() => {}}
        onOpenThread={mocks.onOpenThread}
      />,
    ),
  );

const buttonByLabel = (label: string) =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent?.trim() === label,
  );

describe("BotSupervisionScreen", () => {
  it("keeps engineering telemetry out of the Router tab and settles a decision in place", async () => {
    renderScreen();

    expect(container.textContent).not.toContain("Bypassed");
    // Exactly one primary button on the triage card; the rest are secondary or text.
    expect(container.querySelectorAll('[data-tone="primary"]')).toHaveLength(1);
    expect(buttonByLabel("Start lane")).not.toBeNull();
    expect(buttonByLabel("Clarify")).not.toBeNull();
    expect(buttonByLabel("Add to Todo")).not.toBeNull();
    expect(buttonByLabel("Ignore")).not.toBeNull();

    await act(async () => buttonByLabel("Add to Todo")!.click());

    // The server's English message must never leak into the dialog.
    expect(mocks.alert).toHaveBeenCalledWith(
      "Added to the Todo list",
      "Saved to the Delivery ledger Todo list.",
    );
    // While the card is still pending the receipt stays hidden; once the item leaves the inbox
    // the settled row replaces it in place.
    expect(container.textContent).not.toContain("Added to the Todo list ·");
    mocks.overview = { ...overview, inboxItems: [] };
    renderScreen();
    expect(container.textContent).toContain(
      "Added to the Todo list · ONES #2048001 · Fix the narrow card",
    );
  });

  it("omits the Missing row when a triage has nothing missing", () => {
    mocks.overview = {
      ...overview,
      inboxItems: [{ ...triageItem, triage: { ...triageItem.triage, missingInfo: "  " } }],
    };
    renderScreen();

    expect(container.textContent).toContain("Problem");
    expect(container.textContent).not.toContain("Missing");
  });

  it("continues a matched active thread and settles with a receipt", async () => {
    mocks.overview = { ...overview, inboxItems: [matchedTriageItem] };
    mocks.actOnTriage.mockResolvedValueOnce({
      _tag: "Success",
      value: {
        ok: true,
        action: "continue_thread",
        threadId: MATCHED_THREAD,
        laneThreadId: null,
        workItemId: null,
        clarificationPrompt: null,
        message: null,
      },
    });
    renderScreen();

    expect(container.textContent).toContain("Active thread");
    expect(container.textContent).toContain("Asset inventory work");
    expect(container.textContent).toContain("lg/asset-inventory-mvp");
    expect(container.textContent).toContain("Touches the same inventory schema.");
    expect(container.querySelectorAll('[data-tone="primary"]')).toHaveLength(1);
    expect(buttonByLabel("Continue thread")).not.toBeNull();

    await act(async () => buttonByLabel("Continue thread")!.click());

    expect(mocks.actOnTriage).toHaveBeenCalledWith({
      environmentId: ENV,
      input: { itemId: "triage:1", action: "continue_thread", threadId: MATCHED_THREAD },
    });

    mocks.overview = { ...overview, inboxItems: [] };
    renderScreen();
    expect(container.textContent).toContain(
      "Continued in thread · ONES #2048001 · Fix the narrow card",
    );
  });

  it("offers Start new lane for a matched thread without sending threadId", async () => {
    mocks.overview = { ...overview, inboxItems: [matchedTriageItem] };
    renderScreen();

    await act(async () => buttonByLabel("Start new lane")!.click());

    expect(mocks.actOnTriage).toHaveBeenCalledWith({
      environmentId: ENV,
      input: { itemId: "triage:1", action: "start_lane" },
    });
  });

  it("passes the selected candidate project to start_lane and add_todo", async () => {
    mocks.overview = { ...overview, inboxItems: [multiProjectTriageItem] };
    renderScreen();

    act(() => buttonByLabel("Business B")!.click());
    expect(container.textContent).toContain("Business B");

    await act(async () => buttonByLabel("Start lane")!.click());
    expect(mocks.actOnTriage).toHaveBeenCalledWith({
      environmentId: ENV,
      input: { itemId: "triage:1", action: "start_lane", projectId: "proj:2" },
    });

    await vi.waitFor(() => expect(buttonByLabel("Add to Todo")!.disabled).toBe(false));
    await act(async () => buttonByLabel("Add to Todo")!.click());
    expect(mocks.actOnTriage).toHaveBeenLastCalledWith({
      environmentId: ENV,
      input: { itemId: "triage:1", action: "add_todo", projectId: "proj:2" },
    });
  });

  it("shows Done for closed deliveries and Archived for archived items in the closed section", () => {
    const now = "2099-01-01T00:00:00.000Z";
    const baseItem = {
      projectId: ProjectId.make("proj:1"),
      description: "",
      specRevision: 1,
      version: 1,
      priority: "P2",
      createdAt: now,
      updatedAt: now,
      executionCount: 0,
      activeExecutionCount: 0,
    };
    mocks.overview = { ...overview, inboxItems: [] };
    mocks.workItems = [
      {
        ...baseItem,
        id: "legacy-closed",
        title: "Legacy closed delivery",
        status: "todo",
        archived: false,
        issue: {
          provider: "meituan",
          repository: "123",
          id: "7",
          url: "https://example.com/7",
        },
        deliverySummary: {
          revision: 1,
          progress: "delivery_complete",
          mergedPullRequests: 1,
          requiredPullRequests: 1,
          releasedServices: 1,
          changedServices: 1,
          synced: true,
          error: null,
        },
      },
      {
        ...baseItem,
        id: "archived-active",
        title: "Archived active delivery",
        status: "in_progress",
        archived: true,
        issue: {
          provider: "github",
          repository: "acme/app",
          id: "9",
          url: "https://example.com/9",
        },
        deliverySummary: {
          revision: 1,
          progress: "awaiting_merge",
          mergedPullRequests: 0,
          requiredPullRequests: 1,
          releasedServices: 0,
          changedServices: 0,
          synced: false,
          error: null,
        },
      },
    ];
    renderScreen();

    act(() => buttonByLabel("Ledger")!.click());
    const closedToggle = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent?.includes("Closed & archived"),
    );
    expect(closedToggle).toBeDefined();
    act(() => closedToggle!.click());

    expect(container.textContent).toContain("Legacy closed delivery");
    expect(container.textContent).toContain("Archived active delivery");
    expect(container.textContent).toContain("Done");
    expect(container.textContent).toContain("Archived");
    expect(container.textContent).not.toContain("To do");
    expect(container.textContent).not.toContain("In progress");
  });

  it("offers only business projects in the Todo picker", () => {
    mocks.overview = { ...overview, inboxItems: [] };
    mocks.projects = [
      {
        environmentId: ENV,
        id: ProjectId.make("proj:1"),
        title: "Business A",
        workspaceRoot: "/work/business-a",
        isScratch: false,
        archivedAt: null,
      },
      {
        environmentId: ENV,
        id: ProjectId.make("proj:2"),
        title: "Business B",
        workspaceRoot: "/work/business-b",
        isScratch: false,
        archivedAt: null,
      },
      {
        environmentId: ENV,
        id: ProjectId.make("proj:bot"),
        title: "Bot workspace",
        workspaceRoot: "/work/bot",
        isScratch: false,
        archivedAt: null,
      },
    ];
    renderScreen();

    act(() => buttonByLabel("Ledger")!.click());

    expect(container.textContent).toContain("Business A");
    expect(container.textContent).toContain("Business B");
    expect(container.textContent).not.toContain("Bot workspace");
  });
});

it("paints lane summary rows by derived lane state instead of a default green dot", () => {
  const lane = (input: {
    readonly id: string;
    readonly title: string;
    readonly laneStatus?: string | null;
    readonly targetStatus?: string;
    readonly targetHasPendingApprovals?: boolean;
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
  });
  mocks.overview = {
    ...overview,
    inboxItems: [],
    lanes: [
      lane({ id: "idle", title: "Idle lane" }),
      lane({ id: "running", title: "Running lane", targetStatus: "running" }),
      lane({
        id: "attention",
        title: "Attention lane",
        targetHasPendingApprovals: true,
      }),
      lane({ id: "failed", title: "Failed lane", targetStatus: "failed" }),
    ],
  };
  renderScreen();

  act(() => buttonByLabel("Lanes")!.click());

  const dots = [...container.querySelectorAll<HTMLElement>("div")].filter(
    (element) => element.className.includes("size-2") && element.className.includes("rounded-full"),
  );
  expect(dots).toHaveLength(4);
  expect(dots[0]?.className).toContain("bg-foreground-muted/50");
  expect(dots[1]?.className).toContain("bg-adaptive-emerald-600-400");
  expect(dots[2]?.className).toContain("bg-warning-foreground");
  expect(dots[3]?.className).toContain("bg-danger-foreground");
});

it("labels a failed lane on a completed target as a muted lane error instead of a failed task", () => {
  mocks.overview = {
    ...overview,
    inboxItems: [],
    lanes: [
      {
        targetThreadId: ThreadId.make("thread:completed"),
        laneThreadId: ThreadId.make("bot:lane:thread:completed"),
        targetTitle: "Completed lane",
        laneStatus: "failed",
        laneExists: true,
        bypassedEventCount: 0,
        escalatedEventCount: 0,
        lastEventAt: null,
        lastEventSummary: null,
        lanePath: null,
        targetStatus: "completed",
      },
    ],
  };
  renderScreen();

  act(() => buttonByLabel("Lanes")!.click());

  expect(container.textContent).not.toContain("1 task failed");
  expect(container.textContent).toContain("Lane error");
  const dots = [...container.querySelectorAll<HTMLElement>("div")].filter(
    (element) => element.className.includes("size-2") && element.className.includes("rounded-full"),
  );
  expect(dots).toHaveLength(1);
  expect(dots[0]?.className).toContain("bg-foreground-muted/50");
  expect(dots[0]?.className).not.toContain("bg-danger-foreground");
});

it("converges a stale failed lane overview against live completed shells", () => {
  mocks.threadShells = [
    {
      environmentId: ENV,
      id: ThreadId.make("thread:stale"),
      title: "Stale lane",
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      source: { status: "completed", pendingBackgroundTasks: [] },
    },
    {
      environmentId: ENV,
      id: ThreadId.make("bot:lane:thread:stale"),
      title: "Lane: Stale lane",
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      source: { status: "completed", pendingBackgroundTasks: [] },
    },
  ];
  mocks.overview = {
    ...overview,
    inboxItems: [],
    lanes: [
      {
        targetThreadId: ThreadId.make("thread:stale"),
        laneThreadId: ThreadId.make("bot:lane:thread:stale"),
        targetTitle: "Stale lane",
        laneStatus: "failed",
        laneExists: true,
        bypassedEventCount: 0,
        escalatedEventCount: 0,
        lastEventAt: null,
        lastEventSummary: null,
        lanePath: null,
        targetStatus: "failed",
      },
    ],
  };
  renderScreen();

  act(() => buttonByLabel("Lanes")!.click());

  expect(container.textContent).not.toContain("Lane error");
  const dots = [...container.querySelectorAll<HTMLElement>("div")].filter(
    (element) => element.className.includes("size-2") && element.className.includes("rounded-full"),
  );
  expect(dots).toHaveLength(1);
  expect(dots[0]?.className).toContain("bg-foreground-muted/50");
  expect(dots[0]?.className).not.toContain("bg-danger-foreground");
});

const WORK_ITEM_ID = WorkItemId.make("wi:1");
const MCM_THREAD = ThreadId.make("thread:mcm");

const deliveryInboxItem = (input?: { readonly activeMcmThreadId?: ThreadId }) => ({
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

function deliverySummaryItem(input?: {
  readonly id: string;
  readonly activeMcmThreadId?: ThreadId;
  readonly status?: string;
}) {
  const now = "2099-01-01T00:00:00.000Z";
  return {
    id: WorkItemId.make(input?.id ?? "wi-ledger"),
    projectId: ProjectId.make("proj:1"),
    title: "ONES ledger delivery",
    description: "",
    constraints: [],
    acceptanceCriteria: [],
    specRevision: 1,
    version: 1,
    status: input?.status ?? "in_progress",
    priority: "P2",
    archived: false,
    sources: [],
    executions: [],
    submission: null,
    acceptedAt: null,
    createdAt: now,
    updatedAt: now,
    issue: {
      provider: "meituan",
      repository: "123",
      id: "42",
      url: "https://ones.example/42",
    },
    deliverySummary: {
      revision: 1,
      progress: "awaiting_plan",
      mergedPullRequests: 1,
      requiredPullRequests: 1,
      releasedServices: 0,
      changedServices: 1,
      synced: false,
      error: null,
      ...(input?.activeMcmThreadId === undefined
        ? {}
        : { activeMcmThreadId: input.activeMcmThreadId }),
    },
  };
}

describe("BotSupervisionScreen delivery release actions", () => {
  it("creates an MCM plan from the inbox card and opens its thread", async () => {
    mocks.overview = { ...overview, inboxItems: [deliveryInboxItem()] };
    renderScreen();

    await act(async () => buttonByLabel("Create MCM")!.click());

    expect(mocks.createMcmPlan).toHaveBeenCalledWith({
      environmentId: ENV,
      input: { id: WORK_ITEM_ID },
    });
    expect(mocks.onOpenThread).toHaveBeenCalledWith(MCM_THREAD);
  });

  it("opens the active MCM session from the inbox card", async () => {
    mocks.overview = {
      ...overview,
      inboxItems: [deliveryInboxItem({ activeMcmThreadId: MCM_THREAD })],
    };
    renderScreen();

    expect(buttonByLabel("Create MCM")).toBeUndefined();
    await act(async () => buttonByLabel("Open MCM session")!.click());

    expect(mocks.createMcmPlan).not.toHaveBeenCalled();
    expect(mocks.onOpenThread).toHaveBeenCalledWith(MCM_THREAD);
  });

  it("skips release and refreshes the delivery from the inbox card", async () => {
    mocks.overview = { ...overview, inboxItems: [deliveryInboxItem()] };
    renderScreen();

    await act(async () => buttonByLabel("Skip release & finish")!.click());
    await vi.waitFor(() => expect(mocks.refreshDelivery).toHaveBeenCalledTimes(1));

    expect(mocks.mutateWorkItem).toHaveBeenCalledWith({
      environmentId: ENV,
      input: expect.objectContaining({
        type: "skip_release",
        id: WORK_ITEM_ID,
        expectedVersion: 1,
        scopeRevision: 1,
      }),
    });
    expect(mocks.refreshDelivery).toHaveBeenCalledWith({
      environmentId: ENV,
      input: { id: WORK_ITEM_ID },
    });
  });

  it("creates an MCM plan and skips release from the ledger", async () => {
    mocks.overview = { ...overview, inboxItems: [] };
    mocks.workItems = [deliverySummaryItem({ id: "wi-ledger" })];
    renderScreen();
    act(() => buttonByLabel("Ledger")!.click());

    expect(buttonByLabel("Skip release & finish")).not.toBeUndefined();
    await act(async () => buttonByLabel("Create MCM")!.click());
    expect(mocks.createMcmPlan).toHaveBeenCalledWith({
      environmentId: ENV,
      input: { id: WorkItemId.make("wi-ledger") },
    });
    expect(mocks.onOpenThread).toHaveBeenCalledWith(MCM_THREAD);

    await vi.waitFor(() => expect(buttonByLabel("Create MCM")!.disabled).toBe(false));
    await act(async () => buttonByLabel("Skip release & finish")!.click());
    await vi.waitFor(() => expect(mocks.refreshDelivery).toHaveBeenCalledTimes(1));
    expect(mocks.mutateWorkItem).toHaveBeenCalledWith({
      environmentId: ENV,
      input: expect.objectContaining({
        type: "skip_release",
        id: WorkItemId.make("wi-ledger"),
        expectedVersion: 1,
        scopeRevision: 1,
      }),
    });
  });

  it("opens an active MCM session from the ledger", async () => {
    mocks.overview = { ...overview, inboxItems: [] };
    mocks.workItems = [deliverySummaryItem({ id: "wi-ledger", activeMcmThreadId: MCM_THREAD })];
    renderScreen();
    act(() => buttonByLabel("Ledger")!.click());

    expect(buttonByLabel("Create MCM")).toBeUndefined();
    await act(async () => buttonByLabel("Open MCM session")!.click());
    expect(mocks.createMcmPlan).not.toHaveBeenCalled();
    expect(mocks.onOpenThread).toHaveBeenCalledWith(MCM_THREAD);
  });

  it("hides ledger release actions for a completed delivery", async () => {
    mocks.overview = { ...overview, inboxItems: [] };
    mocks.workItems = [
      deliverySummaryItem({
        id: "wi-ledger-done",
        status: "done",
        activeMcmThreadId: MCM_THREAD,
      }),
    ];
    renderScreen();
    act(() => buttonByLabel("Ledger")!.click());

    expect(buttonByLabel("Open MCM session")).toBeUndefined();
    expect(buttonByLabel("Create MCM")).toBeUndefined();
    expect(buttonByLabel("Skip release & finish")).toBeUndefined();
  });

  it("disables ledger release actions while a refresh is in flight", async () => {
    let resolveRefresh!: (value: unknown) => void;
    mocks.refreshDelivery.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRefresh = resolve;
        }),
    );
    mocks.overview = { ...overview, inboxItems: [] };
    mocks.workItems = [
      deliverySummaryItem({ id: "wi-ledger-busy", activeMcmThreadId: MCM_THREAD }),
    ];
    renderScreen();
    act(() => buttonByLabel("Ledger")!.click());

    await act(async () => buttonByLabel("Refresh")!.click());
    expect(buttonByLabel("Refresh")!.disabled).toBe(true);
    expect(buttonByLabel("Open MCM session")!.disabled).toBe(true);
    expect(buttonByLabel("Skip release & finish")!.disabled).toBe(true);
    await act(async () =>
      resolveRefresh({ _tag: "Success", value: { item: { delivery: { syncError: null } } } }),
    );
  });
});

describe("BotSupervisionScreen query states", () => {
  it("shows a loading state instead of an empty Router inbox while the overview is pending", () => {
    mocks.overview = null;
    mocks.overviewPending = true;
    renderScreen();

    expect(container.textContent).toContain("Loading…");
    expect(container.textContent).not.toContain("Nothing needs your attention.");
  });

  it("shows the overview error with a working Retry instead of a fake empty state", () => {
    mocks.overview = null;
    mocks.overviewError = "Overview failed";
    renderScreen();

    expect(container.textContent).toContain("Overview failed");
    expect(container.textContent).not.toContain("Nothing needs your attention.");
    act(() => buttonByLabel("Retry")!.click());
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });

  it("does not show a fake empty Lanes tab while the overview is pending", () => {
    mocks.overview = null;
    mocks.overviewPending = true;
    renderScreen();

    act(() => buttonByLabel("Lanes")!.click());

    expect(container.textContent).toContain("Loading…");
    expect(container.textContent).not.toContain("No active lanes.");
  });

  it("shows a loading state and error retry for the Watchdog tab", () => {
    mocks.watchdogPending = true;
    renderScreen();
    act(() => buttonByLabel("Watchdog")!.click());
    expect(container.textContent).toContain("Loading…");
    expect(container.textContent).not.toContain("No supervised threads yet.");

    mocks.watchdogPending = false;
    mocks.watchdogError = "Watchdog failed";
    renderScreen();
    expect(container.textContent).toContain("Watchdog failed");
    act(() => buttonByLabel("Retry")!.click());
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });

  it("shows a loading state and error retry for the Ledger tab", () => {
    mocks.workItemsData = null;
    mocks.workItemsPending = true;
    renderScreen();
    act(() => buttonByLabel("Ledger")!.click());
    expect(container.textContent).toContain("Loading…");
    expect(container.textContent).not.toContain("No active deliveries.");

    mocks.workItemsPending = false;
    mocks.workItemsError = "Ledger failed";
    renderScreen();
    expect(container.textContent).toContain("Ledger failed");
    act(() => buttonByLabel("Retry")!.click());
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });

  it("refreshes the active tab from pull-to-refresh", () => {
    renderScreen();
    act(() =>
      container.querySelector<HTMLButtonElement>('[data-testid="refresh-control"]')!.click(),
    );
    expect(mocks.refresh).toHaveBeenCalledTimes(1);

    mocks.refresh.mockClear();
    act(() => buttonByLabel("Ledger")!.click());
    act(() =>
      container.querySelector<HTMLButtonElement>('[data-testid="refresh-control"]')!.click(),
    );
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });
});
