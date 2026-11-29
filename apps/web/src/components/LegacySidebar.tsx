// oxlint-disable t3code/no-untranslated-copy -- the fork tree sidebar predates i18n; its copy is translated in a follow-up.
import { useSupportsMultiplePullRequests } from "~/hooks/useSupportsMultiplePullRequests";
import { resolveThreadCurrentPullRequestLink } from "@t3tools/client-runtime/thread-pull-requests";
import { Spinner } from "~/components/ui/spinner";
import {
  AlarmClockIcon,
  ArrowUpDownIcon,
  ChevronRightIcon,
  GitForkIcon,
  CircleCheckIcon,
  EllipsisIcon,
  FolderGit2Icon,
  FolderPlusIcon,
  GitBranchIcon,
  Globe2Icon,
  SearchIcon,
  SquarePenIcon,
  TriangleAlertIcon,
  Undo2Icon,
} from "lucide-react";
import {
  ChangeRequestStatusIcon,
  prStatusIndicator,
  PrStatusTooltipContent,
  ThreadTerminalStatusButton,
  ThreadStatusLabel,
  useLinkedThreadPullRequest,
} from "./ThreadStatusIndicators";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { repositoryLabel } from "@t3tools/client-runtime/state/project-board";
import { repositoryAccent } from "./board/projectBoard.logic";
import { ProjectFavicon } from "./ProjectFavicon";
import {
  ProjectThreadFolderRow,
  ProjectThreadRootDropTarget,
  useProjectThreadFolders,
  useThreadFolderExpansion,
  buildSidebarThreadFolders,
} from "./sidebar/ProjectThreadFolders";
import { useAtomValue } from "@effect/atom-react";
import { canShareWithGuestAtom } from "./chat/guestShareAvailability";
import React, { Fragment, useEffect, useEffectEvent, memo, useRef, useState } from "react";
import { cn } from "~/lib/utils";
import { m } from "~/i18n/messages";
import { useShallow } from "zustand/react/shallow";
import {
  DndContext,
  type DragCancelEvent,
  type CollisionDetection,
  PointerSensor,
  type DragStartEvent,
  closestCenter,
  closestCorners,
  pointerWithin,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { restrictToFirstScrollableAncestor, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { CSS } from "@dnd-kit/utilities";
import {
  AuthOrchestrationOperateScope,
  AuthPreviewOperateScope,
  type ContextMenuItem,
  type EnvironmentId,
  type ScopedThreadRef,
  type ResolvedKeybindingsConfig,
  type SidebarProjectGroupingMode,
  resolveEnvironmentMachineKind,
} from "@t3tools/contracts";
import {
  parseScopedThreadKey,
  scopedProjectKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { safeErrorLogAttributes } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { threadRuntimeCanArchive } from "@t3tools/client-runtime/state/models";
import { useNavigate, useRouter } from "@tanstack/react-router";
import {
  MAX_SIDEBAR_THREAD_PREVIEW_COUNT,
  MIN_SIDEBAR_THREAD_PREVIEW_COUNT,
  type SidebarProjectSortOrder,
  type SidebarThreadPreviewCount,
  type SidebarThreadSortOrder,
} from "@t3tools/contracts/settings";
import { desktopLocalBackendId, isDesktopLocalConnectionTarget } from "../connection/desktopLocal";
import { useDesktopLocalBootstraps } from "../connection/useDesktopLocalBootstraps";
import { isElectron } from "../env";
import { useStableCallback } from "../hooks/useStableCallback";
import { useOpenPrLink } from "../lib/openPullRequestLink";
import { releaseProjectDraftUploads } from "../lib/composerDraftUploads";
import { isTerminalFocused } from "../lib/terminalFocus";
import { isMacPlatform } from "../lib/utils";
import { useSidebarPendingFileDropStore } from "../sidebarPendingFileDropStore";
import { makeWorkspaceFileDropHandlers } from "./chat/workspaceFileDrop";
import {
  readEnvironmentServerConfigLoaded,
  readThreadShell,
  useDelegatedUnderParent,
  useProjects,
  useThreadShells,
  useThreadShellsForProjectRefs,
  waitForProjectRemoval,
} from "../state/entities";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { useThreadRunningTerminalIds } from "../state/terminalSessions";
import { useThreadDiscoveredPorts } from "../portDiscoveryState";
import { openDiscoveredPort } from "./preview/openDiscoveredPort";
import { useAtomCommand } from "../state/use-atom-command";
import {
  ORCHESTRATION_OPERATE_DENIED_MESSAGE,
  useOrchestrationCommand,
} from "../state/use-orchestration-command";
import { previewEnvironment } from "../state/preview";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import {
  legacyProjectCwdPreferenceKey,
  resolveProjectExpanded,
  useUiStateStore,
} from "../uiStateStore";
import {
  resolveShortcutCommand,
  shortcutLabelForCommand,
  threadJumpCommandForIndex,
  threadJumpIndexFromCommand,
  threadTraversalDirectionFromCommand,
} from "../keybindings";
import { isModelPickerOpen } from "../modelPickerVisibility";
import { ensureLocalApi, readLocalApi } from "../localApi";
import { useComposerDraftStore } from "../composerDraftStore";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { useDesktopUpdateState } from "../state/desktopUpdate";

import { useThreadActions } from "../hooks/useThreadActions";
import { useThreadActionMenu } from "../hooks/useThreadActionMenu";
import {
  archiveSelectedThreadEntries,
  buildMultiSelectThreadContextMenuItems,
  buildProjectThreadOrder,
  describeSubagentCounts,
  getSidebarThreadIdsToPrewarm,
  groupThreadChildren,
  isContextMenuPointerDown,
  listThreadRows,
  planActiveThreadMove,
  resolveProjectStatusIndicator,
  resolveThreadReveal,
  shouldClearThreadSelectionOnMouseDown,
  sortProjectsByCreation,
} from "./LegacySidebar.logic";
import { formatWorktreePathForDisplay } from "../worktreeCleanup";
import { projectEnvironment } from "../state/projects";
import { threadEnvironment, useEnvironmentThread } from "../state/threads";
import { useEnvironment, useEnvironments, usePrimaryEnvironmentId } from "../state/environments";
import { buildThreadRouteParams, resolveActiveThreadRouteRef } from "../threadRoutes";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { RelativeTime } from "./RelativeTime";
import { Kbd } from "./ui/kbd";
import {
  getArm64IntelBuildWarningDescription,
  getDesktopUpdateActionError,
  getDesktopUpdateInstallConfirmationMessage,
  isDesktopUpdateButtonDisabled,
  resolveDesktopUpdateButtonAction,
  shouldShowArm64IntelBuildWarning,
  shouldToastDesktopUpdateActionResult,
} from "./desktopUpdate.logic";
import { showDesktopUpdateDownloadedToast } from "./desktopUpdate.toast";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "./ui/alert";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { Menu, MenuGroup, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "./ui/menu";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "./ui/number-field";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";
import {
  SidebarContent,
  SidebarGroup,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  useSidebar,
} from "./ui/sidebar";
import {
  getThreadKeysToDeselectAfterDelete,
  useThreadSelectionStore,
} from "../threadSelectionStore";
import { isCommandPaletteOpen, openCommandPalette } from "../commandPaletteBus";
import {
  completeSidebarRouteReveal,
  deleteSelectedThreadEntries,
  resolveAdjacentThreadId,
  isSidebarNestedLinkClick,
  isTrailingDoubleClick,
  pendingSidebarRouteReveal,
  resolveThreadLastVisitedAt,
  resolveThreadStatusPill,
  orderItemsByPreferredIds,
  SidebarChromeFooter,
  SidebarChromeHeader,
  sortSidebarV2ProjectGroups,
  useSidebarRowSubscriptionLease,
  useSnoozeWakeClock,
  useThreadJumpHintsVisible,
  type SidebarRouteReveal,
  type ThreadStatusPill,
} from "./LegacySidebar.upstream";
import { T, useMessages, Var } from "gt-react";
import { snoozeWakeLabel } from "@t3tools/client-runtime/state/thread-settled";
import { useNowMinute } from "../hooks/useNowMinute";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { CommandDialogTrigger } from "./ui/command";
import { useClientSettings, updateClientSettings } from "~/hooks/useSettings";
import { primaryServerKeybindingsAtom } from "../state/server";
import {
  derivePhysicalProjectKey,
  getProjectOrderKey,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { SidebarThreadSummary } from "../types";
import {
  buildPhysicalToLogicalProjectKeyMap,
  buildSidebarProjectSnapshots,
  type SidebarProjectGroupMember,
  type SidebarProjectSnapshot,
} from "../sidebarProjectGrouping";
import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
const SIDEBAR_SORT_LABELS: Record<SidebarProjectSortOrder, string> = {
  updated_at: "Last user message",
  created_at: "Created at",
  manual: "Manual",
};
const SIDEBAR_THREAD_SORT_LABELS: Record<SidebarThreadSortOrder, string> = {
  updated_at: "Last user message",
  created_at: "Created at",
  manual: "Manual",
};
const EMPTY_THREAD_JUMP_LABELS = new Map<string, string>();
const PROJECT_GROUPING_MODE_LABELS: Record<SidebarProjectGroupingMode, string> = {
  repository: "Group by repository",
  repository_path: "Group by repository path",
  separate: "Keep separate",
};
const SIDEBAR_ICON_ACTION_BUTTON_CLASS =
  "inline-flex h-6 min-w-6 cursor-pointer items-center justify-center rounded-md px-0.75 text-icon-muted hover:text-foreground focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring";

function SidebarThreadDetailPrewarmer({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  useEnvironmentThread(threadRef.environmentId, threadRef.threadId);
  return null;
}

function clampSidebarThreadPreviewCount(value: number): SidebarThreadPreviewCount {
  return Math.min(
    MAX_SIDEBAR_THREAD_PREVIEW_COUNT,
    Math.max(MIN_SIDEBAR_THREAD_PREVIEW_COUNT, value),
  ) as SidebarThreadPreviewCount;
}

function formatProjectMemberActionLabel(
  member: SidebarProjectGroupMember,
  groupedProjectCount: number,
): string {
  if (groupedProjectCount <= 1) {
    return member.title;
  }

  return member.environmentLabel
    ? `${member.environmentLabel}: ${member.workspaceRoot}`
    : member.workspaceRoot;
}

function projectExpansionPreferenceKeys(project: SidebarProjectSnapshot): string[] {
  return [
    project.projectKey,
    ...project.memberProjects.map((member) => member.physicalProjectKey),
    ...project.memberProjects.map((member) => legacyProjectCwdPreferenceKey(member.workspaceRoot)),
  ];
}

function projectGroupingModeDescription(mode: SidebarProjectGroupingMode): string {
  switch (mode) {
    case "repository":
      return "Projects from the same repository share one sidebar row.";
    case "repository_path":
      return "Projects group only when both the repository and repo-relative path match.";
    case "separate":
      return "Every project path gets its own sidebar row.";
  }
}

function buildThreadJumpLabelMap(input: {
  keybindings: ResolvedKeybindingsConfig;
  platform: string;
  terminalOpen: boolean;
  threadJumpCommandByKey: ReadonlyMap<
    string,
    NonNullable<ReturnType<typeof threadJumpCommandForIndex>>
  >;
}): ReadonlyMap<string, string> {
  if (input.threadJumpCommandByKey.size === 0) {
    return EMPTY_THREAD_JUMP_LABELS;
  }

  const shortcutLabelOptions = {
    platform: input.platform,
    context: {
      terminalFocus: false,
      terminalOpen: input.terminalOpen,
    },
  } as const;
  const mapping = new Map<string, string>();
  for (const [threadKey, command] of input.threadJumpCommandByKey) {
    const label = shortcutLabelForCommand(input.keybindings, command, shortcutLabelOptions);
    if (label) {
      mapping.set(threadKey, label);
    }
  }
  return mapping.size > 0 ? mapping : EMPTY_THREAD_JUMP_LABELS;
}

type SortableRowBinding = Pick<
  ReturnType<typeof useSortable>,
  "setNodeRef" | "listeners" | "transform" | "transition" | "isDragging"
> & { onClickCapture: (event: React.MouseEvent) => void };

interface SidebarThreadRowProps {
  thread: SidebarThreadSummary;
  /** Subagent children of this thread; the expander shows only when there are any. */
  subagentRunning?: number;
  subagentFinished?: number;
  subagentsExpanded?: boolean;
  onToggleSubagents?: (threadKey: string) => void;
  /** Set for a fork; `sourceTitle` is null when the source is not in the project's list. */
  fork?: { readonly sourceTitle: string | null };
  /** Nesting level; children are indented, and subagents cannot be settled on their own. */
  depth?: number;
  orderedProjectThreadKeys: readonly string[];
  isActive: boolean;
  openPullRequestsInRightPanel: boolean;
  jumpLabel: string | null;
  /** Set on a snoozed row: its wake time, shown in place of its age. */
  snoozedUntil?: string | null;
  renamingThreadKey: string | null;
  renamingTitle: string;
  setRenamingTitle: (title: string) => void;
  startThreadRename: (threadKey: string, title: string) => void;
  renamingInputRef: React.RefObject<HTMLInputElement | null>;
  renamingCommittedRef: React.RefObject<boolean>;
  handleThreadClick: (
    event: React.MouseEvent,
    threadRef: ScopedThreadRef,
    orderedProjectThreadKeys: readonly string[],
  ) => void;
  navigateToThread: (threadRef: ScopedThreadRef) => Promise<void>;
  handleMultiSelectContextMenu: (position: { x: number; y: number }) => Promise<void>;
  handleThreadContextMenu: (
    threadRef: ScopedThreadRef,
    position: { x: number; y: number },
  ) => Promise<void>;
  clearSelection: () => void;
  commitRename: (
    threadRef: ScopedThreadRef,
    newTitle: string,
    originalTitle: string,
  ) => Promise<void>;
  cancelRename: () => void;
  attemptSettleThread: (threadRef: ScopedThreadRef, settled: boolean) => Promise<void>;
  openPrLink: (
    event: React.MouseEvent<HTMLElement>,
    prUrl: string,
    threadRef?: ScopedThreadRef,
  ) => boolean;
  onFileDropThreads: (threadRef: ScopedThreadRef, files: File[]) => void;
  /** Set on top-level active rows while sessions are arranged by hand. */
  sortable?: SortableRowBinding;
}

function checkTaskPermission(environmentId: EnvironmentId): boolean {
  if (readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return true;
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: "Action unavailable",
      description: m(ORCHESTRATION_OPERATE_DENIED_MESSAGE),
    }),
  );
  return false;
}

const SidebarThreadRow = memo(function SidebarThreadRow(props: SidebarThreadRowProps) {
  const {
    depth = 0,
    fork,
    subagentRunning = 0,
    subagentFinished = 0,
    subagentsExpanded = false,
    onToggleSubagents,
    orderedProjectThreadKeys,
    isActive,
    openPullRequestsInRightPanel,
    jumpLabel,
    snoozedUntil,
    renamingThreadKey,
    renamingTitle,
    setRenamingTitle,
    startThreadRename,
    renamingInputRef,
    renamingCommittedRef,
    handleThreadClick,
    navigateToThread,
    handleMultiSelectContextMenu,
    handleThreadContextMenu,
    clearSelection,
    commitRename,
    cancelRename,
    attemptSettleThread,
    openPrLink,
    onFileDropThreads,
    sortable,
    thread,
  } = props;
  const canOperateThread = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const canOperatePreview = useEnvironmentScope(thread.environmentId, AuthPreviewOperateScope);
  const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
  const [isFileDragOver, setIsFileDragOver] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for the window dragend that ends a file drag without a drop on this row
  useEffect(() => {
    if (!isFileDragOver) return;
    const clearFileDrag = () => setIsFileDragOver(false);
    window.addEventListener("dragend", clearFileDrag);
    return () => window.removeEventListener("dragend", clearFileDrag);
  }, [isFileDragOver]);
  const { leaseLiveStatus, rowRef } = useSidebarRowSubscriptionLease(isActive);
  const setSortableNodeRef = sortable?.setNodeRef;
  const setRowNodeRef = (node: HTMLLIElement | null) => {
    rowRef(node);
    setSortableNodeRef?.(node);
  };
  const localLastVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById[threadKey]);
  const lastVisitedAt = resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt);
  const isSelected = useThreadSelectionStore((state) => state.selectedThreadKeys.has(threadKey));
  const runningTerminalIds = useThreadRunningTerminalIds({
    environmentId: thread.environmentId,
    threadId: thread.id,
  });
  const isMobile = useMediaQuery("max-md");
  const discoveredPorts = useThreadDiscoveredPorts({
    environmentId: thread.environmentId,
    threadId: thread.id,
  });
  const openPreview = useAtomCommand(previewEnvironment.open, {
    reportFailure: false,
  });
  const environment = useEnvironment(thread.environmentId);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const isRemoteThread = thread.environmentId !== primaryEnvironmentId;
  const remoteEnvLabel = environment?.label ?? null;
  const remoteMachine = resolveEnvironmentMachineKind(environment?.serverConfig ?? null);
  const isDesktopLocalThread =
    environment !== null && isDesktopLocalConnectionTarget(environment.entry.target);
  const threadEnvironmentLabel = isRemoteThread
    ? (remoteEnvLabel ?? (isDesktopLocalThread ? "Local" : "Remote"))
    : null;
  const threadStatus = resolveThreadStatusPill({
    thread: {
      ...thread,
      lastVisitedAt,
    },
  });
  const linkedPullRequestStatus = useLinkedThreadPullRequest(
    thread.environmentId,
    thread.linkedPullRequest,
    leaseLiveStatus,
    thread.pullRequests,
    thread.branchPullRequest,
  );
  const pr = linkedPullRequestStatus?.pr ?? null;
  const supportsMultiplePullRequests = useSupportsMultiplePullRequests(thread.environmentId);
  // Every hook runs above this line: the handlers below key on this ref, and the
  // compiler can only cache it once no hook call follows its plain uses.
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const fileDropHandlers = makeWorkspaceFileDropHandlers({
    setDragActive: setIsFileDragOver,
    addFiles: (files) => {
      onFileDropThreads(threadRef, files);
    },
    addFolders: () => {},
  });
  const isHighlighted = isActive || isSelected;
  const handleOpenDiscoveredPort = (event: React.MouseEvent<HTMLButtonElement>) => {
    const port = discoveredPorts[0];
    if (!port || !canOperatePreview) return;
    event.preventDefault();
    event.stopPropagation();
    navigateToThread(threadRef);
    void (async () => {
      const result = await openDiscoveredPort({ threadRef, port, openPreview });
      if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
        return;
      }
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Unable to open preview",
          description: error instanceof Error ? error.message : "The preview could not be opened.",
        }),
      );
    })();
  };
  const currentLinkedPr = supportsMultiplePullRequests
    ? resolveThreadCurrentPullRequestLink(thread.pullRequests)
    : null;
  const prStatus = prStatusIndicator(pr, linkedPullRequestStatus?.sourceControlProvider);
  const isSettled = thread.settledOverride === "settled";
  const canSettle =
    (depth === 0 || fork !== undefined) &&
    canOperateThread &&
    readEnvironmentServerConfigLoaded(thread.environmentId);
  // Hover/focus reveal the row's action buttons (always shown on the active row)
  // and fade the timestamp they replace.
  const threadMetaClassName = isActive
    ? "pointer-events-none max-sm:pr-6 opacity-0"
    : "pointer-events-none transition-opacity duration-150 max-sm:pr-6 group-hover/menu-sub-item:opacity-0 group-focus-within/menu-sub-item:opacity-0";
  const actionsClassName = isActive
    ? "pointer-events-auto opacity-100"
    : "pointer-events-none opacity-0 transition-opacity duration-150 max-sm:pointer-events-auto max-sm:opacity-100 group-hover/menu-sub-item:pointer-events-auto group-hover/menu-sub-item:opacity-100 group-focus-within/menu-sub-item:pointer-events-auto group-focus-within/menu-sub-item:opacity-100";
  const handleRowClick = (event: React.MouseEvent) => {
    handleThreadClick(event, threadRef, orderedProjectThreadKeys);
  };
  const handleRowDoubleClick = (event: React.MouseEvent) => {
    if (!readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope)) return;
    if (renamingThreadKey === threadKey) return;
    // On mobile the first tap navigates and closes the sidebar sheet, so the
    // inline rename can't be shown. Renaming there stays on the context menu.
    if (isMobile) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if ((event.target as HTMLElement).closest("button, a")) return;
    event.preventDefault();
    startThreadRename(threadKey, thread.title);
  };
  const handleRowKeyDown = (event: React.KeyboardEvent) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    navigateToThread(threadRef);
  };
  const handleRowContextMenu = (event: React.MouseEvent) => {
    event.preventDefault();
    const hasSelection = useThreadSelectionStore.getState().hasSelection();
    if (hasSelection && isSelected) {
      void (async () => {
        const result = await settlePromise(() =>
          handleMultiSelectContextMenu({
            x: event.clientX,
            y: event.clientY,
          }),
        );
        if (result._tag === "Failure") {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Thread action failed",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
      })();
      return;
    }

    if (hasSelection) {
      clearSelection();
    }
    void (async () => {
      const result = await settlePromise(() =>
        handleThreadContextMenu(threadRef, {
          x: event.clientX,
          y: event.clientY,
        }),
      );
      if (result._tag === "Failure") {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Thread action failed",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      }
    })();
  };
  const handlePrClick = (event: React.MouseEvent<HTMLAnchorElement>) => {
    const url = prStatus?.url ?? currentLinkedPr?.url;
    if (!url) return;
    const openedInRightPanel = openPrLink(
      event,
      url,
      openPullRequestsInRightPanel ? threadRef : undefined,
    );
    if (openedInRightPanel && openPullRequestsInRightPanel && !isActive) {
      navigateToThread(threadRef);
    }
  };
  const handleRenameInputRef = (element: HTMLInputElement | null) => {
    if (element && renamingInputRef.current !== element) {
      renamingInputRef.current = element;
      element.focus();
      element.select();
    }
  };
  const handleRenameInputChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    setRenamingTitle(event.target.value);
  };
  const handleRenameInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
    if (event.key === "Enter") {
      event.preventDefault();
      renamingCommittedRef.current = true;
      void commitRename(threadRef, renamingTitle, thread.title);
    } else if (event.key === "Escape") {
      event.preventDefault();
      renamingCommittedRef.current = true;
      cancelRename();
    }
  };
  const handleRenameInputBlur = () => {
    if (!renamingCommittedRef.current) {
      void commitRename(threadRef, renamingTitle, thread.title);
    }
  };
  // Without stopping `dblclick`, double-clicking to select a word would re-fire
  // the row's rename handler and reset the in-progress edit back to the title.
  const handleRenameInputClick = (event: React.MouseEvent<HTMLInputElement>) => {
    event.stopPropagation();
  };
  const worktreePath = thread.worktreePath?.trim();
  const branchTooltip = [thread.branch, worktreePath && formatWorktreePathForDisplay(worktreePath)]
    .filter(Boolean)
    .join(" · ");
  const stopPropagationOnPointerDown = (event: React.PointerEvent<HTMLButtonElement>) => {
    event.stopPropagation();
  };
  const handleSubagentsClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    onToggleSubagents?.(threadKey);
  };
  const handleMoreClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    void handleThreadContextMenu(threadRef, { x: rect.left, y: rect.bottom });
  };
  const handleSettleClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    void attemptSettleThread(threadRef, isSettled);
  };

  return (
    <SidebarMenuSubItem
      ref={sortable ? setRowNodeRef : rowRef}
      className="w-full"
      style={
        sortable
          ? {
              transform: CSS.Translate.toString(sortable.transform),
              transition: sortable.transition,
              ...(sortable.isDragging ? { zIndex: 20, opacity: 0.8 } : {}),
            }
          : undefined
      }
      data-thread-item
      {...fileDropHandlers}
      {...sortable?.listeners}
      onClickCapture={sortable?.onClickCapture}
    >
      <div
        role="button"
        tabIndex={0}
        data-active={isActive}
        data-slot="sidebar-menu-sub-button"
        data-sidebar="menu-sub-button"
        data-size="sm"
        data-testid={`thread-row-${thread.id}`}
        className={cn(
          "relative isolate flex h-8 w-full min-w-0 cursor-pointer select-none items-center gap-2 overflow-hidden rounded-md px-2 text-left text-xs outline-hidden focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring group-data-[collapsible=icon]:hidden [&>span:last-child]:truncate [&>svg:not([class*='size-'])]:size-4 [&>svg]:shrink-0 [&>svg]:text-sidebar-muted-foreground",
          isActive
            ? "bg-sidebar-row-active font-medium text-sidebar-foreground hover:bg-sidebar-row-active"
            : isSelected
              ? "bg-sidebar-row-selected text-sidebar-foreground hover:bg-sidebar-row-active"
              : "text-sidebar-muted-foreground/80 hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
          isFileDragOver && "ring-1 ring-inset ring-primary/70",
        )}
        style={depth > 0 ? { paddingLeft: `${0.5 + depth * 1.25}rem` } : undefined}
        onClick={handleRowClick}
        onDoubleClick={handleRowDoubleClick}
        onKeyDown={handleRowKeyDown}
        onContextMenu={handleRowContextMenu}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5 text-left">
          {fork ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <span
                    data-testid={`thread-fork-${thread.id}`}
                    className="inline-flex shrink-0 items-center text-sidebar-muted-foreground"
                  />
                }
              >
                <GitForkIcon className="size-3" />
              </TooltipTrigger>
              <TooltipPopup side="top">
                {fork.sourceTitle === null
                  ? "Fork of a session that is no longer listed"
                  : `Fork of ${fork.sourceTitle}`}
              </TooltipPopup>
            </Tooltip>
          ) : null}
          {subagentRunning + subagentFinished > 0 ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    data-thread-selection-safe
                    data-testid={`thread-subagents-${thread.id}`}
                    aria-expanded={subagentsExpanded}
                    aria-label={`${subagentsExpanded ? "Hide" : "Show"} subagents (${describeSubagentCounts(subagentRunning, subagentFinished)})`}
                    className="inline-flex shrink-0 cursor-pointer items-center rounded-sm text-sidebar-muted-foreground outline-hidden hover:text-sidebar-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
                    onPointerDown={stopPropagationOnPointerDown}
                    onClick={handleSubagentsClick}
                  />
                }
              >
                <ChevronRightIcon className={cn("size-3", subagentsExpanded && "rotate-90")} />
                <span className="text-3xs tabular-nums leading-none">
                  {subagentRunning + subagentFinished}
                </span>
              </TooltipTrigger>
              <TooltipPopup side="top">
                {describeSubagentCounts(subagentRunning, subagentFinished)}
              </TooltipPopup>
            </Tooltip>
          ) : null}
          {prStatus && pr && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <a
                    href={prStatus.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={prStatus.tooltip}
                    className={`inline-flex items-center justify-center ${prStatus.colorClass} cursor-pointer rounded-sm outline-hidden focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring`}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={handlePrClick}
                  >
                    <ChangeRequestStatusIcon
                      state={pr.state}
                      isDraft={pr.isDraft}
                      className="size-3"
                    />
                  </a>
                }
              />
              <TooltipPopup side="top">
                <PrStatusTooltipContent status={prStatus} />
              </TooltipPopup>
            </Tooltip>
          )}
          {!pr && currentLinkedPr ? (
            <a
              href={currentLinkedPr.url}
              target="_blank"
              rel="noopener noreferrer"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={handlePrClick}
              className="text-muted-foreground"
              aria-label={`PR #${currentLinkedPr.number}, status pending`}
            >
              <PullRequestGlyph.pullRequest className="size-3" />
            </a>
          ) : null}
          {canOperateThread && renamingThreadKey === threadKey ? (
            <input
              ref={handleRenameInputRef}
              className="min-w-0 flex-1 truncate rounded border border-ring bg-transparent px-0.5 text-sm outline-none"
              value={renamingTitle}
              onChange={handleRenameInputChange}
              onKeyDown={handleRenameInputKeyDown}
              onBlur={handleRenameInputBlur}
              onClick={handleRenameInputClick}
              onDoubleClick={handleRenameInputClick}
            />
          ) : (
            <Tooltip>
              <TooltipTrigger
                render={
                  <span
                    className="min-w-0 flex-1 truncate text-sm"
                    data-testid={`thread-title-${thread.id}`}
                  >
                    {thread.title}
                  </span>
                }
              />
              <TooltipPopup side="top">{thread.title}</TooltipPopup>
            </Tooltip>
          )}
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {canOperatePreview && discoveredPorts.length > 0 && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label={`Open localhost:${discoveredPorts[0]?.port ?? ""}`}
                    className="inline-flex cursor-pointer items-center justify-center text-success-foreground outline-hidden focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
                    onClick={handleOpenDiscoveredPort}
                  />
                }
              >
                <Globe2Icon className="size-3" />
              </TooltipTrigger>
              <TooltipPopup side="top">
                Open localhost:{discoveredPorts[0]?.port}
                {discoveredPorts.length > 1 ? ` (+${discoveredPorts.length - 1})` : ""}
              </TooltipPopup>
            </Tooltip>
          )}
          {worktreePath || thread.branch ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <span
                    role="img"
                    tabIndex={0}
                    aria-label={branchTooltip}
                    data-testid={
                      worktreePath ? `thread-worktree-${thread.id}` : `thread-branch-${thread.id}`
                    }
                    className="inline-flex items-center justify-center rounded-sm outline-hidden focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
                  />
                }
              >
                {worktreePath ? (
                  <FolderGit2Icon className="size-3 text-muted-foreground/40" />
                ) : (
                  <GitBranchIcon className="size-3 text-muted-foreground/40" />
                )}
              </TooltipTrigger>
              <TooltipPopup side="top">
                {thread.branch ? <div>{thread.branch}</div> : null}
                {worktreePath ? <div>{formatWorktreePathForDisplay(worktreePath)}</div> : null}
              </TooltipPopup>
            </Tooltip>
          ) : null}
          <ThreadTerminalStatusButton
            threadRef={threadRef}
            terminalIds={runningTerminalIds}
            onThreadActivate={navigateToThread}
          />
          <div
            className={`flex min-w-12 justify-end ${
              isRemoteThread ? "max-sm:min-w-24" : "max-sm:min-w-20"
            }`}
          >
            <div
              className={`absolute top-1/2 flex -translate-y-1/2 items-center ${
                threadStatus ? "right-5" : "right-0.5"
              } ${actionsClassName}`}
            >
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      data-thread-selection-safe
                      data-testid={`thread-more-${thread.id}`}
                      aria-label={`More actions for ${thread.title}`}
                      className={SIDEBAR_ICON_ACTION_BUTTON_CLASS}
                      onPointerDown={stopPropagationOnPointerDown}
                      onClick={handleMoreClick}
                    />
                  }
                >
                  <EllipsisIcon className="size-3.5" />
                </TooltipTrigger>
                <TooltipPopup side="top">More</TooltipPopup>
              </Tooltip>
              {canSettle ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        data-thread-selection-safe
                        data-testid={`thread-settle-${thread.id}`}
                        aria-label={`${isSettled ? "Un-settle" : "Settle"} ${thread.title}`}
                        className={SIDEBAR_ICON_ACTION_BUTTON_CLASS}
                        onPointerDown={stopPropagationOnPointerDown}
                        onClick={handleSettleClick}
                      />
                    }
                  >
                    {isSettled ? (
                      <Undo2Icon className="size-3.5" />
                    ) : (
                      <CircleCheckIcon className="size-3.5" />
                    )}
                  </TooltipTrigger>
                  <TooltipPopup side="top">{isSettled ? "Un-settle" : "Settle"}</TooltipPopup>
                </Tooltip>
              ) : null}
            </div>
            <span className={threadMetaClassName}>
              <span className="inline-flex items-center gap-1">
                {isRemoteThread && !isDesktopLocalThread && (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <span
                          aria-label={threadEnvironmentLabel ?? "Remote"}
                          className="inline-flex items-center justify-center"
                        />
                      }
                    >
                      <EnvironmentMachineIcon
                        kind={remoteMachine}
                        className="size-3 text-muted-foreground/40"
                      />
                    </TooltipTrigger>
                    <TooltipPopup side="top">{threadEnvironmentLabel}</TooltipPopup>
                  </Tooltip>
                )}
                {jumpLabel ? (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <span
                          aria-label={jumpLabel}
                          className="inline-flex h-5 items-center rounded-full border border-border/80 bg-background/90 px-1.5 font-mono text-3xs font-medium tracking-tight text-foreground shadow-sm"
                        />
                      }
                    >
                      {jumpLabel}
                    </TooltipTrigger>
                    <TooltipPopup side="top">{jumpLabel}</TooltipPopup>
                  </Tooltip>
                ) : snoozedUntil ? (
                  <span className="inline-flex items-center gap-1 text-3xs text-info-foreground tabular-nums">
                    <AlarmClockIcon aria-hidden className="size-3" />
                    <SnoozeWakeLabel snoozedUntil={snoozedUntil} />
                  </span>
                ) : (
                  <span
                    className={`text-3xs tabular-nums ${
                      isHighlighted ? "text-foreground" : "text-secondary-label"
                    }`}
                  >
                    <RelativeTime
                      timestamp={thread.latestUserMessageAt ?? thread.updatedAt ?? thread.createdAt}
                    />
                  </span>
                )}
              </span>
            </span>
          </div>
          {threadStatus && <ThreadStatusLabel status={threadStatus} compact />}
        </div>
      </div>
    </SidebarMenuSubItem>
  );
});

function SnoozeWakeLabel({ snoozedUntil }: { snoozedUntil: string }) {
  const now = useNowMinute();
  const messages = useMessages();
  return snoozeWakeLabel(snoozedUntil, { now }, messages);
}

/** A top-level active row that can be dragged to a new position in its project. */
const SortableThreadRow = memo(function SortableThreadRow(
  props: Omit<SidebarThreadRowProps, "sortable"> & {
    dragEndedAtRef: React.RefObject<number>;
  },
) {
  const { dragEndedAtRef, ...rowProps } = props;
  const { thread, renamingThreadKey } = rowProps;
  const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
  const { setNodeRef, listeners, transform, transition, isDragging } = useSortable({
    id: threadKey,
    disabled: renamingThreadKey === threadKey,
  });
  // A drag ends with a pointerup on the row, which the browser reports as a click.
  const onClickCapture = (event: React.MouseEvent) => {
    if (Date.now() - dragEndedAtRef.current < 300) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  return (
    <SidebarThreadRow
      {...rowProps}
      sortable={{ setNodeRef, listeners, transform, transition, isDragging, onClickCapture }}
    />
  );
});

interface SidebarProjectThreadListProps {
  folders: ReturnType<typeof useProjectThreadFolders>;
  memberProjects: readonly SidebarProjectGroupMember[];
  /** Sessions are arranged by hand: top-level active rows can be dragged within the project. */
  manualThreadOrder: boolean;
  /** Persists a drag of the `movedKey` row onto the `overKey` row. */
  onReorderThread: (movedKey: string, overKey: string) => void;
  projectKey: string;
  projectExpanded: boolean;
  hasOverflowingThreads: boolean;
  hiddenThreadStatus: ThreadStatusPill | null;
  orderedProjectThreadKeys: readonly string[];
  renderedThreads: readonly SidebarThreadSummary[];
  settledThreads: readonly SidebarThreadSummary[];
  snoozedThreads: readonly SidebarThreadSummary[];
  /** Subagent children by `${environmentId}:${parentThreadId}`. */
  childrenByParentKey: ReadonlyMap<string, readonly SidebarThreadSummary[]>;
  /** Titles of the project's listed threads by key, for the fork tooltip. */
  threadTitleByKey: ReadonlyMap<string, string>;
  /** Thread keys that are still working; they list first among a parent's subagents. */
  runningThreadKeys: ReadonlySet<string>;
  /** Parent thread keys whose subagents are shown. */
  expandedSubagentParents: ReadonlySet<string>;
  toggleSubagents: (parentKey: string) => void;
  isSettledExpanded: boolean;
  toggleSettledThreads: () => void;
  isSnoozedExpanded: boolean;
  toggleSnoozedThreads: () => void;
  showEmptyThreadState: boolean;
  shouldShowThreadPanel: boolean;
  isThreadListExpanded: boolean;
  activeRouteThreadKey: string | null;
  openPullRequestsInRightPanel: boolean;
  threadJumpLabelByKey: ReadonlyMap<string, string>;
  renamingThreadKey: string | null;
  renamingTitle: string;
  setRenamingTitle: (title: string) => void;
  startThreadRename: (threadKey: string, title: string) => void;
  renamingInputRef: React.RefObject<HTMLInputElement | null>;
  renamingCommittedRef: React.RefObject<boolean>;
  handleThreadClick: (
    event: React.MouseEvent,
    threadRef: ScopedThreadRef,
    orderedProjectThreadKeys: readonly string[],
  ) => void;
  navigateToThread: (threadRef: ScopedThreadRef) => Promise<void>;
  onFileDropThreads: (threadRef: ScopedThreadRef, files: File[]) => void;
  handleMultiSelectContextMenu: (position: { x: number; y: number }) => Promise<void>;
  handleThreadContextMenu: (
    threadRef: ScopedThreadRef,
    position: { x: number; y: number },
  ) => Promise<void>;
  clearSelection: () => void;
  commitRename: (
    threadRef: ScopedThreadRef,
    newTitle: string,
    originalTitle: string,
  ) => Promise<void>;
  cancelRename: () => void;
  attemptSettleThread: (threadRef: ScopedThreadRef, settled: boolean) => Promise<void>;
  openPrLink: (
    event: React.MouseEvent<HTMLElement>,
    prUrl: string,
    threadRef?: ScopedThreadRef,
  ) => boolean;
  expandThreadListForProject: (projectKey: string) => void;
  collapseThreadListForProject: (projectKey: string) => void;
}

const SidebarProjectThreadList = memo(function SidebarProjectThreadList(
  props: SidebarProjectThreadListProps,
) {
  const {
    folders,
    memberProjects,
    manualThreadOrder,
    onReorderThread,
    projectKey,
    projectExpanded,
    hasOverflowingThreads,
    hiddenThreadStatus,
    orderedProjectThreadKeys,
    renderedThreads,
    settledThreads,
    snoozedThreads,
    childrenByParentKey,
    threadTitleByKey,
    runningThreadKeys,
    expandedSubagentParents,
    toggleSubagents,
    isSettledExpanded,
    toggleSettledThreads,
    isSnoozedExpanded,
    toggleSnoozedThreads,
    showEmptyThreadState,
    shouldShowThreadPanel,
    isThreadListExpanded,
    activeRouteThreadKey,
    openPullRequestsInRightPanel,
    threadJumpLabelByKey,
    renamingThreadKey,
    renamingTitle,
    setRenamingTitle,
    startThreadRename,
    renamingInputRef,
    renamingCommittedRef,
    handleThreadClick,
    navigateToThread,
    onFileDropThreads,
    handleMultiSelectContextMenu,
    handleThreadContextMenu,
    clearSelection,
    commitRename,
    cancelRename,
    attemptSettleThread,
    openPrLink,
    expandThreadListForProject,
    collapseThreadListForProject,
  } = props;
  const showMoreButtonRender = <button type="button" />;
  const showLessButtonRender = <button type="button" />;
  const settledToggleButtonRender = <button type="button" />;
  const snoozedToggleButtonRender = <button type="button" />;
  const snoozedThreadKeys = new Set(
    snoozedThreads.map((thread) =>
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
    ),
  );

  const threadDnDSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
  );
  const dragEndedAtRef = useRef(0);
  const collapsedFolders = useThreadFolderExpansion((state) => state.collapsed);
  const setFolderExpanded = useThreadFolderExpansion((state) => state.setExpanded);
  const hasFolders = folders.folders.length > 0;
  const activeFolderReveal = activeRouteThreadKey
    ? resolveThreadReveal(
        { active: renderedThreads, settled: settledThreads, childrenByParentKey },
        activeRouteThreadKey,
      )
    : null;
  const activeFolderKey = activeRouteThreadKey
    ? [activeRouteThreadKey, ...(activeFolderReveal?.foldedParentKeys ?? [])]
        .map((key) => folders.folderByThreadKey.get(key))
        .find((key) => key !== undefined)
    : undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes a route reveal's folder into the persisted folder expansion store
  useEffect(() => {
    if (activeRouteThreadKey && activeFolderKey) setFolderExpanded(activeFolderKey, true);
  }, [activeRouteThreadKey, activeFolderKey, setFolderExpanded]);
  const handleThreadDragEnd = ({ active, over }: DragEndEvent) => {
    dragEndedAtRef.current = Date.now();
    if (!over || active.id === over.id) return;
    const movedKey = String(active.id);
    const overKey = String(over.id);
    const thread = [...renderedThreads, ...settledThreads].find(
      (entry) => scopedThreadKey(scopeThreadRef(entry.environmentId, entry.id)) === movedKey,
    );
    const owner =
      thread &&
      memberProjects.find(
        (entry) => entry.environmentId === thread.environmentId && entry.id === thread.projectId,
      );
    if (!thread || !owner) return;
    const targetFolder = folders.folders.find(
      (entry) => entry.key === overKey || entry.key === folders.folderByThreadKey.get(overKey),
    );
    const rootTarget = `folder-root:${scopedProjectKey(scopeProjectRef(owner.environmentId, owner.id))}`;
    const targetThread = [...renderedThreads, ...settledThreads].find(
      (entry) => scopedThreadKey(scopeThreadRef(entry.environmentId, entry.id)) === overKey,
    );
    if (
      hasFolders &&
      targetThread &&
      (targetThread.projectId !== owner.id || targetThread.environmentId !== owner.environmentId)
    )
      return;
    if (
      targetFolder &&
      (targetFolder.project.id !== owner.id ||
        targetFolder.project.environmentId !== owner.environmentId)
    )
      return;
    const movesToRoot =
      overKey === rootTarget ||
      (targetThread?.projectId === owner.id &&
        targetThread.environmentId === owner.environmentId &&
        !targetFolder);
    if (targetFolder || movesToRoot) {
      const currentFolder = folders.folderByThreadKey.get(movedKey);
      if (currentFolder !== targetFolder?.key) {
        void folders.run(owner, {
          type: "move",
          folderId: targetFolder?.folder.id ?? null,
          threadId: thread.id,
        });
        return;
      }
    }
    if (
      manualThreadOrder &&
      !folders.folders.some((entry) => entry.key === overKey) &&
      !overKey.startsWith("folder-root:")
    )
      onReorderThread(movedKey, overKey);
  };
  const handleThreadDragCancel = () => {
    dragEndedAtRef.current = Date.now();
  };

  const renderThreadRow = (
    thread: SidebarThreadSummary,
    depth = 0,
    sortable = false,
  ): React.ReactNode => {
    const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const {
      running: runningChildren,
      forks: forkChildren,
      finished: finishedChildren,
    } = groupThreadChildren(childrenByParentKey.get(threadKey) ?? [], (child) =>
      runningThreadKeys.has(scopedThreadKey(scopeThreadRef(child.environmentId, child.id))),
    );
    const subagentsExpanded = expandedSubagentParents.has(threadKey);
    const rowProps = {
      thread,
      depth,
      ...(thread.lineage.relationshipToParent === "fork"
        ? {
            fork: {
              sourceTitle:
                threadTitleByKey.get(`${thread.environmentId}:${thread.lineage.parentThreadId}`) ??
                null,
            },
          }
        : {}),
      subagentRunning: runningChildren.length,
      subagentFinished: finishedChildren.length,
      subagentsExpanded: subagentsExpanded,
      onToggleSubagents: toggleSubagents,
      orderedProjectThreadKeys,
      isActive: activeRouteThreadKey === threadKey,
      openPullRequestsInRightPanel,
      jumpLabel: threadJumpLabelByKey.get(threadKey) ?? null,
      snoozedUntil: snoozedThreadKeys.has(threadKey) ? thread.snoozedUntil : null,
      renamingThreadKey,
      renamingTitle,
      setRenamingTitle,
      startThreadRename,
      renamingInputRef,
      renamingCommittedRef,
      handleThreadClick,
      navigateToThread,
      onFileDropThreads,
      handleMultiSelectContextMenu,
      handleThreadContextMenu,
      clearSelection,
      commitRename,
      cancelRename,
      attemptSettleThread,
      openPrLink,
    };
    return (
      <Fragment key={threadKey}>
        {sortable ? (
          <SortableThreadRow {...rowProps} dragEndedAtRef={dragEndedAtRef} />
        ) : (
          <SidebarThreadRow {...rowProps} />
        )}
        {/* Subagents fold behind the parent's expander, running ones first; forks are full
            sessions and always shown. */}
        {subagentsExpanded
          ? runningChildren.map((child) => renderThreadRow(child, depth + 1))
          : null}
        {forkChildren.map((child) => renderThreadRow(child, depth + 1))}
        {subagentsExpanded
          ? finishedChildren.map((child) => renderThreadRow(child, depth + 1))
          : null}
      </Fragment>
    );
  };

  return (
    <DndContext
      sensors={threadDnDSensors}
      collisionDetection={hasFolders ? pointerWithin : closestCenter}
      modifiers={[restrictToVerticalAxis, restrictToFirstScrollableAncestor]}
      onDragEnd={handleThreadDragEnd}
      onDragCancel={handleThreadDragCancel}
    >
      <SortableContext
        items={[...renderedThreads, ...settledThreads].map((thread) =>
          scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
        )}
        strategy={hasFolders ? () => null : verticalListSortingStrategy}
      >
        <SidebarMenuSub className="mx-0.5 my-0 w-full translate-x-0 overflow-hidden empty:hidden sm:mx-1">
          {shouldShowThreadPanel && showEmptyThreadState ? (
            <SidebarMenuSubItem className="w-full" data-thread-selection-safe>
              <div
                data-thread-selection-safe
                className="flex h-8 w-full translate-x-0 items-center px-2 text-left text-xs text-sidebar-muted-foreground/75"
              >
                <span>No threads yet</span>
              </div>
            </SidebarMenuSubItem>
          ) : null}
          {shouldShowThreadPanel && (manualThreadOrder || hasFolders) ? (
            <>
              {folders.folders.map((entry) => {
                const threads = [...renderedThreads, ...settledThreads].filter(
                  (thread) =>
                    folders.folderByThreadKey.get(
                      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
                    ) === entry.key,
                );
                const expanded = !collapsedFolders.has(entry.key);
                return (
                  <Fragment key={entry.key}>
                    <ProjectThreadFolderRow
                      entry={entry}
                      expanded={expanded}
                      count={threads.length}
                      onToggle={() => setFolderExpanded(entry.key, !expanded)}
                      onRename={() => folders.edit(entry.project, entry.folder)}
                      onDelete={() => {
                        void folders.run(entry.project, { type: "delete", id: entry.folder.id });
                      }}
                    />
                    {expanded && threads.map((thread) => renderThreadRow(thread, 1, true))}
                  </Fragment>
                );
              })}
              {hasFolders &&
                memberProjects.map((member) => (
                  <ProjectThreadRootDropTarget
                    key={member.physicalProjectKey}
                    project={member}
                    label={
                      memberProjects.length === 1 ? "Unfiled threads" : `Unfiled · ${member.title}`
                    }
                  />
                ))}
              {renderedThreads
                .filter(
                  (thread) =>
                    !folders.folderByThreadKey.has(
                      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
                    ),
                )
                .map((thread) => renderThreadRow(thread, 0, true))}
            </>
          ) : null}
          {shouldShowThreadPanel &&
            !manualThreadOrder &&
            !hasFolders &&
            renderedThreads.map((thread) => renderThreadRow(thread))}

          {projectExpanded && hasOverflowingThreads && !isThreadListExpanded && (
            <SidebarMenuSubItem className="w-full">
              <SidebarMenuSubButton
                render={showMoreButtonRender}
                data-thread-selection-safe
                size="sm"
                onClick={() => {
                  expandThreadListForProject(projectKey);
                }}
              >
                <span className="flex min-w-0 flex-1 items-center gap-2">
                  {hiddenThreadStatus && <ThreadStatusLabel status={hiddenThreadStatus} compact />}
                  <span>Show more</span>
                </span>
              </SidebarMenuSubButton>
            </SidebarMenuSubItem>
          )}
          {projectExpanded && hasOverflowingThreads && isThreadListExpanded && (
            <SidebarMenuSubItem className="w-full">
              <SidebarMenuSubButton
                render={showLessButtonRender}
                data-thread-selection-safe
                size="sm"
                onClick={() => {
                  collapseThreadListForProject(projectKey);
                }}
              >
                <span>Show less</span>
              </SidebarMenuSubButton>
            </SidebarMenuSubItem>
          )}
          {projectExpanded && snoozedThreads.length > 0 && (
            <SidebarMenuSubItem className="w-full">
              <SidebarMenuSubButton
                render={snoozedToggleButtonRender}
                data-thread-selection-safe
                size="sm"
                aria-expanded={isSnoozedExpanded}
                onClick={toggleSnoozedThreads}
              >
                <span className="flex min-w-0 flex-1 items-center gap-1.5">
                  <ChevronRightIcon
                    className={cn(
                      "size-3 shrink-0 text-sidebar-muted-foreground",
                      isSnoozedExpanded && "rotate-90",
                    )}
                  />
                  <span>
                    <T>
                      Snoozed (<Var>{snoozedThreads.length}</Var>)
                    </T>
                  </span>
                </span>
              </SidebarMenuSubButton>
            </SidebarMenuSubItem>
          )}
          {projectExpanded &&
            isSnoozedExpanded &&
            snoozedThreads.map((thread) => renderThreadRow(thread))}
          {projectExpanded &&
            settledThreads.some(
              (thread) =>
                !folders.folderByThreadKey.has(
                  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
                ),
            ) && (
              <SidebarMenuSubItem className="w-full">
                <SidebarMenuSubButton
                  render={settledToggleButtonRender}
                  data-thread-selection-safe
                  size="sm"
                  aria-expanded={isSettledExpanded}
                  onClick={toggleSettledThreads}
                >
                  <span className="flex min-w-0 flex-1 items-center gap-1.5">
                    <ChevronRightIcon
                      className={cn(
                        "size-3 shrink-0 text-sidebar-muted-foreground",
                        isSettledExpanded && "rotate-90",
                      )}
                    />
                    <span>
                      Settled (
                      {
                        settledThreads.filter(
                          (thread) =>
                            !folders.folderByThreadKey.has(
                              scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
                            ),
                        ).length
                      }
                      )
                    </span>
                  </span>
                </SidebarMenuSubButton>
              </SidebarMenuSubItem>
            )}
          {projectExpanded &&
            isSettledExpanded &&
            settledThreads
              .filter(
                (thread) =>
                  !folders.folderByThreadKey.has(
                    scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
                  ),
              )
              .map((thread) => renderThreadRow(thread, 0, hasFolders))}
        </SidebarMenuSub>
      </SortableContext>
    </DndContext>
  );
});

interface ThreadMenuRequest {
  readonly threadRef: ScopedThreadRef;
  readonly position: { x: number; y: number };
  readonly projectCwd: string | null;
  readonly onStartRename: () => void;
  readonly onOpenProjectSettings: () => void;
}

/** Opens the shared per-thread action menu once for each new request. */
function ThreadActionMenuHost({ request }: { request: ThreadMenuRequest }) {
  const canShareWithGuest = useAtomValue(canShareWithGuestAtom(request.threadRef.environmentId));
  const { openMenu } = useThreadActionMenu({ ...request, canShareWithGuest });
  const openedRequestRef = useRef<ThreadMenuRequest | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the imperative thread action menu once per new request
  useEffect(() => {
    if (openedRequestRef.current === request) return;
    openedRequestRef.current = request;
    openMenu(request.position);
  }, [openMenu, request]);
  return null;
}

interface SidebarProjectItemProps {
  project: SidebarProjectSnapshot;
  isThreadListExpanded: boolean;
  activeRouteThreadKey: string | null;
  openPullRequestsInRightPanel: boolean;
  newThreadShortcutLabel: string | null;
  handleNewThread: ReturnType<typeof useNewThreadHandler>;
  archiveThread: ReturnType<typeof useThreadActions>["archiveThread"];
  deleteThread: ReturnType<typeof useThreadActions>["deleteThread"];
  markThreadUnread: ReturnType<typeof useThreadActions>["markThreadUnread"];
  threadJumpLabelByKey: ReadonlyMap<string, string>;
  expandThreadListForProject: (projectKey: string) => void;
  collapseThreadListForProject: (projectKey: string) => void;
  dragInProgressRef: React.RefObject<boolean>;
  suppressProjectClickAfterDragRef: React.RefObject<boolean>;
  suppressProjectClickForContextMenuRef: React.RefObject<boolean>;
  isManualProjectSorting: boolean;
  dragHandleProps: SortableProjectHandleProps | null;
}

function resolveProjectThreadStatus(
  thread: SidebarThreadSummary,
  lastVisitedAtByThreadKey: ReadonlyMap<string, string | undefined>,
) {
  const lastVisitedAt = lastVisitedAtByThreadKey.get(
    scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
  );
  return resolveThreadStatusPill({
    thread: {
      ...thread,
      ...(lastVisitedAt !== null && lastVisitedAt !== undefined ? { lastVisitedAt } : {}),
    },
  });
}

// Thread derivations for one project row. Built in their own hooks so they reach
// SidebarProjectItem frozen: inline, its later calls made the compiler fuse the
// ordered keys with the route-dependent panel, handing every row a new array.
function useProjectThreads(
  project: SidebarProjectSnapshot,
  folderByThreadKey: ReadonlyMap<string, string>,
) {
  const threadSortOrder = useClientSettings<SidebarThreadSortOrder>(
    (settings) => settings.sidebarThreadSortOrder,
  );
  const sidebarThreads = useThreadShellsForProjectRefs(project.memberProjectRefs);
  const threadLastVisitedAts = useUiStateStore(
    useShallow((state) =>
      sidebarThreads.map(
        (thread) =>
          state.threadLastVisitedAtById[
            scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))
          ] ?? null,
      ),
    ),
  );
  const sidebarThreadByKey = new Map(
    sidebarThreads.map(
      (thread) =>
        [scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)), thread] as const,
    ),
  );
  const memberProjectByScopedKey = new Map(
    project.memberProjects.map((member) => [
      scopedProjectKey(scopeProjectRef(member.environmentId, member.id)),
      member,
    ]),
  );
  const memberThreadCountByPhysicalKey = new Map<string, number>(
    project.memberProjects.map((member) => [member.physicalProjectKey, 0] as const),
  );
  for (const thread of sidebarThreads) {
    const member = memberProjectByScopedKey.get(
      scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId)),
    );
    if (!member) {
      continue;
    }
    memberThreadCountByPhysicalKey.set(
      member.physicalProjectKey,
      (memberThreadCountByPhysicalKey.get(member.physicalProjectKey) ?? 0) + 1,
    );
  }
  const lastVisitedAtByThreadKey = new Map(
    sidebarThreads.map((thread, index) => [
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      resolveThreadLastVisitedAt(thread.lastVisitedAt, threadLastVisitedAts[index] ?? undefined),
    ]),
  );
  // Subagents are kept here: they nest under their parent instead of listing on their own.
  const visibleProjectThreads = sidebarThreads.filter((thread) => thread.archivedAt === null);
  // Subagents and nested forks hang under their parent: only the roots are rows of their own,
  // so they neither count toward the preview nor get jump slots; subagents cannot settle on
  // their own. A fork whose source is not on its side of the split is a root and counts.
  const snoozeClock = useSnoozeWakeClock(visibleProjectThreads);
  const {
    childrenByParentKey,
    active: activeProjectThreads,
    settled: settledProjectThreads,
    snoozed: snoozedProjectThreads,
  } = buildProjectThreadOrder(
    visibleProjectThreads,
    threadSortOrder,
    folderByThreadKey,
    new Date(snoozeClock).toISOString(),
  );
  // The collapsed project's dot speaks for the rows under the active list only: snoozed and
  // settled threads are put away, and a subagent whose parent is not listed has no row at all.
  const projectStatus = resolveProjectStatusIndicator(
    listThreadRows(
      activeProjectThreads,
      childrenByParentKey,
      () => false,
      () => true,
    )
      .filter((thread) => thread.settledOverride !== "settled")
      .map((thread) => resolveProjectThreadStatus(thread, lastVisitedAtByThreadKey)),
  );
  const runningThreadKeys = new Set<string>();
  for (const children of childrenByParentKey.values()) {
    for (const child of children) {
      const label = resolveProjectThreadStatus(child, lastVisitedAtByThreadKey)?.label;
      if (label !== undefined && label !== "Completed" && label !== "Plan Ready") {
        runningThreadKeys.add(scopedThreadKey(scopeThreadRef(child.environmentId, child.id)));
      }
    }
  }
  const threadTitleByKey = new Map(
    visibleProjectThreads.map((thread) => [
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      thread.title,
    ]),
  );
  return {
    sidebarThreads,
    sidebarThreadByKey,
    memberProjectByScopedKey,
    memberThreadCountByPhysicalKey,
    lastVisitedAtByThreadKey,
    visibleProjectThreads,
    activeProjectThreads,
    settledProjectThreads,
    snoozedProjectThreads,
    childrenByParentKey,
    runningThreadKeys,
    threadTitleByKey,
    projectStatus,
    manualThreadOrder: threadSortOrder === "manual",
  };
}

function useProjectThreadPanel(input: {
  visibleProjectThreads: readonly SidebarThreadSummary[];
  activeProjectThreads: readonly SidebarThreadSummary[];
  folderByThreadKey: ReadonlyMap<string, string>;
  lastVisitedAtByThreadKey: ReadonlyMap<string, string | undefined>;
  activeRouteThreadKey: string | null;
  projectExpanded: boolean;
  isThreadListExpanded: boolean;
}) {
  const {
    visibleProjectThreads,
    activeProjectThreads,
    folderByThreadKey,
    lastVisitedAtByThreadKey,
    activeRouteThreadKey,
    projectExpanded,
    isThreadListExpanded,
  } = input;
  const sidebarThreadPreviewCount = useClientSettings<SidebarThreadPreviewCount>(
    (settings) => settings.sidebarThreadPreviewCount,
  );
  const activeThreadKey = activeRouteThreadKey ?? undefined;
  const unfiledThreads = activeProjectThreads.filter(
    (thread) =>
      !folderByThreadKey.has(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))),
  );
  // The open thread stays listed past the preview cut, so it alone does not
  // overflow the preview.
  const hasOverflowingThreads = unfiledThreads.some(
    (thread, index) =>
      index >= sidebarThreadPreviewCount &&
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) !== activeThreadKey,
  );
  const previewThreads =
    isThreadListExpanded || !hasOverflowingThreads
      ? unfiledThreads
      : unfiledThreads.slice(0, sidebarThreadPreviewCount);
  const visibleThreadKeys = new Set(
    previewThreads.map((thread) =>
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
    ),
  );
  if (activeThreadKey !== undefined) visibleThreadKeys.add(activeThreadKey);
  const renderedThreads = activeProjectThreads.filter((thread) => {
    const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    return visibleThreadKeys.has(threadKey) || folderByThreadKey.has(threadKey);
  });
  const hiddenThreads = unfiledThreads.filter(
    (thread) =>
      !visibleThreadKeys.has(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))),
  );
  return {
    hasOverflowingThreads,
    hiddenThreadStatus: resolveProjectStatusIndicator(
      hiddenThreads.map((thread) => resolveProjectThreadStatus(thread, lastVisitedAtByThreadKey)),
    ),
    renderedThreads,
    showEmptyThreadState: projectExpanded && visibleProjectThreads.length === 0,
    // A collapsed project shows no threads, not even the open one.
    shouldShowThreadPanel: projectExpanded,
  };
}

// The rows on screen, top to bottom, so a shift-click range covers exactly what is visible.
function listOrderedProjectThreadKeys(input: {
  folders: ReturnType<typeof useProjectThreadFolders>;
  collapsedFolders: ReadonlySet<string>;
  renderedThreads: readonly SidebarThreadSummary[];
  settledProjectThreads: readonly SidebarThreadSummary[];
  snoozedProjectThreads: readonly SidebarThreadSummary[];
  childrenByParentKey: ReadonlyMap<string, readonly SidebarThreadSummary[]>;
  runningThreadKeys: ReadonlySet<string>;
  expandedSubagentParents: ReadonlySet<string>;
  isSettledExpanded: boolean;
  isSnoozedExpanded: boolean;
}) {
  const {
    folders,
    collapsedFolders,
    renderedThreads,
    settledProjectThreads,
    snoozedProjectThreads,
    childrenByParentKey,
    runningThreadKeys,
    expandedSubagentParents,
    isSettledExpanded,
    isSnoozedExpanded,
  } = input;
  const keyOf = (thread: SidebarThreadSummary) =>
    scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
  const unfiled = (thread: SidebarThreadSummary) => !folders.folderByThreadKey.has(keyOf(thread));
  const roots = [
    ...folders.folders.flatMap((entry) =>
      collapsedFolders.has(entry.key)
        ? []
        : [...renderedThreads, ...settledProjectThreads].filter(
            (thread) => folders.folderByThreadKey.get(keyOf(thread)) === entry.key,
          ),
    ),
    ...renderedThreads.filter(unfiled),
    ...(isSnoozedExpanded ? snoozedProjectThreads : []),
    ...(isSettledExpanded ? settledProjectThreads.filter(unfiled) : []),
  ];
  return listThreadRows(
    roots,
    childrenByParentKey,
    (thread) => runningThreadKeys.has(keyOf(thread)),
    (parentKey) => expandedSubagentParents.has(parentKey),
  ).map(keyOf);
}

const SidebarProjectItem = memo(function SidebarProjectItem(props: SidebarProjectItemProps) {
  const {
    project,
    isThreadListExpanded,
    activeRouteThreadKey,
    openPullRequestsInRightPanel,
    newThreadShortcutLabel,
    handleNewThread,
    archiveThread,
    deleteThread,
    markThreadUnread,
    threadJumpLabelByKey,
    expandThreadListForProject,
    collapseThreadListForProject,
    dragInProgressRef,
    suppressProjectClickAfterDragRef,
    suppressProjectClickForContextMenuRef,
    isManualProjectSorting,
    dragHandleProps,
  } = props;
  const { settleThread, unsettleThread, reorderActiveThread } = useThreadActions();
  const folders = useProjectThreadFolders(project.memberProjects);
  const editFolder = folders.edit;
  const collapsedFolders = useThreadFolderExpansion((state) => state.collapsed);
  const environmentMachine = project.allRemoteMembersAreWsl
    ? "linux"
    : project.allRemoteMembersAreDesktopLocal
      ? "laptop"
      : "cloud";
  const appSettingsConfirmThreadDelete = useClientSettings<boolean>(
    (settings) => settings.confirmThreadDelete,
  );
  const appSettingsConfirmThreadArchive = useClientSettings<boolean>(
    (settings) => settings.confirmThreadArchive,
  );
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const deleteProject = useOrchestrationCommand(projectEnvironment.delete, {
    reportFailure: false,
  });
  const updateProject = useOrchestrationCommand(projectEnvironment.update, {
    reportFailure: false,
  });
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const router = useRouter();
  const queuePendingFileDrop = useSidebarPendingFileDropStore((s) => s.queuePendingFileDrop);
  const clearPendingFileDrop = useSidebarPendingFileDropStore((s) => s.clearPendingFileDrop);
  const { isMobile, setOpenMobile } = useSidebar();
  const setProjectExpanded = useUiStateStore((state) => state.setProjectExpanded);
  const toggleThreadSelection = useThreadSelectionStore((state) => state.toggleThread);
  const rangeSelectTo = useThreadSelectionStore((state) => state.rangeSelectTo);
  const clearSelection = useThreadSelectionStore((state) => state.clearSelection);
  const removeFromSelection = useThreadSelectionStore((state) => state.removeFromSelection);
  const { copyToClipboard: copyPathToClipboard } = useCopyToClipboard<{
    path: string;
  }>({
    onCopy: (ctx) => {
      toastManager.add({
        type: "success",
        title: "Path copied",
        description: ctx.path,
      });
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Failed to copy path",
          description: error instanceof Error ? error.message : "An error occurred.",
        }),
      );
    },
  });
  const openPrLink = useOpenPrLink();
  const {
    sidebarThreads,
    sidebarThreadByKey,
    memberProjectByScopedKey,
    memberThreadCountByPhysicalKey,
    projectStatus,
    visibleProjectThreads,
    activeProjectThreads,
    settledProjectThreads,
    snoozedProjectThreads,
    childrenByParentKey,
    runningThreadKeys,
    threadTitleByKey,
    manualThreadOrder,
    lastVisitedAtByThreadKey,
  } = useProjectThreads(project, folders.folderByThreadKey);
  // The "Delete anyway" toast action runs after the toast delay, so it must see
  // the thread list as of the click, not as of the first prompt.
  const readSidebarThreadByKey = useStableCallback(() => sidebarThreadByKey);
  const projectPreferenceKeys = projectExpansionPreferenceKeys(project);
  const projectExpanded = useUiStateStore((state) =>
    resolveProjectExpanded(state.projectExpandedById, projectPreferenceKeys),
  );
  const [renamingThreadKey, setRenamingThreadKey] = useState<string | null>(null);
  const [renamingTitle, setRenamingTitle] = useState("");
  const [projectRenameTarget, setProjectRenameTarget] = useState<SidebarProjectGroupMember | null>(
    null,
  );
  const [projectRenameTitle, setProjectRenameTitle] = useState("");
  const canRenameProject = useEnvironmentScope(
    projectRenameTarget?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const [projectGroupingTarget, setProjectGroupingTarget] =
    useState<SidebarProjectGroupMember | null>(null);
  const [projectGroupingSelection, setProjectGroupingSelection] = useState<
    SidebarProjectGroupingMode | "inherit"
  >("inherit");
  const renamingCommittedRef = useRef(false);
  const renamingInputRef = useRef<HTMLInputElement | null>(null);
  const {
    hasOverflowingThreads,
    hiddenThreadStatus,
    renderedThreads,
    showEmptyThreadState,
    shouldShowThreadPanel,
  } = useProjectThreadPanel({
    visibleProjectThreads,
    activeProjectThreads,
    folderByThreadKey: folders.folderByThreadKey,
    lastVisitedAtByThreadKey,
    activeRouteThreadKey,
    projectExpanded,
    isThreadListExpanded,
  });

  // The Settled group and each parent's subagents are folded by default. Navigating to
  // a thread inside a fold opens it once; a thread that moves into a fold while being viewed
  // (settled, or a subagent finishing) does not, and the toggles always win afterwards.
  const [isSettledExpanded, setSettledExpanded] = useState(false);
  const toggleSettledThreads = () => setSettledExpanded((expanded) => !expanded);
  const [isSnoozedExpanded, setSnoozedExpanded] = useState(false);
  const toggleSnoozedThreads = () => setSnoozedExpanded((expanded) => !expanded);
  const [expandedSubagentParents, setExpandedSubagentParents] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const toggleSubagents = (parentKey: string) => {
    setExpandedSubagentParents((current) => {
      const next = new Set(current);
      if (!next.delete(parentKey)) next.add(parentKey);
      return next;
    });
  };
  const revealRef = useRef<{ key: string | null; done: boolean }>({ key: null, done: false });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the routed thread's folds once per navigation, after its row is known; later toggles win
  useEffect(() => {
    if (revealRef.current.key !== activeRouteThreadKey) {
      revealRef.current = { key: activeRouteThreadKey, done: false };
    }
    if (activeRouteThreadKey === null || revealRef.current.done) return;
    const reveal = resolveThreadReveal(
      {
        active: activeProjectThreads,
        settled: settledProjectThreads,
        snoozed: snoozedProjectThreads,
        childrenByParentKey,
      },
      activeRouteThreadKey,
    );
    if (reveal === null) return;
    revealRef.current.done = true;
    // oxlint-disable-next-line react/set-state-in-effect -- The fold opens once per navigation, after the routed thread's row is known; later toggles win.
    if (reveal.group === "settled") setSettledExpanded(true);
    if (reveal.group === "snoozed") setSnoozedExpanded(true);
    if (reveal.foldedParentKeys.length > 0) {
      setExpandedSubagentParents((current) => new Set([...current, ...reveal.foldedParentKeys]));
    }
  }, [
    activeProjectThreads,
    activeRouteThreadKey,
    childrenByParentKey,
    settledProjectThreads,
    snoozedProjectThreads,
  ]);
  const orderedProjectThreadKeys = listOrderedProjectThreadKeys({
    folders,
    collapsedFolders,
    renderedThreads,
    settledProjectThreads,
    snoozedProjectThreads,
    childrenByParentKey,
    runningThreadKeys,
    expandedSubagentParents,
    isSettledExpanded,
    isSnoozedExpanded,
  });

  const handleReorderThread = (movedKey: string, overKey: string) => {
    void (async () => {
      // Each write is a valid placement on its own, so stop at the first failure.
      for (const { thread, orderKey } of planActiveThreadMove(
        activeProjectThreads,
        movedKey,
        overKey,
      )) {
        const result = await reorderActiveThread(
          scopeThreadRef(thread.environmentId, thread.id),
          orderKey,
        );
        if (result._tag === "Failure") {
          if (!isAtomCommandInterrupted(result)) {
            const error = squashAtomCommandFailure(result);
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: "Failed to reorder sessions",
                description: error instanceof Error ? error.message : "An error occurred.",
              }),
            );
          }
          return;
        }
      }
    })();
  };

  const handleProjectButtonClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (suppressProjectClickForContextMenuRef.current) {
      suppressProjectClickForContextMenuRef.current = false;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (dragInProgressRef.current) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (suppressProjectClickAfterDragRef.current) {
      suppressProjectClickAfterDragRef.current = false;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (useThreadSelectionStore.getState().hasSelection()) {
      clearSelection();
    }
    setProjectExpanded(projectPreferenceKeys, !projectExpanded);
  };

  const handleProjectButtonKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    if (dragInProgressRef.current) {
      return;
    }
    setProjectExpanded(projectPreferenceKeys, !projectExpanded);
  };

  const handleProjectButtonPointerDownCapture = (event: React.PointerEvent<HTMLButtonElement>) => {
    suppressProjectClickForContextMenuRef.current = false;
    if (
      isContextMenuPointerDown({
        button: event.button,
        ctrlKey: event.ctrlKey,
        isMac: isMacPlatform(navigator.platform),
      })
    ) {
      event.stopPropagation();
    }

    suppressProjectClickAfterDragRef.current = false;
  };

  const openProjectRenameDialog = (member: SidebarProjectGroupMember) => {
    if (!checkTaskPermission(member.environmentId)) return;
    setProjectRenameTarget(member);
    setProjectRenameTitle(member.title);
  };

  const openProjectGroupingDialog = (member: SidebarProjectGroupMember) => {
    const overrideKey = derivePhysicalProjectKey(member);
    setProjectGroupingTarget(member);
    setProjectGroupingSelection(
      projectGroupingSettings.sidebarProjectGroupingOverrides?.[overrideKey] ?? "inherit",
    );
  };

  const removeProject = async (member: SidebarProjectGroupMember) => {
    const memberProjectRef = scopeProjectRef(member.environmentId, member.id);
    const result = await deleteProject({
      environmentId: member.environmentId,
      input: {
        projectId: member.id,
        force: true,
      },
    });
    if (result._tag === "Failure") {
      return result;
    }
    await waitForProjectRemoval(memberProjectRef);
    const draftStore = useComposerDraftStore.getState();
    releaseProjectDraftUploads(
      memberProjectRef,
      sidebarThreads
        .filter(
          (thread) =>
            thread.environmentId === member.environmentId && thread.projectId === member.id,
        )
        .map((thread) => scopeThreadRef(thread.environmentId, thread.id)),
    );
    const projectDraftThread = draftStore.getDraftThreadByProjectRef(memberProjectRef);
    if (projectDraftThread) {
      draftStore.clearDraftThread(projectDraftThread.draftId);
    }
    draftStore.clearProjectDraftThreadId(memberProjectRef);
    return result;
  };

  const handleRemoveProject = async (member: SidebarProjectGroupMember) => {
    if (!checkTaskPermission(member.environmentId)) return;
    const api = readLocalApi();
    if (!api) {
      return;
    }

    const memberProjectRef = scopeProjectRef(member.environmentId, member.id);
    const memberThreadCount = memberThreadCountByPhysicalKey.get(member.physicalProjectKey) ?? 0;
    if (memberThreadCount > 0) {
      const warningToastId = toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: "Project is not empty",
          description: "Delete all threads in this project before removing it.",
          actionVariant: "destructive",
          actionProps: {
            children: "Delete anyway",
            onClick: () => {
              void (async () => {
                toastManager.close(warningToastId);
                await new Promise<void>((resolve) => {
                  window.setTimeout(resolve, 180);
                });
                if (!checkTaskPermission(member.environmentId)) return;

                const latestProjectThreads = Array.from(readSidebarThreadByKey().values()).filter(
                  (thread) =>
                    thread.environmentId === memberProjectRef.environmentId &&
                    thread.projectId === memberProjectRef.projectId,
                );
                const confirmed = await api.dialogs.confirm(
                  latestProjectThreads.length > 0
                    ? [
                        `Remove project "${member.title}" and delete its ${latestProjectThreads.length} thread${
                          latestProjectThreads.length === 1 ? "" : "s"
                        }?`,
                        `Path: ${member.workspaceRoot}`,
                        ...(member.environmentLabel
                          ? [`Environment: ${member.environmentLabel}`]
                          : []),
                        "This permanently clears conversation history for those threads and any archived threads.",
                        "This removes only this project entry.",
                        "This action cannot be undone.",
                      ].join("\n")
                    : [
                        `Remove project "${member.title}"?`,
                        `Path: ${member.workspaceRoot}`,
                        ...(member.environmentLabel
                          ? [`Environment: ${member.environmentLabel}`]
                          : []),
                        "This permanently clears any archived conversation history.",
                        "This removes only this project entry.",
                      ].join("\n"),
                  { variant: "destructive" },
                );
                if (!confirmed) {
                  return;
                }

                const result = await removeProject(member);
                if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
                  const error = squashAtomCommandFailure(result);
                  toastManager.add(
                    stackedThreadToast({
                      type: "error",
                      title: `Failed to remove "${member.title}"`,
                      description:
                        error instanceof Error ? error.message : "Unknown error removing project.",
                    }),
                  );
                }
              })().catch((error) => {
                const message =
                  error instanceof Error ? error.message : "Unknown error removing project.";
                console.error("Failed to remove project", {
                  projectId: member.id,
                  environmentId: member.environmentId,
                  ...safeErrorLogAttributes(error),
                });
                toastManager.add(
                  stackedThreadToast({
                    type: "error",
                    title: `Failed to remove "${member.title}"`,
                    description: message,
                  }),
                );
              });
            },
          },
        }),
      );
      return;
    }

    const message = [
      `Remove project "${member.title}"?`,
      `Path: ${member.workspaceRoot}`,
      ...(member.environmentLabel ? [`Environment: ${member.environmentLabel}`] : []),
      "This permanently clears any archived conversation history.",
      "This removes only this project entry.",
    ].join("\n");
    const confirmed = await api.dialogs.confirm(message, { variant: "destructive" });
    if (!confirmed) {
      return;
    }

    const result = await removeProject(member);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      const message = error instanceof Error ? error.message : "Unknown error removing project.";
      console.error("Failed to remove project", {
        projectId: member.id,
        environmentId: member.environmentId,
        ...safeErrorLogAttributes(error),
      });
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: `Failed to remove "${member.title}"`,
          description: message,
        }),
      );
    }
  };

  const handleProjectButtonContextMenu = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    suppressProjectClickForContextMenuRef.current = true;
    void (async () => {
      const api = readLocalApi();
      if (!api) return;

      const actionHandlers = new Map<string, () => Promise<void> | void>();
      const makeLeaf = (
        action: "rename" | "grouping" | "copy-path" | "delete" | "new-folder",
        member: SidebarProjectGroupMember,
        options?: {
          destructive?: boolean;
          disabled?: boolean;
        },
      ): ContextMenuItem<string> => {
        const id = `${action}:${member.physicalProjectKey}`;
        actionHandlers.set(id, () => {
          switch (action) {
            case "new-folder":
              editFolder(member);
              setProjectExpanded(projectPreferenceKeys, true);
              return;
            case "rename":
              openProjectRenameDialog(member);
              return;
            case "grouping":
              openProjectGroupingDialog(member);
              return;
            case "copy-path":
              copyPathToClipboard(member.workspaceRoot, { path: member.workspaceRoot });
              return;
            case "delete":
              return handleRemoveProject(member);
          }
        });

        return {
          id,
          label: formatProjectMemberActionLabel(member, project.groupedProjectCount),
          ...(options?.destructive ? { destructive: true } : {}),
          ...(options?.disabled ? { disabled: true } : {}),
        };
      };

      const buildTargetedItem = (
        action: "rename" | "grouping" | "copy-path" | "delete" | "new-folder",
        label: string,
        options?: {
          destructive?: boolean;
          isDisabled?: (member: SidebarProjectGroupMember) => boolean;
        },
      ): ContextMenuItem<string> => {
        if (project.memberProjects.length === 1) {
          const singleMember = project.memberProjects[0]!;
          return {
            ...makeLeaf(action, singleMember, {
              ...(options?.destructive ? { destructive: true } : {}),
              ...(options?.isDisabled?.(singleMember) ? { disabled: true } : {}),
            }),
            label,
            ...(action === "delete" ? { icon: "trash" } : {}),
          };
        }

        return {
          id: `${action}:submenu`,
          label,
          ...(action === "delete" ? { icon: "trash" } : {}),
          children: project.memberProjects.map((member) =>
            makeLeaf(action, member, {
              ...(options?.destructive ? { destructive: true } : {}),
              ...(options?.isDisabled?.(member) ? { disabled: true } : {}),
            }),
          ),
        };
      };

      actionHandlers.set("project-settings", () => {
        if (isMobile) setOpenMobile(false);
        void router.navigate({
          to: "/projects/$projectKey",
          params: { projectKey: project.projectKey },
        });
      });

      const clicked = await api.contextMenu.show(
        [
          buildTargetedItem("new-folder", "New folder", {
            isDisabled: (member) =>
              member.threadFolders === undefined ||
              !readEnvironmentScope(member.environmentId, AuthOrchestrationOperateScope),
          }),
          buildTargetedItem("rename", "Rename", {
            isDisabled: (member) =>
              !readEnvironmentScope(member.environmentId, AuthOrchestrationOperateScope),
          }),
          buildTargetedItem("grouping", "Group into..."),
          buildTargetedItem("copy-path", "Copy Path"),
          { id: "project-settings", label: "Project settings", icon: "settings" },
          buildTargetedItem("delete", "Remove", {
            destructive: true,
            isDisabled: (member) =>
              !readEnvironmentScope(member.environmentId, AuthOrchestrationOperateScope),
          }),
        ],
        {
          x: event.clientX,
          y: event.clientY,
        },
      );

      if (!clicked) {
        return;
      }

      await actionHandlers.get(clicked)?.();
    })();
  };

  const navigateToThread = (threadRef: ScopedThreadRef) => {
    if (useThreadSelectionStore.getState().selectedThreadKeys.size > 0) {
      clearSelection();
    }
    if (isMobile) {
      setOpenMobile(false);
    }
    return router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  };
  const handleThreadFileDrop = async (threadRef: ScopedThreadRef, files: File[]) => {
    const dropId = queuePendingFileDrop({ threadRef, files });
    const targetPathname = router.buildLocation({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    }).pathname;
    if (targetPathname === router.state.location.pathname) return;
    try {
      await navigateToThread(threadRef);
      if (targetPathname !== router.state.location.pathname) {
        clearPendingFileDrop(dropId);
      }
    } catch {
      clearPendingFileDrop(dropId);
    }
  };

  const handleThreadClick = (
    event: React.MouseEvent,
    threadRef: ScopedThreadRef,
    orderedProjectThreadKeys: readonly string[],
  ) => {
    if (isSidebarNestedLinkClick(event.target)) return;
    const isMac = isMacPlatform(navigator.platform);
    const isModClick = isMac ? event.metaKey : event.ctrlKey;
    const isShiftClick = event.shiftKey;
    const threadKey = scopedThreadKey(threadRef);
    const currentSelectionCount = useThreadSelectionStore.getState().selectedThreadKeys.size;
    const openThreadKey =
      activeRouteThreadKey !== null && orderedProjectThreadKeys.includes(activeRouteThreadKey)
        ? activeRouteThreadKey
        : null;

    if (isModClick) {
      event.preventDefault();
      toggleThreadSelection(threadKey, openThreadKey);
      return;
    }

    if (isShiftClick) {
      event.preventDefault();
      rangeSelectTo(threadKey, orderedProjectThreadKeys, openThreadKey);
      return;
    }

    // Ignore the trailing click of a plain double-click so it doesn't navigate
    // while a double-click is starting an inline rename. Placed after the
    // modifier branches so cmd/shift selection still processes every click.
    if (isTrailingDoubleClick(event.detail)) {
      return;
    }

    if (currentSelectionCount > 0) {
      clearSelection();
    }
    if (isMobile) {
      setOpenMobile(false);
    }
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  };

  const handleMultiSelectContextMenu = async (position: { x: number; y: number }) => {
    const api = readLocalApi();
    if (!api) return;
    const threadKeys = [...useThreadSelectionStore.getState().selectedThreadKeys];
    if (threadKeys.length === 0) return;
    const count = threadKeys.length;
    const selectedThreadEntries = threadKeys.flatMap((threadKey) => {
      const threadRef = parseScopedThreadKey(threadKey);
      const thread = threadRef ? readThreadShell(threadRef) : null;
      return threadRef && thread ? [{ threadKey, threadRef, thread }] : [];
    });
    const hasRunningThread = selectedThreadEntries.some(
      ({ thread }) => !threadRuntimeCanArchive(thread.runtime),
    );
    const canOperateSelection = selectedThreadEntries.every(({ threadRef }) =>
      readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope),
    );

    const clicked = await api.contextMenu.show(
      buildMultiSelectThreadContextMenuItems({ count, hasRunningThread }).map((item) =>
        item.id === "archive" || item.id === "delete"
          ? { ...item, disabled: item.disabled || !canOperateSelection }
          : item,
      ),
      position,
    );

    if (clicked === "mark-unread") {
      for (const { threadRef } of selectedThreadEntries) {
        markThreadUnread(threadRef);
      }
      clearSelection();
      return;
    }

    if (
      (clicked === "archive" || clicked === "delete") &&
      !selectedThreadEntries.every(({ threadRef }) => checkTaskPermission(threadRef.environmentId))
    ) {
      return;
    }

    if (clicked === "archive") {
      if (appSettingsConfirmThreadArchive) {
        const confirmed = await api.dialogs.confirm(
          `Archive ${count} thread${count === 1 ? "" : "s"}?`,
        );
        if (!confirmed) return;
      }
      if (
        !selectedThreadEntries.every(({ threadRef }) =>
          checkTaskPermission(threadRef.environmentId),
        )
      ) {
        return;
      }

      const archiveOutcome = await archiveSelectedThreadEntries({
        entries: selectedThreadEntries,
        archive: ({ threadRef }, onArchived) => archiveThread(threadRef, { onArchived }),
      });
      for (const failure of archiveOutcome.followupFailures) {
        if (isAtomCommandInterrupted(failure)) continue;
        const error = squashAtomCommandFailure(failure);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Thread archived, but navigation failed",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      }
      if (archiveOutcome.mutationFailure) {
        removeFromSelection(archiveOutcome.archivedThreadKeys);
        if (!isAtomCommandInterrupted(archiveOutcome.mutationFailure)) {
          const error = squashAtomCommandFailure(archiveOutcome.mutationFailure);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Failed to archive threads",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
        return;
      }
      removeFromSelection(threadKeys);
      return;
    }

    if (clicked !== "delete") return;

    if (appSettingsConfirmThreadDelete) {
      const confirmed = await api.dialogs.confirm(
        [
          `Delete ${count} thread${count === 1 ? "" : "s"}?`,
          "This permanently clears conversation history for these threads.",
        ].join("\n"),
        { variant: "destructive" },
      );
      if (!confirmed) return;
    }
    if (
      !selectedThreadEntries.every(({ threadRef }) => checkTaskPermission(threadRef.environmentId))
    ) {
      return;
    }

    const { deletedThreadKeys, firstFailure } = await deleteSelectedThreadEntries({
      entries: selectedThreadEntries,
      delete: ({ threadRef }, deletedThreadKeys) => deleteThread(threadRef, { deletedThreadKeys }),
    });
    if (firstFailure !== null) {
      const firstError = squashAtomCommandFailure(firstFailure);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Failed to delete threads",
          description: firstError instanceof Error ? firstError.message : "An error occurred.",
        }),
      );
    }
    removeFromSelection(
      getThreadKeysToDeselectAfterDelete(threadKeys, deletedThreadKeys, (threadKey) => {
        const threadRef = parseScopedThreadKey(threadKey);
        return threadRef !== null && readThreadShell(threadRef) !== null;
      }),
    );
  };

  const createThreadForProjectMember = (member: SidebarProjectGroupMember) => {
    if (isMobile) {
      setOpenMobile(false);
    }
    void (async () => {
      const result = await settlePromise(() =>
        handleNewThread(scopeProjectRef(member.environmentId, member.id), { resumeDraft: true }),
      );
      if (result._tag === "Failure") {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not create thread",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      }
    })();
  };

  const handleCreateThreadClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();

    if (project.memberProjects.length === 1) {
      createThreadForProjectMember(project.memberProjects[0]!);
      return;
    }

    void (async () => {
      const api = readLocalApi();
      if (!api) {
        return;
      }
      const clickedResult = await settlePromise(() =>
        api.contextMenu.show(
          project.memberProjects.map((member) => ({
            id: member.physicalProjectKey,
            label: formatProjectMemberActionLabel(member, project.groupedProjectCount),
          })),
          {
            x: event.clientX,
            y: event.clientY,
          },
        ),
      );
      if (clickedResult._tag === "Failure") {
        const error = squashAtomCommandFailure(clickedResult);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not choose environment",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
        return;
      }
      const clicked = clickedResult.value;
      if (!clicked) {
        return;
      }
      const targetMember = project.memberProjects.find(
        (member) => member.physicalProjectKey === clicked,
      );
      if (!targetMember) {
        return;
      }
      createThreadForProjectMember(targetMember);
    })();
  };

  const attemptSettleThread = async (threadRef: ScopedThreadRef, settled: boolean) => {
    if (!checkTaskPermission(threadRef.environmentId)) return;
    const result = await (settled ? unsettleThread(threadRef) : settleThread(threadRef));
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: settled ? "Failed to un-settle thread" : "Failed to settle thread",
          description: error instanceof Error ? error.message : "An error occurred.",
        }),
      );
    }
  };

  const cancelRename = () => {
    setRenamingThreadKey(null);
    renamingInputRef.current = null;
  };

  const startThreadRename = (threadKey: string, title: string) => {
    const threadRef = parseScopedThreadKey(threadKey);
    if (!threadRef || !checkTaskPermission(threadRef.environmentId)) return;
    setRenamingThreadKey(threadKey);
    setRenamingTitle(title);
    renamingCommittedRef.current = false;
  };

  const commitRename = async (
    threadRef: ScopedThreadRef,
    newTitle: string,
    originalTitle: string,
  ) => {
    const threadKey = scopedThreadKey(threadRef);
    const finishRename = () => {
      setRenamingThreadKey((current) => {
        if (current !== threadKey) return current;
        renamingInputRef.current = null;
        return null;
      });
    };

    const trimmed = newTitle.trim();
    if (trimmed.length === 0) {
      toastManager.add({
        type: "warning",
        title: "Thread title cannot be empty",
      });
      finishRename();
      return;
    }
    if (trimmed === originalTitle) {
      finishRename();
      return;
    }
    const result = await updateThreadMetadata({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        title: trimmed,
      },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Failed to rename thread",
          description: error instanceof Error ? error.message : "An error occurred.",
        }),
      );
    }
    finishRename();
  };

  const closeProjectRenameDialog = () => {
    setProjectRenameTarget(null);
    setProjectRenameTitle("");
  };

  const submitProjectRename = async () => {
    if (!projectRenameTarget) {
      return;
    }

    const trimmed = projectRenameTitle.trim();
    if (trimmed.length === 0) {
      toastManager.add({
        type: "warning",
        title: "Project title cannot be empty",
      });
      return;
    }

    if (trimmed === projectRenameTarget.title) {
      closeProjectRenameDialog();
      return;
    }

    const result = await updateProject({
      environmentId: projectRenameTarget.environmentId,
      input: {
        projectId: projectRenameTarget.id,
        title: trimmed,
      },
    });
    if (result._tag === "Success") {
      closeProjectRenameDialog();
    } else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Failed to rename project",
          description: error instanceof Error ? error.message : "An error occurred.",
        }),
      );
    }
  };

  const closeProjectGroupingDialog = () => {
    setProjectGroupingTarget(null);
    setProjectGroupingSelection("inherit");
  };

  const saveProjectGroupingPreference = () => {
    if (!projectGroupingTarget) {
      return;
    }

    const overrideKey = derivePhysicalProjectKey(projectGroupingTarget);
    const nextOverrides = {
      ...projectGroupingSettings.sidebarProjectGroupingOverrides,
    };
    if (projectGroupingSelection === "inherit") {
      delete nextOverrides[overrideKey];
    } else {
      nextOverrides[overrideKey] = projectGroupingSelection;
    }
    updateClientSettings({
      sidebarProjectGroupingOverrides: nextOverrides,
    });
    closeProjectGroupingDialog();
  };

  // The shared thread menu hook binds to one thread, so it lives in a host that
  // mounts on the first right-click instead of in every row.
  const [threadMenuRequest, setThreadMenuRequest] = useState<ThreadMenuRequest | null>(null);
  // Every thread row receives this, so it keeps one identity while the thread
  // list changes instead of re-rendering all of them.
  const handleThreadContextMenu = useStableCallback(
    async (threadRef: ScopedThreadRef, position: { x: number; y: number }) => {
      const threadKey = scopedThreadKey(threadRef);
      const thread = sidebarThreadByKey.get(threadKey) ?? null;
      if (!thread) return;
      const threadProject = memberProjectByScopedKey.get(
        scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId)),
      );
      setThreadMenuRequest({
        threadRef,
        position,
        projectCwd: threadProject?.workspaceRoot ?? project.workspaceRoot ?? null,
        onStartRename: () => startThreadRename(threadKey, thread.title),
        onOpenProjectSettings: () => {
          if (isMobile) setOpenMobile(false);
        },
      });
    },
  );

  // The Board's colour for this repository (the group's first GitHub member).
  const repositoryIdentity =
    project.memberProjects.find((member) => member.repositoryIdentity?.provider === "github")
      ?.repositoryIdentity ?? undefined;

  return (
    <>
      <div className="group/project-header relative">
        {repositoryIdentity === undefined ? null : (
          <span
            aria-hidden
            className={`pointer-events-none absolute inset-y-0 left-0 z-10 w-0.5 rounded-full ${repositoryAccent(repositoryLabel(repositoryIdentity)).dot}`}
          />
        )}
        <SidebarMenuButton
          ref={isManualProjectSorting ? dragHandleProps?.setActivatorNodeRef : undefined}
          className={isManualProjectSorting ? "cursor-grab active:cursor-grabbing" : undefined}
          {...(isManualProjectSorting && dragHandleProps ? dragHandleProps.attributes : {})}
          {...(isManualProjectSorting && dragHandleProps ? dragHandleProps.listeners : {})}
          onPointerDownCapture={handleProjectButtonPointerDownCapture}
          onClick={handleProjectButtonClick}
          onKeyDown={handleProjectButtonKeyDown}
          onContextMenu={handleProjectButtonContextMenu}
        >
          <ChevronRightIcon
            className={`-ml-0.5 size-3.5 shrink-0 text-muted-foreground/70 transition-transform duration-150 ${
              projectExpanded ? "rotate-90" : ""
            }`}
          />
          <span className="flex shrink-0">
            <ProjectFavicon project={project} />
          </span>
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <span className="truncate text-sm font-medium text-sidebar-foreground/90">
              {project.displayName}
            </span>
            {project.groupedProjectCount > 1 ? (
              <span className="shrink-0 text-secondary-label text-3xs">
                {project.groupedProjectCount} projects
              </span>
            ) : null}
          </span>
          {!projectExpanded && projectStatus ? (
            <ThreadStatusLabel status={projectStatus} compact />
          ) : null}
          {/* Keeps the name clear of the environment badge and new-thread button overlaid on
              the row's end (two slots on touch, where both stay visible). */}
          <span aria-hidden className="w-4 shrink-0 max-sm:w-10" />
        </SidebarMenuButton>

        {project.environmentPresence === "remote-only" && (
          <Tooltip>
            <TooltipTrigger
              render={
                <span
                  aria-label={
                    project.allRemoteMembersAreDesktopLocal
                      ? "Local sandbox project"
                      : "Remote project"
                  }
                  className="pointer-events-none absolute top-1/2 right-1.5 inline-flex size-5 -translate-y-1/2 items-center justify-center rounded-md text-icon-muted transition-opacity duration-150 max-sm:right-7 group-hover/project-header:opacity-0 group-focus-within/project-header:opacity-0 max-sm:group-hover/project-header:opacity-100 max-sm:group-focus-within/project-header:opacity-100"
                />
              }
            >
              <EnvironmentMachineIcon kind={environmentMachine} className="size-3" />
            </TooltipTrigger>
            <TooltipPopup side="top">
              {project.allRemoteMembersAreDesktopLocal
                ? `Local sandbox: ${project.remoteEnvironmentLabels.join(", ")}`
                : `Remote environment: ${project.remoteEnvironmentLabels.join(", ")}`}
            </TooltipPopup>
          </Tooltip>
        )}
        <Tooltip>
          <TooltipTrigger
            render={
              <div className="pointer-events-none absolute top-[calc(50%+1px)] right-0.5 -translate-y-1/2 opacity-0 transition-opacity duration-150 max-sm:pointer-events-auto max-sm:opacity-100 group-hover/project-header:pointer-events-auto group-hover/project-header:opacity-100 group-focus-within/project-header:pointer-events-auto group-focus-within/project-header:opacity-100">
                <button
                  type="button"
                  aria-label={`Create new thread in ${project.displayName}`}
                  data-testid="new-thread-button"
                  className={SIDEBAR_ICON_ACTION_BUTTON_CLASS}
                  onClick={handleCreateThreadClick}
                >
                  <SquarePenIcon className="size-3.5" />
                </button>
              </div>
            }
          />
          <TooltipPopup side="top">
            {newThreadShortcutLabel ? `New thread (${newThreadShortcutLabel})` : "New thread"}
          </TooltipPopup>
        </Tooltip>
      </div>

      <SidebarProjectThreadList
        folders={folders}
        memberProjects={project.memberProjects}
        manualThreadOrder={manualThreadOrder}
        onReorderThread={handleReorderThread}
        projectKey={project.projectKey}
        projectExpanded={projectExpanded}
        hasOverflowingThreads={hasOverflowingThreads}
        hiddenThreadStatus={hiddenThreadStatus}
        orderedProjectThreadKeys={orderedProjectThreadKeys}
        renderedThreads={renderedThreads}
        settledThreads={settledProjectThreads}
        snoozedThreads={snoozedProjectThreads}
        childrenByParentKey={childrenByParentKey}
        threadTitleByKey={threadTitleByKey}
        runningThreadKeys={runningThreadKeys}
        expandedSubagentParents={expandedSubagentParents}
        toggleSubagents={toggleSubagents}
        isSettledExpanded={isSettledExpanded}
        toggleSettledThreads={toggleSettledThreads}
        isSnoozedExpanded={isSnoozedExpanded}
        toggleSnoozedThreads={toggleSnoozedThreads}
        showEmptyThreadState={showEmptyThreadState}
        shouldShowThreadPanel={shouldShowThreadPanel}
        isThreadListExpanded={isThreadListExpanded}
        activeRouteThreadKey={activeRouteThreadKey}
        openPullRequestsInRightPanel={openPullRequestsInRightPanel}
        threadJumpLabelByKey={threadJumpLabelByKey}
        renamingThreadKey={renamingThreadKey}
        renamingTitle={renamingTitle}
        setRenamingTitle={setRenamingTitle}
        startThreadRename={startThreadRename}
        renamingInputRef={renamingInputRef}
        renamingCommittedRef={renamingCommittedRef}
        handleThreadClick={handleThreadClick}
        navigateToThread={navigateToThread}
        onFileDropThreads={handleThreadFileDrop}
        handleMultiSelectContextMenu={handleMultiSelectContextMenu}
        handleThreadContextMenu={handleThreadContextMenu}
        clearSelection={clearSelection}
        commitRename={commitRename}
        cancelRename={cancelRename}
        attemptSettleThread={attemptSettleThread}
        openPrLink={openPrLink}
        expandThreadListForProject={expandThreadListForProject}
        collapseThreadListForProject={collapseThreadListForProject}
      />
      {threadMenuRequest ? <ThreadActionMenuHost request={threadMenuRequest} /> : null}
      {folders.dialog}

      <Dialog
        open={projectRenameTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            closeProjectRenameDialog();
          }
        }}
      >
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Rename project</DialogTitle>
            <DialogDescription>
              {projectRenameTarget
                ? `Update the title for ${projectRenameTarget.workspaceRoot}.`
                : "Update the project title."}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="grid gap-1.5">
              <span className="text-xs font-medium text-foreground">Project title</span>
              <Input
                aria-label="Project title"
                disabled={!canRenameProject}
                value={projectRenameTitle}
                onChange={(event) => setProjectRenameTitle(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void submitProjectRename();
                  }
                }}
              />
            </div>
            {projectRenameTarget?.environmentLabel ? (
              <p className="text-xs text-muted-foreground">
                Environment: {projectRenameTarget.environmentLabel}
              </p>
            ) : null}
            {!canRenameProject ? (
              <p className="text-xs text-muted-foreground">
                This connection cannot change projects.
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button variant="outline" onClick={closeProjectRenameDialog}>
              Cancel
            </Button>
            <Button disabled={!canRenameProject} onClick={() => void submitProjectRename()}>
              Save
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <Dialog
        open={projectGroupingTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            closeProjectGroupingDialog();
          }
        }}
      >
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Project grouping</DialogTitle>
            <DialogDescription>
              {projectGroupingTarget
                ? `Choose how ${projectGroupingTarget.workspaceRoot} should be grouped in the sidebar.`
                : "Choose how this project should be grouped in the sidebar."}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="grid gap-1.5">
              <span className="text-xs font-medium text-foreground">Grouping rule</span>
              <Select
                value={projectGroupingSelection}
                onValueChange={(value) => {
                  if (
                    value === "inherit" ||
                    value === "repository" ||
                    value === "repository_path" ||
                    value === "separate"
                  ) {
                    setProjectGroupingSelection(value);
                  }
                }}
              >
                <SelectTrigger className="w-full" aria-label="Project grouping rule">
                  <SelectValue>
                    {projectGroupingSelection === "inherit"
                      ? `Use global default (${PROJECT_GROUPING_MODE_LABELS[projectGroupingSettings.sidebarProjectGroupingMode]})`
                      : PROJECT_GROUPING_MODE_LABELS[projectGroupingSelection]}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  <SelectItem hideIndicator value="inherit">
                    Use global default
                  </SelectItem>
                  <SelectItem hideIndicator value="repository">
                    {PROJECT_GROUPING_MODE_LABELS.repository}
                  </SelectItem>
                  <SelectItem hideIndicator value="repository_path">
                    {PROJECT_GROUPING_MODE_LABELS.repository_path}
                  </SelectItem>
                  <SelectItem hideIndicator value="separate">
                    {PROJECT_GROUPING_MODE_LABELS.separate}
                  </SelectItem>
                </SelectPopup>
              </Select>
            </div>
            <p className="text-xs text-muted-foreground">
              {projectGroupingSelection === "inherit"
                ? projectGroupingModeDescription(projectGroupingSettings.sidebarProjectGroupingMode)
                : projectGroupingModeDescription(projectGroupingSelection)}
            </p>
          </DialogPanel>
          <DialogFooter>
            <Button variant="outline" onClick={closeProjectGroupingDialog}>
              Cancel
            </Button>
            <Button onClick={saveProjectGroupingPreference}>Save</Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
});

const SidebarProjectListRow = memo(function SidebarProjectListRow(props: SidebarProjectItemProps) {
  return (
    <SidebarMenuItem>
      <SidebarProjectItem {...props} />
    </SidebarMenuItem>
  );
});

function LocalSecondaryStatus() {
  const { environments } = useEnvironments();
  // The desktop reports which local secondary backends (e.g. the WSL backend)
  // exist; the hook polls because the bridge has no change event.
  const secondaries = useDesktopLocalBootstraps();

  const localEnvByUrl = (() => {
    const map = new Map<string, { phase: string; error: string | null }>();
    for (const environment of environments) {
      if (
        isDesktopLocalConnectionTarget(environment.entry.target) &&
        environment.displayUrl !== null
      ) {
        map.set(environment.displayUrl, {
          phase: environment.connection.phase,
          error: environment.connection.error,
        });
      }
    }
    return map;
  })();

  const connecting: string[] = [];
  const failed: Array<{ label: string; error: string | null }> = [];
  for (const bootstrap of secondaries) {
    const env =
      bootstrap.httpBaseUrl !== null ? localEnvByUrl.get(bootstrap.httpBaseUrl) : undefined;
    if (env?.phase === "connected") {
      continue;
    }
    if (env?.phase === "error") {
      failed.push({ label: bootstrap.label, error: env.error });
      continue;
    }
    connecting.push(bootstrap.label);
  }

  if (connecting.length === 0 && failed.length === 0) {
    return null;
  }

  return (
    <SidebarGroup>
      {connecting.length > 0 ? (
        <Alert variant="sidebar">
          <Spinner />
          <AlertTitle>Connecting {connecting.join(", ")}</AlertTitle>
        </Alert>
      ) : null}
      {failed.length > 0 ? (
        <Alert variant="warning">
          <TriangleAlertIcon />
          <AlertTitle>Couldn't connect {failed.map((entry) => entry.label).join(", ")}</AlertTitle>
          <AlertDescription>
            {failed
              .map((entry) => entry.error)
              .filter(Boolean)
              .join("; ") || "The backend didn't respond."}
          </AlertDescription>
        </Alert>
      ) : null}
    </SidebarGroup>
  );
}

type SortableProjectHandleProps = Pick<
  ReturnType<typeof useSortable>,
  "attributes" | "listeners" | "setActivatorNodeRef"
>;

function ProjectSortMenu({
  projectSortOrder,
  threadSortOrder,
  threadPreviewCount,
  onProjectSortOrderChange,
  onThreadSortOrderChange,
  onThreadPreviewCountChange,
}: {
  projectSortOrder: SidebarProjectSortOrder;
  threadSortOrder: SidebarThreadSortOrder;
  threadPreviewCount: SidebarThreadPreviewCount;
  onProjectSortOrderChange: (sortOrder: SidebarProjectSortOrder) => void;
  onThreadSortOrderChange: (sortOrder: SidebarThreadSortOrder) => void;
  onThreadPreviewCountChange: (count: SidebarThreadPreviewCount) => void;
}) {
  const handleThreadPreviewCountChange = (nextValue: number | null) => {
    if (nextValue === null) {
      return;
    }

    const clampedValue = clampSidebarThreadPreviewCount(nextValue);
    if (clampedValue !== threadPreviewCount) {
      onThreadPreviewCountChange(clampedValue);
    }
  };

  return (
    <Menu>
      <Tooltip>
        <TooltipTrigger
          render={
            <MenuTrigger
              render={<Button size="icon-xs" variant="ghost-muted" aria-label="Sidebar options" />}
            />
          }
        >
          <ArrowUpDownIcon className="size-3.5" />
        </TooltipTrigger>
        <TooltipPopup side="right">Sidebar options</TooltipPopup>
      </Tooltip>
      <MenuPopup align="end" side="bottom">
        <MenuGroup>
          <div className="px-2 py-1 sm:text-xs font-medium text-muted-foreground">
            Sort projects
          </div>
          <MenuRadioGroup
            value={projectSortOrder}
            onValueChange={(value) => {
              onProjectSortOrderChange(value as SidebarProjectSortOrder);
            }}
          >
            {(Object.entries(SIDEBAR_SORT_LABELS) as Array<[SidebarProjectSortOrder, string]>).map(
              ([value, label]) => (
                <MenuRadioItem key={value} value={value}>
                  {label}
                </MenuRadioItem>
              ),
            )}
          </MenuRadioGroup>
        </MenuGroup>
        <MenuGroup>
          <div className="px-2 pt-2 pb-1 sm:text-xs font-medium text-muted-foreground">
            Sort threads
          </div>
          <MenuRadioGroup
            value={threadSortOrder}
            onValueChange={(value) => {
              onThreadSortOrderChange(value as SidebarThreadSortOrder);
            }}
          >
            {(
              Object.entries(SIDEBAR_THREAD_SORT_LABELS) as Array<[SidebarThreadSortOrder, string]>
            ).map(([value, label]) => (
              <MenuRadioItem key={value} value={value}>
                {label}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuGroup>
        <MenuGroup>
          <div className="px-2 pt-2 pb-1 text-muted-foreground sm:text-xs font-medium">
            Visible threads
          </div>
          <div className="px-2 py-1">
            <NumberField
              aria-label="Visible thread count"
              className="w-28"
              max={MAX_SIDEBAR_THREAD_PREVIEW_COUNT}
              min={MIN_SIDEBAR_THREAD_PREVIEW_COUNT}
              onValueChange={handleThreadPreviewCountChange}
              size="sm"
              step={1}
              value={threadPreviewCount}
            >
              <NumberFieldGroup>
                <NumberFieldDecrement
                  aria-label="Decrease visible thread count"
                  className="[&_svg]:size-3.5"
                />
                <NumberFieldInput
                  aria-label="Visible thread count"
                  inputMode="numeric"
                  onKeyDownCapture={(event) => {
                    event.stopPropagation();
                  }}
                />
                <NumberFieldIncrement
                  aria-label="Increase visible thread count"
                  className="[&_svg]:size-3.5"
                />
              </NumberFieldGroup>
            </NumberField>
          </div>
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}

function SortableProjectItem({
  projectId,
  disabled = false,
  children,
}: {
  projectId: string;
  disabled?: boolean;
  children: (handleProps: SortableProjectHandleProps) => React.ReactNode;
}) {
  const {
    attributes,
    listeners,
    setActivatorNodeRef,
    setNodeRef,
    transform,
    transition,
    isDragging,
    isOver,
  } = useSortable({ id: projectId, disabled });
  return (
    <li
      ref={setNodeRef}
      style={{
        transform: CSS.Translate.toString(transform),
        transition,
      }}
      className={`group/menu-item relative rounded-md ${
        isDragging ? "z-20 opacity-80" : ""
      } ${isOver && !isDragging ? "ring-1 ring-inset ring-primary/40" : ""}`}
      data-sidebar="menu-item"
      data-slot="sidebar-menu-item"
    >
      {children({ attributes, listeners, setActivatorNodeRef })}
    </li>
  );
}

interface SidebarProjectsContentProps {
  showArm64IntelBuildWarning: boolean;
  arm64IntelBuildWarningDescription: string | null;
  desktopUpdateButtonAction: "download" | "install" | "none";
  desktopUpdateButtonDisabled: boolean;
  desktopUpdateActionPending: boolean;
  handleDesktopUpdateButtonClick: () => void;
  projectSortOrder: SidebarProjectSortOrder;
  threadSortOrder: SidebarThreadSortOrder;
  threadPreviewCount: SidebarThreadPreviewCount;
  openAddProject: () => void;
  isManualProjectSorting: boolean;
  projectDnDSensors: ReturnType<typeof useSensors>;
  projectCollisionDetection: CollisionDetection;
  handleProjectDragStart: (event: DragStartEvent) => void;
  handleProjectDragEnd: (event: DragEndEvent) => void;
  handleProjectDragCancel: (event: DragCancelEvent) => void;
  handleNewThread: ReturnType<typeof useNewThreadHandler>;
  archiveThread: ReturnType<typeof useThreadActions>["archiveThread"];
  deleteThread: ReturnType<typeof useThreadActions>["deleteThread"];
  markThreadUnread: ReturnType<typeof useThreadActions>["markThreadUnread"];
  sortedProjects: readonly SidebarProjectSnapshot[];
  sortedProjectKeys: string[];
  expandedThreadListsByProject: ReadonlySet<string>;
  activeRouteProjectKey: string | null;
  routeThreadKey: string | null;
  openPullRequestsInRightPanel: boolean;
  newThreadShortcutLabel: string | null;
  commandPaletteShortcutLabel: string | null;
  threadJumpLabelByKey: ReadonlyMap<string, string>;
  expandThreadListForProject: (projectKey: string) => void;
  collapseThreadListForProject: (projectKey: string) => void;
  dragInProgressRef: React.RefObject<boolean>;
  suppressProjectClickAfterDragRef: React.RefObject<boolean>;
  suppressProjectClickForContextMenuRef: React.RefObject<boolean>;
  projectsLength: number;
}

const SidebarProjectsContent = memo(function SidebarProjectsContent(
  props: SidebarProjectsContentProps,
) {
  const {
    showArm64IntelBuildWarning,
    arm64IntelBuildWarningDescription,
    desktopUpdateButtonAction,
    desktopUpdateButtonDisabled,
    desktopUpdateActionPending,
    handleDesktopUpdateButtonClick,
    projectSortOrder,
    threadSortOrder,
    threadPreviewCount,
    openAddProject,
    isManualProjectSorting,
    projectDnDSensors,
    projectCollisionDetection,
    handleProjectDragStart,
    handleProjectDragEnd,
    handleProjectDragCancel,
    handleNewThread,
    archiveThread,
    deleteThread,
    markThreadUnread,
    sortedProjects,
    sortedProjectKeys,
    expandedThreadListsByProject,
    activeRouteProjectKey,
    routeThreadKey,
    openPullRequestsInRightPanel,
    newThreadShortcutLabel,
    commandPaletteShortcutLabel,
    threadJumpLabelByKey,
    expandThreadListForProject,
    collapseThreadListForProject,
    dragInProgressRef,
    suppressProjectClickAfterDragRef,
    suppressProjectClickForContextMenuRef,
    projectsLength,
  } = props;

  const handleProjectSortOrderChange = (sortOrder: SidebarProjectSortOrder) => {
    updateClientSettings({ sidebarProjectSortOrder: sortOrder });
  };
  const handleThreadSortOrderChange = (sortOrder: SidebarThreadSortOrder) => {
    updateClientSettings({ sidebarThreadSortOrder: sortOrder });
  };
  const handleThreadPreviewCountChange = (count: SidebarThreadPreviewCount) => {
    updateClientSettings({ sidebarThreadPreviewCount: count });
  };

  return (
    <SidebarContent
      fixedHeader={
        <SidebarGroup className="z-[1]">
          <SidebarMenu>
            <SidebarMenuItem>
              <CommandDialogTrigger
                render={<SidebarMenuButton data-testid="command-palette-trigger" />}
              >
                <SearchIcon />
                <span className="flex-1 truncate">Search</span>
                {commandPaletteShortcutLabel ? <Kbd>{commandPaletteShortcutLabel}</Kbd> : null}
              </CommandDialogTrigger>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarGroup>
      }
    >
      {showArm64IntelBuildWarning && arm64IntelBuildWarningDescription ? (
        <SidebarGroup>
          <Alert variant="warning">
            <TriangleAlertIcon />
            <AlertTitle>Intel build on Apple Silicon</AlertTitle>
            <AlertDescription>{arm64IntelBuildWarningDescription}</AlertDescription>
            {desktopUpdateButtonAction !== "none" ? (
              <AlertAction>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={desktopUpdateButtonDisabled || desktopUpdateActionPending}
                  onClick={handleDesktopUpdateButtonClick}
                >
                  {desktopUpdateButtonAction === "download"
                    ? "Download ARM build"
                    : "Install ARM build"}
                </Button>
              </AlertAction>
            ) : null}
          </Alert>
        </SidebarGroup>
      ) : null}
      <LocalSecondaryStatus />
      <SidebarGroup>
        <div className="mb-1 flex items-center justify-between pl-2 pr-1.5">
          <span className="text-xs font-medium text-sidebar-muted-foreground/80">Projects</span>
          <div className="flex items-center gap-1">
            <ProjectSortMenu
              projectSortOrder={projectSortOrder}
              threadSortOrder={threadSortOrder}
              threadPreviewCount={threadPreviewCount}
              onProjectSortOrderChange={handleProjectSortOrderChange}
              onThreadSortOrderChange={handleThreadSortOrderChange}
              onThreadPreviewCountChange={handleThreadPreviewCountChange}
            />
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label="Add project"
                    data-testid="sidebar-add-project-trigger"
                    onClick={openAddProject}
                  />
                }
              >
                <FolderPlusIcon className="size-3.5" />
              </TooltipTrigger>
              <TooltipPopup side="right">Add project</TooltipPopup>
            </Tooltip>
          </div>
        </div>

        {isManualProjectSorting ? (
          <DndContext
            sensors={projectDnDSensors}
            collisionDetection={projectCollisionDetection}
            modifiers={PROJECT_DND_MODIFIERS}
            onDragStart={handleProjectDragStart}
            onDragEnd={handleProjectDragEnd}
            onDragCancel={handleProjectDragCancel}
          >
            <SidebarMenu>
              <SortableContext items={sortedProjectKeys} strategy={verticalListSortingStrategy}>
                {sortedProjects.map((project) => (
                  <SortableProjectItem key={project.projectKey} projectId={project.projectKey}>
                    {(dragHandleProps) => (
                      <SidebarProjectItem
                        project={project}
                        isThreadListExpanded={expandedThreadListsByProject.has(project.projectKey)}
                        activeRouteThreadKey={
                          activeRouteProjectKey === project.projectKey ? routeThreadKey : null
                        }
                        openPullRequestsInRightPanel={openPullRequestsInRightPanel}
                        newThreadShortcutLabel={newThreadShortcutLabel}
                        handleNewThread={handleNewThread}
                        archiveThread={archiveThread}
                        deleteThread={deleteThread}
                        markThreadUnread={markThreadUnread}
                        threadJumpLabelByKey={threadJumpLabelByKey}
                        expandThreadListForProject={expandThreadListForProject}
                        collapseThreadListForProject={collapseThreadListForProject}
                        dragInProgressRef={dragInProgressRef}
                        suppressProjectClickAfterDragRef={suppressProjectClickAfterDragRef}
                        suppressProjectClickForContextMenuRef={
                          suppressProjectClickForContextMenuRef
                        }
                        isManualProjectSorting={isManualProjectSorting}
                        dragHandleProps={dragHandleProps}
                      />
                    )}
                  </SortableProjectItem>
                ))}
              </SortableContext>
            </SidebarMenu>
          </DndContext>
        ) : (
          <SidebarMenu>
            {sortedProjects.map((project) => (
              <SidebarProjectListRow
                key={project.projectKey}
                project={project}
                isThreadListExpanded={expandedThreadListsByProject.has(project.projectKey)}
                activeRouteThreadKey={
                  activeRouteProjectKey === project.projectKey ? routeThreadKey : null
                }
                openPullRequestsInRightPanel={openPullRequestsInRightPanel}
                newThreadShortcutLabel={newThreadShortcutLabel}
                handleNewThread={handleNewThread}
                archiveThread={archiveThread}
                deleteThread={deleteThread}
                markThreadUnread={markThreadUnread}
                threadJumpLabelByKey={threadJumpLabelByKey}
                expandThreadListForProject={expandThreadListForProject}
                collapseThreadListForProject={collapseThreadListForProject}
                dragInProgressRef={dragInProgressRef}
                suppressProjectClickAfterDragRef={suppressProjectClickAfterDragRef}
                suppressProjectClickForContextMenuRef={suppressProjectClickForContextMenuRef}
                isManualProjectSorting={isManualProjectSorting}
                dragHandleProps={null}
              />
            ))}
          </SidebarMenu>
        )}

        {projectsLength === 0 && (
          <div className="px-2 pt-4 text-center text-secondary-label text-xs">No projects yet</div>
        )}
      </SidebarGroup>
    </SidebarContent>
  );
});

const PROJECT_POINTER_SENSOR_OPTIONS = { activationConstraint: { distance: 6 } };
const PROJECT_DND_MODIFIERS = [restrictToVerticalAxis, restrictToFirstScrollableAncestor];

const projectCollisionDetection: CollisionDetection = (args) => {
  const pointerCollisions = pointerWithin(args);
  if (pointerCollisions.length > 0) {
    return pointerCollisions;
  }

  return closestCorners(args);
};

function openAddProjectCommandPalette() {
  openCommandPalette({ open: "add-project" });
}

// Project and thread derivations live in their own hooks so they reach
// LegacySidebar frozen and cached on their real inputs; inline, its later hook
// calls made the compiler recompute them, and the props of every row with them.
function useLegacySidebarProjects() {
  const projects = useProjects();
  const projectOrder = useUiStateStore((store) => store.projectOrder);
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environmentLabelById = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );
  const desktopLocalEnvironmentIds = new Set(
    environments
      .filter((environment) => isDesktopLocalConnectionTarget(environment.entry.target))
      .map((environment) => environment.environmentId),
  );
  const wslEnvironmentIds = new Set(
    environments
      .filter(
        (environment) =>
          desktopLocalBackendId(environment.entry.target)?.startsWith("wsl:") === true,
      )
      .map((environment) => environment.environmentId),
  );
  const orderedProjects = orderItemsByPreferredIds({
    items: sortProjectsByCreation(projects),
    preferredIds: projectOrder,
    getId: getProjectOrderKey,
    getPreferenceIds: (project) => [
      getProjectOrderKey(project),
      legacyProjectCwdPreferenceKey(project.workspaceRoot),
    ],
  });
  const physicalToLogicalKey = buildPhysicalToLogicalProjectKeyMap({
    projects: orderedProjects,
    settings: projectGroupingSettings,
    primaryEnvironmentId,
  });
  const projectPhysicalKeyByScopedRef = new Map(
    orderedProjects.map((project) => [
      scopedProjectKey(scopeProjectRef(project.environmentId, project.id)),
      derivePhysicalProjectKey(project),
    ]),
  );
  const sidebarProjects: SidebarProjectSnapshot[] = buildSidebarProjectSnapshots({
    projects: orderedProjects,
    settings: projectGroupingSettings,
    primaryEnvironmentId,
    resolveEnvironmentLabel: (environmentId) => environmentLabelById.get(environmentId) ?? null,
    isDesktopLocalEnvironment: (environmentId) => desktopLocalEnvironmentIds.has(environmentId),
    isWslEnvironment: (environmentId) => wslEnvironmentIds.has(environmentId),
  });
  return {
    projectsLength: projects.length,
    orderedProjects,
    physicalToLogicalKey,
    projectPhysicalKeyByScopedRef,
    sidebarProjects,
  };
}

// Kept apart from useLegacySidebarProjects so a thread change re-sorts the
// projects without rebuilding their snapshots, which every project row keys on.
function useSortedLegacySidebarProjects(input: {
  sidebarProjects: readonly SidebarProjectSnapshot[];
  sidebarProjectSortOrder: SidebarProjectSortOrder;
}) {
  const { sidebarProjects, sidebarProjectSortOrder } = input;
  const sidebarThreads = useThreadShells();
  const delegatedUnderParent = useDelegatedUnderParent();
  const sortedProjects = sortSidebarV2ProjectGroups(
    sidebarProjects,
    sidebarThreads,
    sidebarProjectSortOrder,
    delegatedUnderParent,
  );
  return {
    sortedProjects,
    sortedProjectKeys: sortedProjects.map((project) => project.projectKey),
  };
}

function useLegacySidebarThreads(input: {
  sortedProjects: readonly SidebarProjectSnapshot[];
  physicalToLogicalKey: ReadonlyMap<string, string>;
  projectPhysicalKeyByScopedRef: ReadonlyMap<string, string>;
  routeThreadKey: string | null;
  sidebarThreadSortOrder: SidebarThreadSortOrder;
  sidebarThreadPreviewCount: number;
  expandedThreadListsByProject: ReadonlySet<string>;
}) {
  const {
    sortedProjects,
    physicalToLogicalKey,
    projectPhysicalKeyByScopedRef,
    routeThreadKey,
    sidebarThreadSortOrder,
    sidebarThreadPreviewCount,
    expandedThreadListsByProject,
  } = input;
  const sidebarThreads = useThreadShells();
  const snoozeClock = useSnoozeWakeClock(sidebarThreads);
  const projectExpandedById = useUiStateStore((store) => store.projectExpandedById);
  const collapsedFolders = useThreadFolderExpansion((state) => state.collapsed);
  const sidebarThreadByKey = new Map(
    sidebarThreads.map(
      (thread) =>
        [scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)), thread] as const,
    ),
  );
  const logicalProjectKeyForThread = (thread: SidebarThreadSummary) => {
    const physicalKey =
      projectPhysicalKeyByScopedRef.get(
        scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId)),
      ) ?? scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId));
    return physicalToLogicalKey.get(physicalKey) ?? physicalKey;
  };
  const activeRouteThread = routeThreadKey ? sidebarThreadByKey.get(routeThreadKey) : undefined;
  const activeRouteProjectKey = activeRouteThread
    ? logicalProjectKeyForThread(activeRouteThread)
    : null;
  const threadsByProjectKey = new Map<string, SidebarThreadSummary[]>();
  for (const thread of sidebarThreads) {
    const logicalKey = logicalProjectKeyForThread(thread);
    const existing = threadsByProjectKey.get(logicalKey);
    if (existing) {
      existing.push(thread);
    } else {
      threadsByProjectKey.set(logicalKey, [thread]);
    }
  }
  const visibleSidebarThreadKeys = sortedProjects.flatMap((project) => {
    const { folders, folderByThreadKey } = buildSidebarThreadFolders(project.memberProjects);
    const { active: activeThreads, settled: settledThreads } = buildProjectThreadOrder(
      (threadsByProjectKey.get(project.projectKey) ?? []).filter(
        (thread) => thread.archivedAt === null,
      ),
      sidebarThreadSortOrder,
      folderByThreadKey,
      new Date(snoozeClock).toISOString(),
    );
    const projectExpanded = resolveProjectExpanded(
      projectExpandedById,
      projectExpansionPreferenceKeys(project),
    );
    // A collapsed project shows no threads, not even the open one.
    if (!projectExpanded) {
      return [];
    }
    // Snoozed and unfiled settled threads sit in collapsed groups, so they get no jump slots.
    const activeThreadKey = routeThreadKey ?? undefined;
    const isThreadListExpanded = expandedThreadListsByProject.has(project.projectKey);
    const unfiled = activeThreads.filter(
      (thread) =>
        !folderByThreadKey.has(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))),
    );
    const hasOverflowingThreads = unfiled.some(
      (thread, index) =>
        index >= sidebarThreadPreviewCount &&
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) !== activeThreadKey,
    );
    const previewCount =
      isThreadListExpanded || !hasOverflowingThreads ? unfiled.length : sidebarThreadPreviewCount;
    const folderThreads = folders.flatMap((entry) =>
      collapsedFolders.has(entry.key)
        ? []
        : [...activeThreads, ...settledThreads].filter(
            (thread) =>
              folderByThreadKey.get(
                scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
              ) === entry.key,
          ),
    );
    return [
      ...folderThreads.map((thread) =>
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      ),
      ...unfiled.flatMap((thread, index) => {
        const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
        return index < previewCount || threadKey === activeThreadKey ? [threadKey] : [];
      }),
    ];
  });
  const threadJumpCommandByKey = new Map<
    string,
    NonNullable<ReturnType<typeof threadJumpCommandForIndex>>
  >();
  for (const [visibleThreadIndex, threadKey] of visibleSidebarThreadKeys.entries()) {
    const jumpCommand = threadJumpCommandForIndex(visibleThreadIndex);
    if (!jumpCommand) {
      break;
    }
    threadJumpCommandByKey.set(threadKey, jumpCommand);
  }
  const prewarmedSidebarThreadRefs = getSidebarThreadIdsToPrewarm(visibleSidebarThreadKeys).flatMap(
    (threadKey) => {
      const ref = parseScopedThreadKey(threadKey);
      return ref ? [ref] : [];
    },
  );
  return {
    sidebarThreadByKey,
    activeRouteProjectKey,
    visibleSidebarThreadKeys,
    threadJumpCommandByKey,
    threadJumpThreadKeys: [...threadJumpCommandByKey.keys()],
    prewarmedSidebarThreadRefs,
  };
}

export default function LegacySidebar({ routeReveal }: { routeReveal: SidebarRouteReveal }) {
  const reorderProjects = useUiStateStore((store) => store.reorderProjects);
  const navigate = useNavigate();
  const sidebarThreadSortOrder = useClientSettings((s) => s.sidebarThreadSortOrder);
  const sidebarProjectSortOrder = useClientSettings((s) => s.sidebarProjectSortOrder);
  const sidebarThreadPreviewCount = useClientSettings((s) => s.sidebarThreadPreviewCount);
  const handleNewThread = useNewThreadHandler();
  const { archiveThread, deleteThread, markThreadUnread } = useThreadActions();
  const { isMobile, setOpenMobile } = useSidebar();
  const routeTarget = useThreadRouteTarget();
  const routeDraftThread = useComposerDraftStore((store) =>
    routeTarget?.kind === "draft" ? store.getDraftSession(routeTarget.draftId) : null,
  );
  const routeThreadRef = resolveActiveThreadRouteRef(routeTarget, routeDraftThread);
  const routeThreadKey = routeThreadRef ? scopedThreadKey(routeThreadRef) : null;
  const routeTerminalOpen = useTerminalUiStateStore((state) =>
    routeThreadRef
      ? selectThreadTerminalUiState(state.terminalUiStateByThreadKey, routeThreadRef).terminalOpen
      : false,
  );
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const [expandedThreadListsByProject, setExpandedThreadListsByProject] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const dragInProgressRef = useRef(false);
  const suppressProjectClickAfterDragRef = useRef(false);
  const suppressProjectClickForContextMenuRef = useRef(false);
  const desktopUpdateState = useDesktopUpdateState();
  const [desktopUpdateActionPending, setDesktopUpdateActionPending] = useState(false);
  const clearSelection = useThreadSelectionStore((s) => s.clearSelection);
  const platform = navigator.platform;
  const {
    projectsLength,
    orderedProjects,
    physicalToLogicalKey,
    projectPhysicalKeyByScopedRef,
    sidebarProjects,
  } = useLegacySidebarProjects();
  const { sortedProjects, sortedProjectKeys } = useSortedLegacySidebarProjects({
    sidebarProjects,
    sidebarProjectSortOrder,
  });
  const {
    sidebarThreadByKey,
    activeRouteProjectKey,
    visibleSidebarThreadKeys,
    threadJumpCommandByKey,
    threadJumpThreadKeys,
    prewarmedSidebarThreadRefs,
  } = useLegacySidebarThreads({
    sortedProjects,
    physicalToLogicalKey,
    projectPhysicalKeyByScopedRef,
    routeThreadKey,
    sidebarThreadSortOrder,
    sidebarThreadPreviewCount,
    expandedThreadListsByProject,
  });
  // History and the command palette can open a thread scrolled out of view,
  // and a remount starts the list at the top, so each route change and each
  // mount scroll to the open thread once. Its row can mount after the route
  // does, once its environment's shells arrive, so the reveal waits for it.
  const mountRevealOwed = useRef(true);
  const routeRowRendered =
    routeThreadKey !== null && visibleSidebarThreadKeys.includes(routeThreadKey);
  const revealRouteRow = useStableCallback(() => {
    const pendingKey = pendingSidebarRouteReveal(routeReveal, routeThreadKey);
    if (pendingKey === null && (!mountRevealOwed.current || routeThreadKey === null)) return;
    const activeRow = document.querySelector(
      '[data-sidebar="content"] [data-thread-item] [data-active="true"]',
    );
    if (!activeRow) return;
    completeSidebarRouteReveal(routeReveal);
    mountRevealOwed.current = false;
    activeRow.scrollIntoView({ block: "nearest" });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the routed thread's DOM row into view once it renders
  useEffect(revealRouteRow, [revealRouteRow, routeThreadKey, routeRowRendered]);
  const newThreadShortcutLabelOptions = {
    platform,
    context: {
      terminalFocus: false,
      terminalOpen: false,
    },
  };
  const newThreadShortcutLabel =
    shortcutLabelForCommand(keybindings, "chat.newLocal", newThreadShortcutLabelOptions) ??
    shortcutLabelForCommand(keybindings, "chat.new", newThreadShortcutLabelOptions);

  const navigateToThread = (threadRef: ScopedThreadRef) => {
    if (useThreadSelectionStore.getState().selectedThreadKeys.size > 0) {
      clearSelection();
    }
    if (isMobile) {
      setOpenMobile(false);
    }
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  };

  const projectDnDSensors = useSensors(useSensor(PointerSensor, PROJECT_POINTER_SENSOR_OPTIONS));

  // DndContext keeps these across a drag, so they keep one identity and read the
  // latest projects when called.
  const handleProjectDragEnd = useStableCallback((event: DragEndEvent) => {
    if (sidebarProjectSortOrder !== "manual") {
      dragInProgressRef.current = false;
      return;
    }
    dragInProgressRef.current = false;
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const activeProject = sidebarProjects.find((project) => project.projectKey === active.id);
    const overProject = sidebarProjects.find((project) => project.projectKey === over.id);
    if (!activeProject || !overProject) return;
    const activeMemberKeys = activeProject.memberProjects.map(
      (member) => member.physicalProjectKey,
    );
    const overMemberKeys = overProject.memberProjects.map((member) => member.physicalProjectKey);
    reorderProjects(orderedProjects.map(getProjectOrderKey), activeMemberKeys, overMemberKeys);
  });

  const handleProjectDragStart = useStableCallback((_event: DragStartEvent) => {
    if (sidebarProjectSortOrder !== "manual") {
      return;
    }
    dragInProgressRef.current = true;
    suppressProjectClickAfterDragRef.current = true;
  });

  const handleProjectDragCancel = (_event: DragCancelEvent) => {
    dragInProgressRef.current = false;
  };

  const isManualProjectSorting = sidebarProjectSortOrder === "manual";
  // Built before the modifier-dependent shortcut context so the compiler gives it
  // its own cache; every project row keys on this map.
  const threadJumpLabelByKey = buildThreadJumpLabelMap({
    keybindings,
    platform,
    terminalOpen: routeTerminalOpen,
    threadJumpCommandByKey,
  });
  const showThreadJumpHints = useThreadJumpHintsVisible(keybindings, routeThreadRef);
  const visibleThreadJumpLabelByKey = showThreadJumpHints
    ? threadJumpLabelByKey
    : EMPTY_THREAD_JUMP_LABELS;
  const orderedSidebarThreadKeys = visibleSidebarThreadKeys;

  const onWindowKeyDown = useEffectEvent((event: globalThis.KeyboardEvent) => {
    const shortcutContext = {
      terminalFocus: isTerminalFocused(),
      terminalOpen: routeTerminalOpen,
      modelPickerOpen: isModelPickerOpen(),
    };

    if (event.defaultPrevented || event.repeat || isCommandPaletteOpen() || isModelPickerOpen()) {
      return;
    }

    const command = resolveShortcutCommand(event, keybindings, {
      platform,
      context: shortcutContext,
    });
    const traversalDirection = threadTraversalDirectionFromCommand(command);
    if (traversalDirection !== null) {
      const targetThreadKey = resolveAdjacentThreadId({
        threadIds: orderedSidebarThreadKeys,
        currentThreadId: routeThreadKey,
        direction: traversalDirection,
      });
      if (!targetThreadKey) {
        return;
      }
      const targetThread = sidebarThreadByKey.get(targetThreadKey);
      if (!targetThread) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      navigateToThread(scopeThreadRef(targetThread.environmentId, targetThread.id));
      return;
    }

    const jumpIndex = threadJumpIndexFromCommand(command ?? "");
    if (jumpIndex === null) {
      return;
    }

    const targetThreadKey = threadJumpThreadKeys[jumpIndex];
    if (!targetThreadKey) {
      return;
    }
    const targetThread = sidebarThreadByKey.get(targetThreadKey);
    if (!targetThread) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    navigateToThread(scopeThreadRef(targetThread.environmentId, targetThread.id));
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to window keydown for thread navigation shortcuts
  useEffect(() => {
    const handleWindowKeyDown = (event: globalThis.KeyboardEvent) => onWindowKeyDown(event);
    window.addEventListener("keydown", handleWindowKeyDown);
    return () => {
      window.removeEventListener("keydown", handleWindowKeyDown);
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to window mousedown to clear the thread selection on outside clicks
  useEffect(() => {
    const onMouseDown = (event: globalThis.MouseEvent) => {
      if (!useThreadSelectionStore.getState().hasSelection()) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (!shouldClearThreadSelectionOnMouseDown(target)) return;
      clearSelection();
    };

    window.addEventListener("mousedown", onMouseDown);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
    };
  }, [clearSelection]);

  const desktopUpdateButtonDisabled = isDesktopUpdateButtonDisabled(desktopUpdateState);
  const desktopUpdateButtonAction = desktopUpdateState
    ? resolveDesktopUpdateButtonAction(desktopUpdateState)
    : "none";
  const showArm64IntelBuildWarning =
    isElectron && shouldShowArm64IntelBuildWarning(desktopUpdateState);
  const arm64IntelBuildWarningDescription =
    desktopUpdateState && showArm64IntelBuildWarning
      ? getArm64IntelBuildWarningDescription(desktopUpdateState)
      : null;
  const commandPaletteShortcutLabel = isMobile
    ? null
    : shortcutLabelForCommand(keybindings, "commandPalette.toggle", newThreadShortcutLabelOptions);
  const handleDesktopUpdateButtonClick = async () => {
    const bridge = window.desktopBridge;
    if (!bridge || !desktopUpdateState) return;
    if (
      desktopUpdateButtonDisabled ||
      desktopUpdateButtonAction === "none" ||
      desktopUpdateActionPending
    ) {
      return;
    }

    setDesktopUpdateActionPending(true);

    if (desktopUpdateButtonAction === "download") {
      void bridge
        .downloadUpdate()
        .then((result) => {
          if (result.completed) {
            showDesktopUpdateDownloadedToast(bridge, result.state);
          }
          if (!shouldToastDesktopUpdateActionResult(result)) return;
          const actionError = getDesktopUpdateActionError(result);
          if (!actionError) return;
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Could not download update",
              description: actionError,
            }),
          );
        })
        .catch((error) => {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Could not start update download",
              description: error instanceof Error ? error.message : "An unexpected error occurred.",
            }),
          );
        })
        .finally(() => setDesktopUpdateActionPending(false));
      return;
    }

    if (desktopUpdateButtonAction === "install") {
      let confirmed = false;
      try {
        confirmed = await ensureLocalApi().dialogs.confirm(
          getDesktopUpdateInstallConfirmationMessage(desktopUpdateState),
        );
      } catch (error) {
        setDesktopUpdateActionPending(false);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not confirm update",
            description: error instanceof Error ? error.message : "Update confirmation failed.",
          }),
        );
        return;
      }
      if (!confirmed) {
        setDesktopUpdateActionPending(false);
        return;
      }
      void bridge
        .installUpdate()
        .then((result) => {
          if (!shouldToastDesktopUpdateActionResult(result)) return;
          const actionError = getDesktopUpdateActionError(result);
          if (!actionError) return;
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Could not install update",
              description: actionError,
            }),
          );
        })
        .catch((error) => {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Could not install update",
              description: error instanceof Error ? error.message : "An unexpected error occurred.",
            }),
          );
        })
        .finally(() => setDesktopUpdateActionPending(false));
    }
  };

  const expandThreadListForProject = (projectKey: string) => {
    setExpandedThreadListsByProject((current) => {
      if (current.has(projectKey)) return current;
      const next = new Set(current);
      next.add(projectKey);
      return next;
    });
  };

  const collapseThreadListForProject = (projectKey: string) => {
    setExpandedThreadListsByProject((current) => {
      if (!current.has(projectKey)) return current;
      const next = new Set(current);
      next.delete(projectKey);
      return next;
    });
  };

  return (
    <>
      {prewarmedSidebarThreadRefs.map((threadRef) => (
        <SidebarThreadDetailPrewarmer key={scopedThreadKey(threadRef)} threadRef={threadRef} />
      ))}
      <SidebarChromeHeader isElectron={isElectron} />

      <SidebarProjectsContent
        showArm64IntelBuildWarning={showArm64IntelBuildWarning}
        arm64IntelBuildWarningDescription={arm64IntelBuildWarningDescription}
        desktopUpdateButtonAction={desktopUpdateButtonAction}
        desktopUpdateButtonDisabled={desktopUpdateButtonDisabled}
        desktopUpdateActionPending={desktopUpdateActionPending}
        handleDesktopUpdateButtonClick={handleDesktopUpdateButtonClick}
        projectSortOrder={sidebarProjectSortOrder}
        threadSortOrder={sidebarThreadSortOrder}
        threadPreviewCount={sidebarThreadPreviewCount}
        openAddProject={openAddProjectCommandPalette}
        isManualProjectSorting={isManualProjectSorting}
        projectDnDSensors={projectDnDSensors}
        projectCollisionDetection={projectCollisionDetection}
        handleProjectDragStart={handleProjectDragStart}
        handleProjectDragEnd={handleProjectDragEnd}
        handleProjectDragCancel={handleProjectDragCancel}
        handleNewThread={handleNewThread}
        archiveThread={archiveThread}
        deleteThread={deleteThread}
        markThreadUnread={markThreadUnread}
        sortedProjects={sortedProjects}
        sortedProjectKeys={sortedProjectKeys}
        expandedThreadListsByProject={expandedThreadListsByProject}
        activeRouteProjectKey={activeRouteProjectKey}
        routeThreadKey={routeThreadKey}
        openPullRequestsInRightPanel={routeThreadRef !== null}
        newThreadShortcutLabel={newThreadShortcutLabel}
        commandPaletteShortcutLabel={commandPaletteShortcutLabel}
        threadJumpLabelByKey={visibleThreadJumpLabelByKey}
        expandThreadListForProject={expandThreadListForProject}
        collapseThreadListForProject={collapseThreadListForProject}
        dragInProgressRef={dragInProgressRef}
        suppressProjectClickAfterDragRef={suppressProjectClickAfterDragRef}
        suppressProjectClickForContextMenuRef={suppressProjectClickForContextMenuRef}
        projectsLength={projectsLength}
      />
      <SidebarChromeFooter />
    </>
  );
}
