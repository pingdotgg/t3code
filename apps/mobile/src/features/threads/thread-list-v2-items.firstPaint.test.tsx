import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_SIDEBAR_ROW_LAYOUT } from "@t3tools/client-runtime/thread-row-layout";
import { act, useEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  rowPressableMounts: 0,
  rowPressableUnmounts: 0,
  faviconMounts: 0,
  faviconUnmounts: 0,
  lastSwipeableProps: null as { readonly dormant?: boolean; readonly enabled?: boolean } | null,
  lastMenuActions: [] as ReadonlyArray<unknown>,
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios", select: (opts: { readonly ios?: unknown }) => opts.ios },
  Pressable: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: vi.fn() }),
}));
vi.mock("../../components/ui/RowPressable", () => ({
  RowPressable: ({ children }: { children?: ReactNode }) => {
    useEffect(() => {
      harness.rowPressableMounts += 1;
      return () => {
        harness.rowPressableUnmounts += 1;
      };
    }, []);
    return <div data-testid="row-pressable">{children}</div>;
  },
}));
vi.mock("../../components/ProjectFavicon", () => ({
  ProjectFavicon: () => {
    useEffect(() => {
      harness.faviconMounts += 1;
      return () => {
        harness.faviconUnmounts += 1;
      };
    }, []);
    return <span data-testid="project-favicon" />;
  },
}));
vi.mock("../../components/ui/Menu", () => ({
  Menu: (props: { readonly actions: ReadonlyArray<unknown>; readonly children?: ReactNode }) => {
    harness.lastMenuActions = props.actions;
    return <div data-testid="menu">{props.children}</div>;
  },
}));
vi.mock("../home/thread-swipe-actions", () => ({
  ThreadSwipeable: (props: {
    readonly dormant?: boolean;
    readonly enabled?: boolean;
    readonly children: (close: () => void) => ReactNode;
  }) => {
    harness.lastSwipeableProps = { dormant: props.dormant, enabled: props.enabled };
    return <div data-testid="swipeable">{props.children(() => undefined)}</div>;
  },
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/EnvironmentMachineSymbol", () => ({
  EnvironmentMachineSymbol: () => null,
}));
vi.mock("../../components/ProviderIcon", () => ({
  ProviderIcon: () => null,
  ProviderInstanceIcon: () => null,
  providerInstanceNameLabel: () => null,
}));
vi.mock("../../lib/useUniwindTheme", () => ({
  useUniwindTheme: () => ({}),
}));
vi.mock("./thread-list-v2-row-appearance", () => ({
  THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME: "",
  THREAD_LIST_V2_ROW_DIVIDERS: false,
  selectedThreadRowColors: {
    foregroundClassName: "",
    mutedForegroundClassName: "",
    iconTintClassName: "",
    mutedIconTintClassName: "",
  },
  getThreadListV2NewBranchMenuTitle: () => "New branch",
  getThreadListV2RowAppearance: () => ({
    className: "",
    interactionClassName: "",
    interactionOpacity: 1,
    cardStyle: {},
    style: {},
    swipeBackgroundColor: "#000",
    swipeContainerStyle: {},
    foregroundClassName: "",
    mutedForegroundClassName: "",
    tertiaryForegroundClassName: "",
    mutedIconTintClassName: "",
    tertiaryIconTintClassName: "",
    providerIconSurfaceColor: undefined,
  }),
}));
vi.mock("../settings/appearance/useScaledTextRole", () => ({
  useScaledTextRole: () => ({ fontSize: 15, lineHeight: 20 }),
}));
vi.mock("../../state/use-thread-pr", () => ({ useThreadPr: () => null }));
vi.mock("./ThreadHostPressureIcon", () => ({
  ThreadHostPressureIcon: () => null,
  showThreadHostPressureNote: vi.fn(),
  useThreadHostPressureNote: () => null,
}));
vi.mock("./CustomSnoozeSheet", () => ({ CustomSnoozeSheet: () => null }));
vi.mock("../../state/threads", async () => {
  const { Atom } = await import("effect/reactivity");
  const emptySet = Atom.make(new Set<string>());
  return {
    threadEnvironment: {
      pendingSyncAtom: () => emptySet,
      markUnread: {},
      visit: {},
    },
  };
});
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => vi.fn(),
}));
vi.mock("../../lib/clock", () => ({
  useNowAfter: () => Date.parse("2026-10-01T01:00:00.000Z"),
}));
vi.mock("./use-visible-second-clock", () => ({
  useVisibleSecondClock: () => Date.parse("2026-10-01T01:00:00.000Z"),
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../lib/copyTextWithHaptic", () => ({ copyTextWithHaptic: vi.fn() }));
vi.mock("../../lib/copyThreadReference", () => ({ copyThreadReference: vi.fn(async () => true) }));
vi.mock("./turnThreadIntoProject", () => ({
  canTurnThreadIntoProject: () => false,
  turnThreadIntoProject: vi.fn(),
}));
vi.mock("./useThreadWorkspace", () => ({
  useCanMoveThreadWorkspace: () => false,
}));
vi.mock("./use-new-task-project-defaults", () => ({
  useNewTaskProjectDefaults: () => ({
    isScratch: false,
    defaultWorkspaceMode: "worktree",
    defaultWorkspaceModeSettled: true,
  }),
}));
vi.mock("../../state/queries", () => ({
  useBranches: () => ({ data: null }),
}));
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: { set: vi.fn(), get: vi.fn() },
}));
vi.mock("../../state/thread-order", () => ({
  threadArrangementOpenAtom: {},
}));
vi.mock("./queued-message-icon", () => ({
  QueuedMessageIcon: () => null,
}));
vi.mock("./thread-search-match", () => ({
  ThreadSearchMatchExcerpt: () => null,
}));

import { HomeFirstPaintReadyContext } from "../home/home-first-paint-gate";
import { ThreadListV2Row } from "./thread-list-v2-items";

it("keeps RowPressable and ProjectFavicon mounted across firstPaintReady flip without remounting", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const envId = EnvironmentId.make("env-1");
  const projectId = ProjectId.make("proj-1");
  const providerInstanceId = ProviderInstanceId.make("codex");
  const project: EnvironmentProject = {
    environmentId: envId,
    id: projectId,
    title: "T3 Code",
    workspaceRoot: "/repo",
    repositoryIdentity: null,
    defaultModelSelection: null,
    defaultThreadEnvMode: "worktree",
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
  };
  const threadId = ThreadId.make("thread-1");
  const thread: EnvironmentThreadShell = {
    environmentId: envId,
    id: threadId,
    projectId,
    title: "Fix launch splash",
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "main",
    worktreePath: null,
    lineage: {
      rootThreadId: threadId,
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    linkOrigin: null,
    delegatedFrom: null,
    handoff: null,
    workflowRun: null,
    activeProviderThreadId: null,
    latestRun: null,
    runtime: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [providerInstanceId],
    goal: null,
    itemCount: 1,
    visibleItemCount: 1,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T01:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    unsettledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    pullRequests: [],
    deletedAt: null,
    source: {} as EnvironmentThreadShell["source"],
  };

  const rowProps = {
    thread,
    variant: "card" as const,
    wokeAt: null,
    timeLabel: "1m",
    snoozePresetMinute: undefined,
    resolvedSnoozePresets: undefined,
    project,
    projectIconFallbacks: undefined,
    providers: undefined,
    providerInstance: null,
    environmentLabel: null,
    rowLayout: DEFAULT_SIDEBAR_ROW_LAYOUT,
    onSelectThread: vi.fn(),
    onOpenThreadPullRequests: vi.fn(),
    onDeleteThread: vi.fn(),
    onNewThreadOnBranch: vi.fn(),
    onRenameThread: vi.fn(),
    onRegenerateThreadTitle: vi.fn(),
    onSettleThread: vi.fn(async () => true),
    onSnoozeThread: vi.fn(),
    onUnsnoozeThread: vi.fn(),
    onUnsettleThread: vi.fn(),
    onArchiveThread: vi.fn(),
    onPinThread: vi.fn(),
    onUnpinThread: vi.fn(),
    onSetThreadAutoSettle: vi.fn(),
    settlementSupported: true,
    snoozeSupported: true,
    snoozePresets: undefined,
    pinningSupported: true,
    autoSettleOptOutSupported: true,
    titleRegenerationSupported: true,
    canOperateThread: true,
    triageOnly: false,
    canShareWithGuest: false,
    canMoveThreads: false,
    onSwipeableWillOpen: vi.fn(),
    onSwipeableClose: vi.fn(),
  };

  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <HomeFirstPaintReadyContext value={false}>
          <ThreadListV2Row {...rowProps} />
        </HomeFirstPaintReadyContext>,
      ),
    );
    expect(harness.rowPressableMounts).toBe(1);
    expect(harness.rowPressableUnmounts).toBe(0);
    expect(harness.faviconMounts).toBe(1);
    expect(harness.faviconUnmounts).toBe(0);
    expect(harness.lastSwipeableProps).toEqual({ dormant: true, enabled: false });
    expect(harness.lastMenuActions).toEqual([]);

    await act(async () =>
      root.render(
        <HomeFirstPaintReadyContext value={true}>
          <ThreadListV2Row {...rowProps} />
        </HomeFirstPaintReadyContext>,
      ),
    );
    // Flipping firstPaintReady must activate swipe/menu in place without remounting row children.
    expect(harness.rowPressableMounts).toBe(1);
    expect(harness.rowPressableUnmounts).toBe(0);
    expect(harness.faviconMounts).toBe(1);
    expect(harness.faviconUnmounts).toBe(0);
    expect(harness.lastSwipeableProps).toEqual({ dormant: false, enabled: true });
    expect(harness.lastMenuActions.length).toBeGreaterThan(0);
  } finally {
    await act(async () => root.unmount());
  }
});
