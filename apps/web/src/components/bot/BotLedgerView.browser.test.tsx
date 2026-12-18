import { EnvironmentId, ProjectId, ThreadId, WorkItemId } from "@t3tools/contracts";
import type * as React from "react";
import { expect, it, vi } from "vite-plus/test";

const ENV = EnvironmentId.make("env:local");
const OTHER_ENV = EnvironmentId.make("env:remote");
const PROJECT = ProjectId.make("proj:1");
const WORK_ITEM_ID = WorkItemId.make("wi-ones-plan");
const MCM_THREAD = ThreadId.make("thread:mcm");

const queryState = vi.hoisted(() => ({
  isPending: true,
  items: null as ReadonlyArray<unknown> | null,
  error: null as string | null,
  refresh: vi.fn(),
  meituanEnabled: false,
  permissions: {
    canCreate: false,
    canRefreshDelivery: false,
    canCreateMcm: false,
    canSkipRelease: false,
  },
  commands: {} as Record<string, ReturnType<typeof vi.fn>>,
  navigate: vi.fn() as ReturnType<typeof vi.fn>,
}));

const noop = () => {};
const success = async () => ({
  _tag: "Success" as const,
  value: { item: { delivery: { syncError: null } } },
});

vi.mock(import("@tanstack/react-router"), async (importOriginal) => ({
  ...(await importOriginal()),
  useNavigate: (() => queryState.navigate) as never,
}));
// The permission/config atoms resolve through the app registry, which this test does not build.
vi.mock(import("@effect/atom-react"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomValue: ((atom: { readonly kind?: string } | null | undefined) => {
    if (atom?.kind === "createMcm") return queryState.permissions.canCreateMcm;
    if (atom?.kind === "skipRelease") return queryState.permissions.canSkipRelease;
    if (atom?.kind === "refreshDelivery") return queryState.permissions.canRefreshDelivery;
    if (atom?.kind === "mutateWorkItem") return queryState.permissions.canCreate;
    if (atom?.kind === "settings")
      return {
        meituanIntegrationEnabled: queryState.meituanEnabled,
        meituanRequirementsEnabled: true,
      };
    return false;
  }) as never,
}));
vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useProjects: (() => []) as never,
  useQuietThreadShells: (() => []) as never,
  useServerConfigs: (() => new Map()) as never,
}));
vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useConnectedEnvironmentIds: (() => [ENV, OTHER_ENV]) as never,
  useEnvironments: (() => ({ environments: [] })) as never,
}));
vi.mock(import("../../state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  // Cold start: the ledger has no loaded items yet, which used to hand the deep-link effect a new
  // empty array on every render.
  useEnvironmentQuery: ((atom: { readonly kind?: string } | null) => ({
    data:
      atom?.kind === "workItems" && queryState.items !== null ? { items: queryState.items } : null,
    isPending: queryState.isPending,
    error: queryState.error,
    refresh: queryState.refresh,
  })) as never,
}));
vi.mock(import("../../state/server"), async (importOriginal) => ({
  ...(await importOriginal()),
  primaryServerKeybindingsAtom: {} as never,
  serverEnvironment: {
    workItemsLive: () => ({ kind: "workItems" }),
    mutateWorkItem: {
      kind: "mutateWorkItem",
      permissionAtom: (_environmentId: unknown, input?: { readonly type?: string }) =>
        input?.type === "skip_release" ? { kind: "skipRelease" } : { kind: "mutateWorkItem" },
    },
    refreshWorkItemDelivery: {
      kind: "refreshDelivery",
      permissionAtom: () => ({ kind: "refreshDelivery" }),
    },
    createWorkItemMcmPlan: {
      kind: "createMcm",
      permissionAtom: () => ({ kind: "createMcm" }),
    },
    configValueAtom: () => ({}),
    settingsValueAtom: () => ({ kind: "settings" }),
  } as never,
}));
vi.mock(import("../../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: ((command: { readonly kind?: string }) =>
    queryState.commands[command.kind ?? ""] ?? (() => success())) as never,
}));
vi.mock(import("../../hooks/useMediaQuery"), async (importOriginal) => ({
  ...(await importOriginal()),
  useMediaQuery: (() => false) as never,
}));
vi.mock(import("../../panelAnimations"), async (importOriginal) => ({
  ...(await importOriginal()),
  usePanelAnimationSettings: (() => ({ active: false, durationMs: 0 })) as never,
  usePanelPresence: ((open: boolean, value: unknown) => ({ present: open, value })) as never,
}));
// The tab shell and detail panels are covered elsewhere; these cases assert which surface the
// ledger's deep links open and close.
vi.mock(import("../RightPanelTabs"), () => ({
  RightPanelTabs: ({ children }: { readonly children?: React.ReactNode }) => (
    <div data-testid="right-panel">{children}</div>
  ),
}));
vi.mock(import("../requirements/RequirementBoardActions"), () => ({
  RequirementCreateMenu: () => <div />,
}));
vi.mock(import("../requirements/IssueCreateDialog"), () => ({
  IssueCreateDialog: () => <div />,
  TrackerCreateDialog: () => <div />,
}));
vi.mock(import("../requirements/IssueDetailPanel"), () => ({
  IssueDetailPanel: () => <div />,
}));
vi.mock(import("../issue/IssueDetailPanel"), () => ({
  IssueDetailPanel: () => <div />,
}));
vi.mock(import("../work-items/WorkItemsPage"), () => ({
  WorkItemDetailPanel: () => <div />,
}));
vi.mock(import("../issue/IssuesPage"), () => ({
  TrackerIssuesView: () => <div />,
}));
vi.mock(import("../pullRequest/PullRequestDetailPanel"), () => ({
  PullRequestDetailPanel: () => <div />,
}));
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import {
  REQUIREMENTS_PANEL_REF,
  selectActiveRightPanelSurface,
  useRightPanelStore,
} from "../../rightPanelStore";
import type { BotSearch } from "../../routes/_chat.bot";
import { BotLedgerView } from "./BotLedgerView";

function renderLedger(search: BotSearch) {
  return render(
    <BotLedgerView environmentId={ENV} search={search} updateSearch={noop} onBack={noop} />,
  );
}

function resetLedgerState(items?: ReadonlyArray<unknown>) {
  queryState.isPending = items === undefined;
  queryState.items = items ?? null;
  queryState.error = null;
  queryState.refresh.mockClear();
  queryState.meituanEnabled = false;
  queryState.permissions = {
    canCreate: false,
    canRefreshDelivery: false,
    canCreateMcm: false,
    canSkipRelease: false,
  };
  queryState.commands = {};
  queryState.navigate.mockClear();
  useRightPanelStore.setState({
    byThreadKey: {},
    threadPanelVisibilityByThreadKey: {},
    terminalObservationsByThreadKey: {},
    userActionRevisionByThreadKey: {},
    closeRevisionByThreadKey: {},
  });
}

it("opens a work item deep link without looping while the ledger is still loading", async () => {
  resetLedgerState();
  await using _screen = await renderLedger({ workItemId: WorkItemId.make("wi-ones-active") });

  expect(
    selectActiveRightPanelSurface(
      useRightPanelStore.getState().byThreadKey,
      REQUIREMENTS_PANEL_REF,
    ),
  ).toMatchObject({ kind: "work-item", workItemId: "wi-ones-active" });
});

it("shows loading and error states instead of an empty ledger", async () => {
  resetLedgerState();
  const screen = await renderLedger({});
  try {
    expect(screen.container.textContent).toContain("Loading ledger");
    expect(screen.container.textContent).not.toContain("No active deliveries.");
  } finally {
    await screen.unmount();
    screen.container.remove();
  }

  resetLedgerState();
  queryState.isPending = false;
  queryState.error = "Temporary network error";
  await using errorScreen = await renderLedger({});
  expect(errorScreen.container.textContent).toContain("Temporary network error");
  expect(errorScreen.container.textContent).not.toContain("No active deliveries.");
  await userEvent.click(page.getByRole("button", { name: "Retry" }));
  expect(queryState.refresh).toHaveBeenCalledTimes(1);
});

it("closes a stale drawer when an issue URL resolves to nothing", async () => {
  resetLedgerState();
  queryState.isPending = false;
  useRightPanelStore.getState().openWorkItem(REQUIREMENTS_PANEL_REF, {
    environmentId: ENV,
    workItemId: "stale-item",
  });

  await using _screen = await renderLedger({ issueUrl: "https://example.com/not-an-issue" });

  expect(
    selectActiveRightPanelSurface(
      useRightPanelStore.getState().byThreadKey,
      REQUIREMENTS_PANEL_REF,
    ),
  ).toBeNull();
});

it("closes a stale drawer left by an unscoped Linear issue link", async () => {
  resetLedgerState();
  useRightPanelStore.getState().openWorkItem(REQUIREMENTS_PANEL_REF, {
    environmentId: ENV,
    workItemId: "stale-item",
  });

  await using _screen = await renderLedger({
    issueId: "ABC-1",
    issueProjectId: PROJECT,
    issueProvider: "linear",
  });

  expect(
    selectActiveRightPanelSurface(
      useRightPanelStore.getState().byThreadKey,
      REQUIREMENTS_PANEL_REF,
    ),
  ).toBeNull();
});

it("opens a cross-environment issue URL as an issue instead of borrowing this ledger's items", async () => {
  resetLedgerState();
  await using _screen = await renderLedger({
    issueUrl: "https://github.com/acme/repo/issues/17",
    issueProjectId: PROJECT,
    detailEnvironmentId: OTHER_ENV,
  });

  expect(
    selectActiveRightPanelSurface(
      useRightPanelStore.getState().byThreadKey,
      REQUIREMENTS_PANEL_REF,
    ),
  ).toMatchObject({ kind: "issue", environmentId: OTHER_ENV, key: "17" });
});

it("shows Done for closed deliveries and Archived for archived items in the closed section", async () => {
  const now = "2099-01-01T00:00:00.000Z";
  const baseItem = {
    projectId: PROJECT,
    description: "",
    specRevision: 1,
    version: 1,
    priority: "P2",
    createdAt: now,
    updatedAt: now,
    executionCount: 0,
    activeExecutionCount: 0,
  };
  resetLedgerState([
    {
      ...baseItem,
      id: WorkItemId.make("legacy-closed"),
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
      id: WorkItemId.make("archived-active"),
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
  ]);
  const screen = await renderLedger({});
  try {
    await userEvent.click(page.getByRole("button", { name: /Closed & archived/ }));
    const rowText = (title: string) =>
      [...screen.container.querySelectorAll("button")].find((button) =>
        button.textContent?.includes(title),
      )?.textContent ?? "";
    expect(rowText("Legacy closed delivery")).toContain("Legacy closed delivery");
    expect(rowText("Legacy closed delivery")).toContain("Done");
    expect(rowText("Legacy closed delivery")).not.toContain("To do");
    expect(rowText("Archived active delivery")).toContain("Archived active delivery");
    expect(rowText("Archived active delivery")).toContain("Archived");
    expect(rowText("Archived active delivery")).not.toContain("In progress");
  } finally {
    await screen.unmount();
    screen.container.remove();
  }
});

it("reopens an archived todo from the Closed & archived section", async () => {
  const now = "2099-01-01T00:00:00.000Z";
  resetLedgerState([
    {
      id: WorkItemId.make("archived-todo"),
      projectId: PROJECT,
      title: "Archived todo",
      description: "",
      specRevision: 1,
      version: 3,
      status: "todo",
      priority: "P2",
      archived: true,
      createdAt: now,
      updatedAt: now,
      executionCount: 0,
      activeExecutionCount: 0,
    },
  ]);
  queryState.permissions.canCreate = true;
  queryState.commands.mutateWorkItem = vi.fn(async () => ({
    _tag: "Success" as const,
    value: { item: {} },
  }));
  await using _screen = await renderLedger({});

  await userEvent.click(page.getByRole("button", { name: /Closed & archived/ }));
  await userEvent.click(page.getByRole("button", { name: "Reopen" }));
  expect(queryState.commands.mutateWorkItem).toHaveBeenCalledWith({
    environmentId: ENV,
    input: expect.objectContaining({
      type: "archive",
      id: "archived-todo",
      expectedVersion: 3,
      archived: false,
    }),
  });
  expect(queryState.refresh).toHaveBeenCalledTimes(1);
});

function deliveryItem(input: {
  readonly id: string;
  readonly provider: "meituan" | "github";
  readonly progress: "awaiting_plan" | "awaiting_merge";
  readonly activeMcmThreadId?: ThreadId;
  readonly status?: string;
  readonly changedServices?: number;
}) {
  const now = "2099-01-01T00:00:00.000Z";
  return {
    projectId: PROJECT,
    description: "",
    specRevision: 1,
    version: 1,
    priority: "P2",
    createdAt: now,
    updatedAt: now,
    executionCount: 0,
    activeExecutionCount: 0,
    id: WorkItemId.make(input.id),
    title: `${input.provider} delivery`,
    status: input.status ?? "in_progress",
    archived: false,
    issue: {
      provider: input.provider,
      repository: input.provider === "meituan" ? "123" : "acme/app",
      id: input.id,
      url: `https://example.com/${input.id}`,
    },
    deliverySummary: {
      revision: 1,
      progress: input.progress,
      mergedPullRequests: 1,
      requiredPullRequests: 1,
      releasedServices: 0,
      changedServices: input.changedServices ?? 1,
      synced: false,
      error: null,
      ...(input.activeMcmThreadId === undefined
        ? {}
        : { activeMcmThreadId: input.activeMcmThreadId }),
    },
  };
}

it("offers Create MCM and Skip release for a Meituan delivery awaiting a plan", async () => {
  resetLedgerState([
    deliveryItem({ id: "wi-ones-plan", provider: "meituan", progress: "awaiting_plan" }),
  ]);
  queryState.meituanEnabled = true;
  queryState.permissions = {
    canCreate: true,
    canRefreshDelivery: true,
    canCreateMcm: true,
    canSkipRelease: true,
  };
  await using _screen = await renderLedger({});

  await expect.element(page.getByRole("button", { name: "Create MCM" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Skip release & finish" })).toBeVisible();
  expect(page.getByRole("button", { name: "Open MCM session" }).query()).toBeNull();
});

it("opens the active MCM session instead of creating a second plan", async () => {
  resetLedgerState([
    deliveryItem({
      id: "wi-ones-plan",
      provider: "meituan",
      progress: "awaiting_plan",
      activeMcmThreadId: MCM_THREAD,
    }),
  ]);
  queryState.meituanEnabled = true;
  queryState.permissions = {
    canCreate: true,
    canRefreshDelivery: true,
    canCreateMcm: true,
    canSkipRelease: true,
  };
  await using _screen = await renderLedger({});

  await expect.element(page.getByRole("button", { name: "Open MCM session" })).toBeVisible();
  expect(page.getByRole("button", { name: "Create MCM" }).query()).toBeNull();
  await userEvent.click(page.getByRole("button", { name: "Open MCM session" }));
  expect(queryState.navigate).toHaveBeenCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: ENV, threadId: MCM_THREAD },
  });
});

it("skips release and immediately refreshes the delivery", async () => {
  resetLedgerState([
    deliveryItem({ id: "wi-ones-plan", provider: "meituan", progress: "awaiting_plan" }),
  ]);
  queryState.meituanEnabled = true;
  queryState.permissions = {
    canCreate: true,
    canRefreshDelivery: true,
    canCreateMcm: true,
    canSkipRelease: true,
  };
  const mutate = vi.fn(async () => ({ _tag: "Success" as const, value: {} }));
  const refresh = vi.fn(success);
  queryState.commands = { mutateWorkItem: mutate, refreshDelivery: refresh };
  await using _screen = await renderLedger({});

  await userEvent.click(page.getByRole("button", { name: "Skip release & finish" }));
  await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  expect(mutate).toHaveBeenCalledWith({
    environmentId: ENV,
    input: expect.objectContaining({
      type: "skip_release",
      id: WORK_ITEM_ID,
      expectedVersion: 1,
      scopeRevision: 1,
    }),
  });
  expect(refresh).toHaveBeenCalledWith({ environmentId: ENV, input: { id: WORK_ITEM_ID } });
});

it("omits MCM release actions on completed delivery rows", async () => {
  resetLedgerState([
    deliveryItem({
      id: "wi-ones-done",
      provider: "meituan",
      progress: "awaiting_plan",
      status: "done",
      activeMcmThreadId: MCM_THREAD,
    }),
  ]);
  queryState.meituanEnabled = true;
  queryState.permissions = {
    canCreate: true,
    canRefreshDelivery: true,
    canCreateMcm: true,
    canSkipRelease: true,
  };
  await using _screen = await renderLedger({});

  await expect.element(page.getByText("meituan delivery")).toBeVisible();
  expect(page.getByRole("button", { name: "Create MCM" }).query()).toBeNull();
  expect(page.getByRole("button", { name: "Open MCM session" }).query()).toBeNull();
  expect(page.getByRole("button", { name: "Skip release & finish" }).query()).toBeNull();
});

it("omits MCM release actions on GitHub delivery rows", async () => {
  resetLedgerState([
    deliveryItem({ id: "wi-github", provider: "github", progress: "awaiting_merge" }),
  ]);
  queryState.meituanEnabled = true;
  queryState.permissions = {
    canCreate: true,
    canRefreshDelivery: true,
    canCreateMcm: true,
    canSkipRelease: true,
  };
  await using _screen = await renderLedger({});

  await expect.element(page.getByText("github delivery")).toBeVisible();
  expect(page.getByRole("button", { name: "Create MCM" }).query()).toBeNull();
  expect(page.getByRole("button", { name: "Open MCM session" }).query()).toBeNull();
  expect(page.getByRole("button", { name: "Skip release & finish" }).query()).toBeNull();
});

it("shows PR-only (no MCM) instead of a service count for zero-service Meituan deliveries", async () => {
  resetLedgerState([
    deliveryItem({
      id: "wi-ones-pr-only",
      provider: "meituan",
      progress: "awaiting_merge",
      changedServices: 0,
    }),
  ]);
  queryState.meituanEnabled = true;
  queryState.permissions = {
    canCreate: true,
    canRefreshDelivery: true,
    canCreateMcm: true,
    canSkipRelease: true,
  };
  await using _screen = await renderLedger({});

  await expect.element(page.getByText("PR-only (no MCM)")).toBeVisible();
  expect(page.getByText("Services 0/0").query()).toBeNull();
});
