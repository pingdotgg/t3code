import { EnvironmentId, ProjectId, WorkItemId } from "@t3tools/contracts";
import type * as React from "react";
import { expect, it, vi } from "vite-plus/test";

const ENV = EnvironmentId.make("env:local");
const OTHER_ENV = EnvironmentId.make("env:remote");
const PROJECT = ProjectId.make("proj:1");

const queryState = vi.hoisted(() => ({
  isPending: true,
  items: null as ReadonlyArray<unknown> | null,
}));

const noop = () => {};

vi.mock(import("@tanstack/react-router"), async (importOriginal) => ({
  ...(await importOriginal()),
  useNavigate: () => vi.fn(),
}));
// The permission/config atoms resolve through the app registry, which this test does not build.
vi.mock(import("@effect/atom-react"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomValue: (() => false) as never,
}));
vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useProjects: (() => []) as never,
  useThreadShells: (() => []) as never,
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
    error: null,
    refresh: noop,
  })) as never,
}));
vi.mock(import("../../state/server"), async (importOriginal) => ({
  ...(await importOriginal()),
  primaryServerKeybindingsAtom: {} as never,
  serverEnvironment: {
    workItemsLive: () => ({ kind: "workItems" }),
    mutateWorkItem: { permissionAtom: () => ({}) },
    refreshWorkItemDelivery: { permissionAtom: () => ({}) },
    configValueAtom: () => ({}),
  } as never,
}));
vi.mock(import("../../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: (() => async () => ({ _tag: "Success" })) as never,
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
