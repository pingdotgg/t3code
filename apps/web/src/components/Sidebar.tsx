import { t, msg, tn } from "~/i18n";
import {
  THREAD_LIST_STATUS_LABELS,
  ThreadListStatusFilter,
} from "@t3tools/client-runtime/state/thread-status";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";
import {
  threadTagFilterOptions,
  toggleThreadTagSelection,
} from "@t3tools/client-runtime/state/thread-tag-filter";
import {
  sortThreadList,
  type ThreadLastActivityOrder,
  THREAD_LIST_SORT_LABELS,
  ThreadListSort,
} from "@t3tools/client-runtime/state/thread-sort";
import { Checkbox } from "./ui/checkbox";
import { readThreadTagsMenuState, useThreadTagActions } from "../hooks/useThreadTagActions";
import { useAtomCommand } from "../state/use-atom-command";
import {
  threadPreferenceCommand,
  threadPreferenceMenuItems,
} from "@t3tools/client-runtime/thread-preferences";
import { randomUUID } from "../lib/utils";

import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import { readLoadedChatParentRef } from "../lib/chatParent";
import { attachSidebarTree } from "../lib/sidebarTree";
import { type EnvironmentId, type ScopedProjectRef } from "@t3tools/contracts";
import { type EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import { SidebarNeedsYouPanel } from "./sidebar/SidebarNeedsYouPanel";
import {
  AutomationRepairRows,
  SidebarNeedsYouSystemGroup,
} from "./sidebar/SidebarNeedsYouSystemGroup";
import { useOperatorBlockers } from "./sidebar/useOperatorBlockers";
import {
  needsYouFocusTargetProps,
  useNeedsYouFocusFallback,
} from "./sidebar/useNeedsYouFocusFallback";
import { useSignInWalk } from "./sidebar/useSignInWalk";
import { FinishedNotSeenRow, NeedsYouBoxRow } from "./sidebar/NeedsYouBoxRow";
import { markCaughtUp, useAway } from "./sidebar/whileAwayPresence";
import {
  dropThreadContext,
  endThreadContextDrag,
  moveThreadContextDrag as moveThreadContextDragGhost,
} from "./chat/threadContextDrag";
import { archiveThreadWithConfirm } from "../lib/archiveThreadWithConfirm";
import { discardComposerDraft } from "../lib/discardComposerDraft";
import { requestCustomSnooze } from "./CustomSnoozeDialog";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { chatParentRef } from "@t3tools/client-runtime/chat-origin";
import {
  SIDEBAR_CHAT_NESTING,
  sidebarChatRows,
  sidebarChatFamilies,
  type SidebarChatRow,
  setSidebarChatFamilyFocus,
  useSidebarChatFamilyFocus,
} from "./sidebar/sidebarChatFamilyFilter";
import { chatParentOpenStateAtom, setChatParentOpen } from "@t3tools/client-runtime/chat-nesting";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { offersSidebarMachineGrouping } from "@t3tools/contracts/settings";
import {
  DndContext,
  getScrollableAncestors,
  useSensor,
  useSensors,
  type AutoScrollOptions,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  type Modifier,
} from "@dnd-kit/core";
import { SortableContext } from "@dnd-kit/sortable";
import { restrictToFirstScrollableAncestor, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  canSnooze,
  effectiveSnoozed,
  threadWokeAt,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  collectAutomationRepairs,
  collectNeedsYouThreads,
  asLaunchingThread,
  createInboxReturnTracker,
  isThreadWorking,
  nextNeedsYouThread,
  threadAwaitsUser,
} from "@t3tools/client-runtime/state/thread-inbox";
import {
  collectFinishedNotSeen,
  summarizeWhileAway,
} from "@t3tools/client-runtime/state/needs-you-triage";
import { activeThreadSortKey, sortSettledThreads } from "@t3tools/client-runtime/state/thread-sort";
import {
  nextShownOrder,
  threadSearchMatchKey,
  threadSearchSubject,
  type ShownOrder,
} from "@t3tools/client-runtime/state/thread-search";
import { foldSearchQuery, rankMessageMatches } from "@t3tools/shared/paletteSearch";
import { findForMessageMatch, openThreadFindOnQuery } from "./chat/threadFindStore";
import {
  threadRuntimeCanArchive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  parseScopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  threadFolderKeyOf,
  type ContextMenuSource,
  ProjectId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import {
  resolveListedAncestorThreadRef,
  settledFooterHiddenCount,
  olderSettledViewRequestSetters,
  type OlderSettledViewTargets,
  type OlderSettledScope,
} from "@t3tools/client-runtime/state/threads";

import {
  ArchiveIcon,
  CheckIcon,
  ChevronDownIcon,
  FolderIcon,
  PencilIcon,
  PlusIcon,
  SettingsIcon,
  TrashIcon,
} from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { type AnyRouter, useRouter } from "@tanstack/react-router";

import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  resolveShortcutCommand,
  shortcutLabelForCommand,
  threadJumpCommandForIndex,
  threadJumpIndexFromCommand,
  threadTraversalDirectionFromCommand,
} from "../keybindings";
import { isModelPickerOpen } from "../modelPickerVisibility";
import { isMacPlatform } from "~/lib/utils";
import { readLocalApi } from "../localApi";
import { configuredHostedAppUrl } from "../hostedPairing";
import { useSidebarPendingFileDropStore } from "../sidebarPendingFileDropStore";
import { SidebarFolderDrop } from "./sidebar/SidebarFolderDrop";
import {
  pickableProjectGroups,
  tierProjectGroups,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  buildSidebarProjectPickerEntries,
  projectGroupsSpanEnvironments,
  getSidebarProjectSettingsKey,
  type SidebarProjectGroupMember,
  type SidebarProjectSnapshot,
} from "../sidebarProjectGrouping";
import { resolveProjectExpanded, useUiStateStore } from "../uiStateStore";
import {
  getThreadKeysToDeselectAfterDelete,
  publishShownThreadKeys,
  useThreadSelectionStore,
} from "../threadSelectionStore";
import {
  canTurnThreadIntoProject,
  threadsHaveRunningChildren,
  useAcknowledgeThreadWoke,
  useThreadActions,
} from "../hooks/useThreadActions";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useOrderWhileOpen } from "../hooks/useOrderWhileOpen";
import { useProjectPin } from "../hooks/useProjectGroupUpdate";
import { useSidebarProjectGroups } from "../hooks/useSidebarProjectGroups";
import { isCommandPaletteOpen, openCommandPalette } from "../commandPaletteBus";
import { registerSettleAndAdvance } from "../settleAndAdvance";
import { resolveThreadActionProjectRef, startNewThreadFromContext } from "../lib/chatThreadActions";
import { canMoveProjectGroup, useMoveProjectGroup } from "../hooks/useProjectOrder";
import { updateClientSettings, useClientSettings, useSidebarGrouping } from "../hooks/useSettings";
import { useCopyToClipboard } from "../hooks/useCopyToClipboard";
import { useLocalStorage } from "../hooks/useLocalStorage";
import {
  useEnvironmentIdentities,
  useConnectedEnvironmentIds,
  useEnvironmentMachines,
  usePrimaryEnvironmentId,
} from "../state/environments";
import {
  readThreadNeedsYou,
  readThreadShell,
  useAllEnvironmentProjectSnapshotsReady,
  useDelegatedUnderParent,
  useProjects,
  useServerConfigs,
  useQuietThreadShells,
} from "../state/entities";
import { environmentPresentations } from "../state/presentation";
import { primaryServerKeybindingsAtom } from "../state/server";
import { environmentProjects } from "../state/projects";
import {
  environmentThreadShells,
  hiddenScheduledTaskThreadKeysAtom,
  savedThreadFoldersAtom,
  threadEnvironment,
} from "../state/threads";
import { useOlderSettledShelf, useOlderSettledShelfGrowth } from "../state/olderSettledShelf";
import { useThreadSearch } from "../state/queries";
import { threadTriagePermitted, useOrchestrationCommand } from "../state/use-orchestration-command";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { canShareWithGuestAtom } from "./chat/guestShareAvailability";
import { openGuestShareDialog } from "./chat/guestShareDialogState";
import {
  buildThreadRouteParams,
  resolveActiveThreadRouteRef,
  resolveThreadRouteTarget,
} from "../threadRoutes";
import type { SidebarThreadSummary } from "../types";
import { useRightPanelStore } from "../rightPanelStore";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { cn } from "~/lib/utils";
import { ProjectEnvironmentBadge } from "./ProjectEnvironmentBadge";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { ProjectRowActions } from "./ProjectComboboxRow";
import {
  buildDraftActionMenuItems,
  buildThreadActionMenuItems,
  buildThreadTagsMenuItem,
  buildThreadFolderMenuItem,
  isThreadFolderMenuAction,
  isThreadTriageAction,
  threadActionRequiresOperate,
} from "./threadActionMenu.logic";
import {
  readThreadFolderTargets,
  readThreadFolderEntries,
  readThreadFolderMenuState,
  useThreadFolderActions,
} from "../hooks/useThreadFolderActions";
import {
  resolveThreadFolders,
  anyEnvironmentSupportsThreadFolders,
  type ThreadFolderEntry,
} from "@t3tools/client-runtime/thread-folders";
import {
  applySidebarThreadDrop,
  filterSidebarV2VisibleThreads,
  groupSidebarThreadsByMachine,
  groupSidebarThreadsByMachineAndProject,
  groupSidebarThreadsByProject,
  resolveSidebarMachineFolderExpanded,
  resolveSidebarChosenScope,
  capSidebarFolderThreads,
  keepsSidebarFolderPreviewPlace,
  hasUnseenServerWake,
  matchesSidebarThreadFilters,
  sidebarSectionsListThread,
  SIDEBAR_FOLDER_PREVIEW_COUNT,
  sidebarFolderExpansionKeys,
  sidebarMachineFolderKey,
  sidebarMachineProjectFolderKey,
  sidebarUserFolderKey,
  partitionSidebarUserFolders,
  sidebarNestedParentRowId,
  buildBulkTitleRegenerationContextMenuItem,
  buildBulkPinContextMenuItem,
  buildBulkUnpinContextMenuItem,
  deleteSelectedThreadEntries,
  ADD_PROJECT_SCOPE_ITEM_VALUE,
  filterSidebarProjectScopeItems,
  firstValidTimestampMs,
  isSidebarNestedLinkClick,
  isTrailingDoubleClick,
  orderItemsByPreferredIds,
  planSidebarThreadDrop,
  reduceSidebarProjectScopeMenuState,
  resolveAdjacentThreadId,
  resolveSidebarSweepKeys,
  resolveSidebarDropTarget,
  resolveSidebarDropVerb,
  resolveSidebarFolderDropSlot,
  sidebarDragAutoScrollDelta,
  resolveSidebarThreadSection,
  resolveSidebarReorderableThreadKeys,
  resolveSidebarSelectableThreads,
  searchSidebarThreads,
  newThreadAsksForProject,
  resolveScopedNewThreadProjectRef,
  shouldNavigateAfterThreadPark,
  sidebarListItemId,
  sidebarThreadKeyAtY,
  sortInboxThreadsByReturn,
  sortPinnedThreadsForSidebar,
  sortThreadsForSidebar,
  sortWorkingThreadsBySend,
  useSidebarClock,
  resolveNextThreadAfterPark,
  threadShortcutContext,
  useThreadJumpHintsVisible,
  type SidebarListItem,
  type SidebarSection,
  sidebarDropOrders,
} from "./Sidebar.logic";
import {
  createSidebarCollisionDetection,
  createSidebarSortingStrategy,
  restrictBelowSidebarLabel,
} from "./Sidebar.drag";
import { SidebarPointerSensor } from "./Sidebar.pointer";
import { createSidebarListMotion } from "./Sidebar.motion";
import { createSidebarShiftGuard } from "./Sidebar.shiftGuard";
import {
  pickSnoozePreset,
  resolveSnoozePresets,
  snoozeWakeLabel,
  type SnoozePreset,
} from "./Sidebar.snooze";
import { ProjectFavicon } from "./ProjectFavicon";
import { deriveProviderEntriesByEnvironment } from "../providerInstances";
import { useStableCallback } from "../hooks/useStableCallback";
import {
  resolveSidebarRouteReveal,
  markSidebarRouteRevealWidened,
  type SidebarRouteReveal,
  useActiveRowReveal,
} from "./sidebar/routeReveal";
import { SETTLED_SHELF_EXPANDED_KEY } from "./sidebar/settledShelf";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { useReconnectEnvironment } from "../hooks/useReconnectEnvironment";
import { titleRegenerationToast } from "./threadTitleRegenerationToast";
import { copyThreadReference } from "../lib/copyThreadReference";
import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
import { Button } from "./ui/button";
import { isProjectPinShortcut, ProjectPinButton } from "./ProjectPinButton";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxSearchInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxTrigger,
  useComboboxFilter,
} from "./ui/combobox";
import { SidebarContent, SidebarGroup, useSidebar } from "./ui/sidebar";
import { SidebarChromeFooter } from "./sidebar/SidebarChrome";
import { SidebarHeaderIconButton, SidebarThreadHeader } from "./sidebar/SidebarThreadHeader";
import { TooltipScrollDismissArea } from "./ui/tooltip";
import {
  composerDraftHasUserContent,
  DraftId,
  useComposerDraftStore,
  usePromotingDraftThreadKeys,
} from "../composerDraftStore";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import {
  SidebarSearchResultRow,
  SortableThreadRow,
  type SidebarProviderEntry,
  type SidebarSweepAction,
} from "./sidebar/SidebarThreadRow";
import {
  draftTerminalLabel,
  SidebarDraftBlock,
  useDraftTerminalLabels,
  useSidebarDrafts,
} from "./sidebar/SidebarDraftBlock";
import { SidebarPinnedTasksBlock } from "./sidebar/SidebarPinnedTasks";
import { useSidebarMachines } from "./sidebar/useSidebarMachines";
import { publishSidebarFolderControls } from "./sidebar/sidebarFolderControls";
import { useLocallyUnreadThreadKeys } from "./sidebar/useLocallyUnreadThreadKeys";
import {
  SidebarFolderMoreRow,
  SidebarMachineFolderHeader,
  SidebarProjectFolderHeader,
  SidebarUserFolderHeader,
  sidebarFolderMoreRowId,
  sidebarFolderRowId,
  type SidebarFolderMoreState,
  type SidebarMachine,
} from "./sidebar/SidebarFolderHeader";
import { Switch } from "./ui/switch";
import { Toggle, ToggleGroup } from "./ui/toggle-group";
import {
  SidebarDragBoundary,
  SidebarNeedsYouHeader,
  SidebarNeedsYouLaterHeader,
  SidebarSectionHeader,
  SidebarSectionPlaceholder,
} from "./sidebar/SidebarListMarkers";

function sameSidebarProviderEntries(
  left: ReadonlyMap<string, SidebarProviderEntry>,
  right: ReadonlyMap<string, SidebarProviderEntry>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [instanceId, entry] of right) {
    const other = left.get(instanceId);
    if (
      other === undefined ||
      other.driverKind !== entry.driverKind ||
      other.enabled !== entry.enabled ||
      other.displayName !== entry.displayName ||
      other.accentColor !== entry.accentColor ||
      other.acpRegistryAgentId !== entry.acpRegistryAgentId ||
      other.acpRegistryIconUrl !== entry.acpRegistryIconUrl ||
      other.models !== entry.models
    ) {
      return false;
    }
  }
  return true;
}

// Resolve providers per environment because default instance ids collide across environments.
const sidebarProviderEntriesAtom = Atom.make((get) => {
  const providersByEnvironment = get(environmentPresentations.providersByEnvironmentAtom);
  const derived = deriveProviderEntriesByEnvironment(
    [...get(environmentPresentations.serverConfigsAtom)].map(
      ([environmentId, config]) =>
        [environmentId, providersByEnvironment.get(environmentId) ?? [], config.settings] as const,
    ),
  );
  const previous = Option.getOrNull(
    get.self<ReadonlyMap<string, ReadonlyMap<string, SidebarProviderEntry>>>(),
  );
  const next = new Map<string, ReadonlyMap<string, SidebarProviderEntry>>();
  let changed = previous === null || previous.size !== derived.size;
  for (const [environmentId, entries] of derived) {
    const prior = previous?.get(environmentId);
    if (prior !== undefined && sameSidebarProviderEntries(prior, entries)) {
      next.set(environmentId, prior);
    } else {
      next.set(environmentId, entries);
      changed = true;
    }
  }
  return !changed && previous !== null ? previous : next;
}).pipe(Atom.withLabel("sidebar-provider-entries"));

const EMPTY_PROVIDER_ENTRIES: ReadonlyMap<string, SidebarProviderEntry> = new Map();
const EMPTY_THREADS: readonly EnvironmentThreadShell[] = [];
const EMPTY_DRAFT_IDS: readonly DraftId[] = [];

const SETTLED_TAIL_INITIAL_COUNT = 10;
const SETTLED_TAIL_PAGE_COUNT = 25;
const PINNED_SHELF_EXPANDED_KEY = "t3code:sidebar:pinned-expanded";
const SNOOZED_SHELF_EXPANDED_KEY = "t3code:sidebar:snoozed-expanded";
const WORKING_SHELF_EXPANDED_KEY = "t3code:sidebar:working-expanded";

const inboxReturns = createInboxReturnTracker();

type SidebarOptimisticDrop = {
  readonly key: string;
  readonly sourceSection: SidebarSection;
  readonly section: "pinned" | "active" | "settled";
  readonly occurredAt: string;
  readonly clearsSnooze: boolean;
  readonly order: readonly string[] | null;
  readonly keysAtDrop: ReadonlyMap<string, string | null>;
  readonly assignedKeys: ReadonlyMap<string, string>;
};

const SidebarTagFilter = Schema.Array(Schema.String);

interface SidebarThreadPartitionInput {
  readonly statusFilter: ThreadListStatusFilter;
  readonly tagFilter: ReadonlySet<string>;
  readonly sort: ThreadListSort;
  readonly lastActivityOrder: ThreadLastActivityOrder;
  readonly locallyUnreadKeys: ReadonlySet<string>;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  /** Tasks linked environments run for a listed thread; they show under it. */
  readonly delegatedUnderParent: ReadonlySet<string>;
  /** Threads of scheduled tasks placed nowhere; they list only while they need the user. */
  readonly hiddenTaskThreadKeys: ReadonlySet<string>;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, EnvironmentServerConfig>;
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
  readonly optimisticDrop: SidebarOptimisticDrop | null;
  readonly workingShelfEnabled: boolean;
  /** Folders list active threads by the user's latest message. */
  readonly sortActiveBySend: boolean;
  // Snooze wakes, the queued-turn grace and the Working shelf's exit grace depend on this
  // instant, which the sidebar re-reads only when one of its clocks ticks.
  readonly nowMs: number;
}

function scrollSidebarToTop(content: HTMLElement | null) {
  content?.closest("[data-slot=scroll-area-viewport]")?.scrollTo({ top: 0 });
}

function threadShellKey(thread: Pick<SidebarThreadSummary, "environmentId" | "id">): string {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

const NO_DRAGGED_ORDER: readonly string[] = [];

const NO_DRAGGED_ORDERS: {
  readonly settledOrder: readonly string[];
  readonly activeOrder: readonly string[] | undefined;
} = { settledOrder: NO_DRAGGED_ORDER, activeOrder: undefined };

function resolveDraggedOrders(input: {
  readonly drag: { readonly activeKey: string; readonly occurredAt: string };
  readonly threadByKey: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly settledThreads: readonly EnvironmentThreadShell[];
  readonly activeThreads: readonly EnvironmentThreadShell[];
  readonly workingShelfEnabled: boolean;
  readonly sort: ThreadListSort;
  readonly lastActivityOrder: ThreadLastActivityOrder;
}): typeof NO_DRAGGED_ORDERS {
  const { drag, threadByKey, settledThreads, activeThreads, workingShelfEnabled } = input;
  const thread = threadByKey.get(drag.activeKey);
  if (thread === undefined) return NO_DRAGGED_ORDERS;
  const others = (list: readonly EnvironmentThreadShell[]) =>
    list.filter((candidate) => threadShellKey(candidate) !== drag.activeKey);
  const settled = [
    ...others(settledThreads),
    applySidebarThreadDrop(thread, "settled", drag.occurredAt),
  ];
  const active = [
    ...others(activeThreads),
    applySidebarThreadDrop(thread, "active", drag.occurredAt),
  ];
  return {
    settledOrder: sortSettledThreads(settled).map(threadShellKey),
    activeOrder:
      input.sort !== "default"
        ? sortThreadList(active, input.sort, input.lastActivityOrder).map(threadShellKey)
        : workingShelfEnabled
          ? sortInboxThreadsByReturn(active, inboxReturns.returnedAt).map(threadShellKey)
          : undefined,
  };
}

function routeThreadOnly(
  threads: readonly EnvironmentThreadShell[],
  routeThreadKey: string | null,
): readonly EnvironmentThreadShell[] {
  if (routeThreadKey === null) return EMPTY_THREADS;
  const routeThread = threads.find((thread) => threadShellKey(thread) === routeThreadKey);
  return routeThread === undefined ? EMPTY_THREADS : [routeThread];
}

/** Machine folders hold project folders when both are set. */
interface SidebarThreadGrouping {
  readonly projects: {
    readonly groups: readonly SidebarProjectSnapshot[];
    // Keeps folders with no active threads, so a project the user filtered to or pinned can start one.
    readonly keepEmpty: (group: SidebarProjectSnapshot) => boolean;
  } | null;
  readonly machines: {
    readonly machines: readonly SidebarMachine[];
    readonly keepEnvironmentIds: ReadonlySet<EnvironmentId>;
  } | null;
}

interface SidebarFolderContents {
  readonly key: string;
  readonly expansionKeys: readonly string[];
  readonly collapsed: boolean;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly hiddenThreads: readonly EnvironmentThreadShell[];
  readonly more: {
    readonly state: SidebarFolderMoreState;
    readonly count: number;
    readonly shown: number;
  } | null;
}

interface SidebarProjectFolder extends SidebarFolderContents {
  readonly kind: "project";
  readonly group: SidebarProjectSnapshot;
  /** The group's project on the enclosing machine folder's machine. */
  readonly member: SidebarProjectGroupMember | null;
}

interface SidebarMachineFolder extends SidebarFolderContents {
  readonly kind: "machine";
  readonly machine: SidebarMachine;
  /** Empty while closed, when `threads` lists the open thread. */
  readonly projects: readonly SidebarProjectFolder[];
  /** Every project folder inside, listed even while this folder is closed. */
  readonly projectFolderStates: readonly SidebarFolderState[];
}

interface SidebarUserFolder extends SidebarFolderContents {
  readonly kind: "user";
  readonly entry: ThreadFolderEntry;
}

type SidebarFolder = SidebarProjectFolder | SidebarMachineFolder | SidebarUserFolder;

type SidebarFolderState = Pick<SidebarFolderContents, "key" | "expansionKeys" | "collapsed">;

/** Folders at the same depth: machines, or the projects of one machine or of the top level. */
function isSidebarFolderSibling(candidate: SidebarFolder, folder: SidebarFolder): boolean {
  if (candidate.kind !== folder.kind) return false;
  if (candidate.kind !== "project" || folder.kind !== "project") return true;
  return (candidate.member?.environmentId ?? null) === (folder.member?.environmentId ?? null);
}

// Separate hooks cache maps independently of later Sidebar hooks and preserve dnd-kit inputs.
const EMPTY_ENVIRONMENT_IDS: ReadonlySet<EnvironmentId> = new Set();
const keepNoFolder = () => false;

export function useSidebarThreads(input: {
  readonly settledFolder?: string | undefined;
  readonly statusFilter: ThreadListStatusFilter;
  readonly tagFilter: ReadonlySet<string>;
  readonly sort: ThreadListSort;
  readonly lastActivityOrder: ThreadLastActivityOrder;
  readonly locallyUnreadKeys: ReadonlySet<string>;
  readonly projectScopeKey: string | null;
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, EnvironmentServerConfig>;
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
  readonly optimisticDrop: SidebarOptimisticDrop | null;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly hiddenTaskThreadKeys: ReadonlySet<string>;
  readonly routeRowThreadKey: string | null;
  /** Set while the sidebar lists only one chat's family. */
  readonly familyKeys: ReadonlySet<string> | null;
  readonly grouping: SidebarThreadGrouping;
  readonly nowMs: number;
  readonly departingThreadKey?: string | null;
}) {
  const {
    projectScopeKey,
    scopedProjectKeys,
    serverConfigs,
    connectedEnvironmentIds,
    optimisticDrop,
    delegatedUnderParent,
    hiddenTaskThreadKeys,
    routeRowThreadKey,
    grouping,
    departingThreadKey,
  } = input;
  const shelfRouteThreadKey = routeRowThreadKey === departingThreadKey ? null : routeRowThreadKey;
  const familyKeys = input.familyKeys;
  const chatFamilyFiltered = familyKeys !== null;
  const threads =
    familyKeys === null
      ? input.threads
      : input.threads.filter((thread) => familyKeys.has(threadShellKey(thread)));
  const workingShelfEnabled = useClientSettings((s) => s.sidebarWorkingShelfEnabled);
  const nestChildChats = useClientSettings((s) => s.sidebarNestChildChats);
  const chatParentOpenState = useAtomValue(chatParentOpenStateAtom);
  // Working shelf rows can be copies of folder rows, so they keep their own tree.
  const nestedRows = new Map<string, SidebarChatRow>();
  const workingNestedRows = new Map<string, SidebarChatRow>();
  const [unlistedExpanded, setUnlistedExpanded] = useState(false);
  const unlisted: EnvironmentThreadShell[] = [];
  const nest = (
    list: readonly EnvironmentThreadShell[],
    into = nestedRows,
    groupUnlisted = false,
  ): readonly EnvironmentThreadShell[] => {
    if (!nestChildChats) return list;
    const result = sidebarChatRows(list, {
      openState: chatParentOpenState,
      revealKey: routeRowThreadKey,
      groupUnlisted,
      unlandedRuns,
    });
    for (const row of result.rows) into.set(row.key, row);
    for (const thread of result.unlisted) unlisted.push(thread);
    return result.rows.map((row) => row.thread);
  };
  // Every chat in display order with its family's root, so a folder caps whole families.
  const chatFamilies = (list: readonly EnvironmentThreadShell[]) => {
    if (!nestChildChats) return null;
    const families = sidebarChatFamilies(list, true);
    for (const thread of families.unlisted) unlisted.push(thread);
    const rootOf = new Map<EnvironmentThreadShell, string>();
    let rootKey = "";
    for (const row of families.listed) {
      if (row.depth === 0) rootKey = row.key;
      rootOf.set(row.thread, rootKey);
    }
    return { threads: families.listed.map((row) => row.thread), rootOf };
  };
  const [settledShelfExpanded, setSettledShelfExpanded] = useLocalStorage(
    SETTLED_SHELF_EXPANDED_KEY,
    false,
    Schema.Boolean,
  );
  const [pinnedShelfExpanded, setPinnedShelfExpanded] = useLocalStorage(
    PINNED_SHELF_EXPANDED_KEY,
    true,
    Schema.Boolean,
  );
  const [snoozedShelfExpanded, setSnoozedShelfExpanded] = useLocalStorage(
    SNOOZED_SHELF_EXPANDED_KEY,
    false,
    Schema.Boolean,
  );
  const [workingShelfExpanded, setWorkingShelfExpanded] = useLocalStorage(
    WORKING_SHELF_EXPANDED_KEY,
    false,
    Schema.Boolean,
  );
  // Shared with the old per-project sidebar, so folders keep their open state.
  const projectExpandedById = useUiStateStore((store) => store.projectExpandedById);
  const setProjectExpanded = useUiStateStore((store) => store.setProjectExpanded);
  // A target holds only in the view it was raised in; another view starts from the first page.
  const settledScopeKey = JSON.stringify([projectScopeKey, input.settledFolder]);
  const [settledTail, setSettledTail] = useState({
    scopeKey: settledScopeKey,
    count: SETTLED_TAIL_INITIAL_COUNT,
  });
  if (settledTail.scopeKey !== settledScopeKey) {
    setSettledTail({ scopeKey: settledScopeKey, count: SETTLED_TAIL_INITIAL_COUNT });
  }
  const unfilteredVisibleCount =
    settledTail.scopeKey === settledScopeKey ? settledTail.count : SETTLED_TAIL_INITIAL_COUNT;
  const filterViewKey = JSON.stringify([
    settledScopeKey,
    input.statusFilter,
    [...input.tagFilter].sort(),
  ]);
  const [viewTargets, setViewTargets] = useState<OlderSettledViewTargets>({
    viewKey: filterViewKey,
  });
  if (viewTargets.viewKey !== filterViewKey) setViewTargets({ viewKey: filterViewKey });
  const targets = viewTargets.viewKey === filterViewKey ? viewTargets : null;
  const pageRequestSetters = olderSettledViewRequestSetters(filterViewKey, setViewTargets);
  const filtered = input.statusFilter !== "all" || input.tagFilter.size > 0;
  const settledVisibleCount = filtered
    ? (targets?.settled ?? SETTLED_TAIL_INITIAL_COUNT)
    : unfilteredVisibleCount;

  const partition = partitionSidebarThreads({
    statusFilter: input.statusFilter,
    tagFilter: input.tagFilter,
    sort: input.sort,
    lastActivityOrder: input.lastActivityOrder,
    locallyUnreadKeys: input.locallyUnreadKeys,
    threads,
    scopedProjectKeys,
    delegatedUnderParent,
    serverConfigs,
    connectedEnvironmentIds,
    hiddenTaskThreadKeys,
    optimisticDrop,
    workingShelfEnabled,
    sortActiveBySend: grouping.projects !== null || grouping.machines !== null,
    nowMs: input.nowMs,
  });

  const {
    needsYouThreads,
    pinnedThreads,
    activeThreads: allActiveThreads,
    workingThreads,
    snoozedThreads,
    settledThreads: allSettledThreads,
  } = partition;
  const operatorBlockers = useOperatorBlockers(partition.needsYouNowThreads);
  const unlandedRuns = new Map<string, string>();
  for (const repair of operatorBlockers.repairs) {
    if (repair.reason === "unlanded") {
      unlandedRuns.set(
        scopedThreadKey(scopeThreadRef(repair.environmentId, repair.threadId)),
        repair.runId,
      );
    }
  }
  const selectedFolder = input.settledFolder;
  const settledScopes = olderSettledScopes([...serverConfigs.keys()], scopedProjectKeys);
  const olderSettledShelf = useOlderSettledShelf(
    {
      scopes:
        selectedFolder === undefined
          ? settledScopes
          : settledScopes.map((scope) => ({ ...scope, folder: selectedFolder })),
      expanded: settledShelfExpanded,
      visibleCount: settledVisibleCount,
      filtered,
    },
    {
      requested: targets?.settledPages,
      setRequested: pageRequestSetters.settled,
    },
  );
  const savedFolders = useAtomValue(savedThreadFoldersAtom);
  // Working threads sit in folders too, as in project folders; their shelf row is a copy.
  const folderCandidates =
    workingThreads.length === 0
      ? allActiveThreads
      : input.sort === "default"
        ? sortWorkingThreadsBySend([...allActiveThreads, ...workingThreads])
        : sortThreadList(
            [...allActiveThreads, ...workingThreads],
            input.sort,
            input.lastActivityOrder,
          );
  const userFolderSplit = partitionSidebarUserFolders({
    saved: savedFolders,
    settledFolder: input.settledFolder,
    active: allActiveThreads,
    folderActive: folderCandidates,
    settled: allSettledThreads,
  });
  const activeThreads = userFolderSplit.active;
  const flat = grouping.machines === null && grouping.projects === null;
  // Keep the Working shelf as a shortcut when the family also lists a working child.
  const activeList =
    flat && nestChildChats && workingThreads.length > 0
      ? [
          ...activeThreads,
          ...workingThreads.filter(
            (thread) => threadFolderKeyOf(thread.folder) === null && chatParentRef(thread) !== null,
          ),
        ]
      : activeThreads;
  const listedActiveThreads = flat ? nest(activeList, nestedRows, true) : activeThreads;
  const settledThreads = userFolderSplit.settled;
  const settledFolderOptions = resolveThreadFolders(
    [],
    [...allSettledThreads.map((thread) => thread.folder), ...olderSettledShelf.folderNames],
  );
  const listedSettledThreads = settledThreads.filter(olderSettledShelf.isListed);
  useOlderSettledShelfGrowth([
    { shelf: olderSettledShelf, listedCount: listedSettledThreads.length },
  ]);
  // Older pages page in for a status or tag filter, but never for a family filter: the family
  // is resolved from loaded chats, so no unloaded one is in it.
  const pagesOlderSettled = !chatFamilyFiltered;
  // A filter cannot tell which older settled threads not loaded yet match, so it counts loaded ones.
  const settledCount =
    settledThreads.length + (pagesOlderSettled && !filtered ? olderSettledShelf.unloadedCount : 0);
  const visibleSettledThreads = (() => {
    const visible = listedSettledThreads.slice(0, settledVisibleCount);
    if (
      shelfRouteThreadKey !== null &&
      !visible.some((thread) => threadShellKey(thread) === shelfRouteThreadKey)
    ) {
      const routeThread = settledThreads.find(
        (thread) => threadShellKey(thread) === shelfRouteThreadKey,
      );
      if (routeThread !== undefined) visible.push(routeThread);
    }
    return visible.length === settledThreads.length ? settledThreads : visible;
  })();
  const renderedSettledThreads = nest(
    settledShelfExpanded
      ? visibleSettledThreads
      : routeThreadOnly(visibleSettledThreads, shelfRouteThreadKey),
  );
  const visiblePinnedThreads = nest(
    pinnedShelfExpanded ? pinnedThreads : routeThreadOnly(pinnedThreads, shelfRouteThreadKey),
  );
  const visibleSnoozedThreads = nest(
    snoozedShelfExpanded ? snoozedThreads : routeThreadOnly(snoozedThreads, shelfRouteThreadKey),
  );
  const visibleWorkingThreads = nest(
    workingShelfExpanded ? workingThreads : routeThreadOnly(workingThreads, routeRowThreadKey),
    workingNestedRows,
  );
  // A capped folder still lists the open thread, a woken snooze, and work that needs the user.
  const keepInFolderPreview = (thread: EnvironmentThreadShell) =>
    threadShellKey(thread) === routeRowThreadKey ||
    hasUnseenServerWake(thread, partition.snoozeNow) ||
    keepsSidebarFolderPreviewPlace(thread);
  // A closed folder still shows the open thread, and hints at the rest. An open one shows a
  // preview, then lists the rest on request.
  const folderContents = (
    key: string,
    expansionKeys: readonly string[],
    threads: readonly EnvironmentThreadShell[],
    expanded: boolean,
    batch = false,
  ): SidebarFolderContents => {
    if (!expanded) {
      return {
        key,
        expansionKeys,
        collapsed: true,
        threads: routeThreadOnly(threads, routeRowThreadKey),
        hiddenThreads: threads.filter((thread) => threadShellKey(thread) !== shelfRouteThreadKey),
        more: null,
      };
    }
    const target = targets?.folders?.get(key);
    const families = chatFamilies(threads);
    const listed = families?.threads ?? threads;
    const preview = capSidebarFolderThreads(
      listed,
      SIDEBAR_FOLDER_PREVIEW_COUNT,
      keepInFolderPreview,
      batch ? target : undefined,
      families === null ? undefined : (thread) => families.rootOf.get(thread),
    );
    const showingAll = !batch && preview.overflow.length > 0 && target !== undefined;
    return {
      key,
      expansionKeys,
      collapsed: false,
      threads: nest(showingAll ? listed : preview.visible),
      hiddenThreads: EMPTY_THREADS,
      more:
        preview.overflow.length > 0 && !showingAll
          ? {
              state: "show",
              count: batch
                ? Math.min(SETTLED_TAIL_PAGE_COUNT, preview.overflow.length)
                : preview.overflow.length,
              shown: preview.visible.length,
            }
          : target !== undefined
            ? { state: "less", count: 0, shown: listed.length }
            : null,
    };
  };
  const projectFolder = (
    group: SidebarProjectSnapshot,
    member: SidebarProjectGroupMember | null,
    threads: readonly EnvironmentThreadShell[],
  ): SidebarProjectFolder => {
    const key = member
      ? sidebarMachineProjectFolderKey(member.environmentId, group.projectKey)
      : group.projectKey;
    const expansionKeys = member ? [key] : sidebarFolderExpansionKeys(group);
    return {
      kind: "project",
      group,
      member,
      ...folderContents(
        key,
        expansionKeys,
        threads,
        resolveProjectExpanded(projectExpandedById, expansionKeys),
      ),
    };
  };
  const machineFolder = (
    machine: SidebarMachine,
    threads: readonly EnvironmentThreadShell[],
    projects: ReadonlyArray<{
      readonly group: SidebarProjectSnapshot;
      readonly member: SidebarProjectGroupMember;
      readonly threads: readonly EnvironmentThreadShell[];
    }>,
  ): SidebarMachineFolder => {
    const key = sidebarMachineFolderKey(machine.environmentId);
    const expanded = resolveSidebarMachineFolderExpanded(projectExpandedById, machine);
    return {
      kind: "machine",
      machine,
      // Open, the rows sit in the project folders instead.
      ...folderContents(
        key,
        [key],
        expanded && projects.length > 0 ? EMPTY_THREADS : threads,
        expanded,
      ),
      projects: expanded
        ? projects.map((project) => projectFolder(project.group, project.member, project.threads))
        : [],
      projectFolderStates: projects.map((project) => {
        const projectKey = sidebarMachineProjectFolderKey(
          project.member.environmentId,
          project.group.projectKey,
        );
        return {
          key: projectKey,
          expansionKeys: [projectKey],
          collapsed: !resolveProjectExpanded(projectExpandedById, [projectKey]),
        };
      }),
    };
  };
  const userFolders = userFolderSplit.folders.map(({ entry, threads }): SidebarUserFolder => {
    const key = sidebarUserFolderKey(entry.key);
    return {
      ...folderContents(
        key,
        [key],
        threads,
        resolveProjectExpanded(projectExpandedById, [key]),
        filtered,
      ),
      kind: "user",
      entry,
    };
  });
  const userFolderThreadKeys = new Set(
    userFolderSplit.folders.flatMap((folder) => folder.threads.map(threadShellKey)),
  );
  // Folders hold their working threads too, which the Working shelf also lists.
  const folderThreads = folderCandidates.filter(
    (thread) => !userFolderThreadKeys.has(threadShellKey(thread)),
  );
  const folders: Array<SidebarProjectFolder | SidebarMachineFolder> | null =
    grouping.machines !== null
      ? grouping.projects !== null
        ? groupSidebarThreadsByMachineAndProject({
            machines: grouping.machines.machines,
            groups: grouping.projects.groups,
            threads: folderThreads,
            keepEnvironmentIds: chatFamilyFiltered
              ? EMPTY_ENVIRONMENT_IDS
              : grouping.machines.keepEnvironmentIds,
            keepEmptyProjects: chatFamilyFiltered ? keepNoFolder : grouping.projects.keepEmpty,
          }).map((folder) =>
            machineFolder(
              folder.machine,
              folder.projects.flatMap((project) => project.threads),
              folder.projects,
            ),
          )
        : groupSidebarThreadsByMachine(
            grouping.machines.machines,
            folderThreads,
            chatFamilyFiltered ? EMPTY_ENVIRONMENT_IDS : grouping.machines.keepEnvironmentIds,
          ).map((folder) => machineFolder(folder.machine, folder.threads, []))
      : grouping.projects !== null
        ? groupSidebarThreadsByProject(
            grouping.projects.groups,
            folderThreads,
            chatFamilyFiltered ? keepNoFolder : grouping.projects.keepEmpty,
          ).map((folder) => projectFolder(folder.group, null, folder.threads))
        : null;
  // Every folder in list order, machine folders before the project folders they hold.
  const folderList =
    folders?.flatMap((folder) =>
      folder.kind === "machine" ? [folder, ...folder.projects] : [folder],
    ) ?? null;
  const visibleUnlisted = unlistedExpanded
    ? unlisted
    : routeThreadOnly(unlisted, routeRowThreadKey);
  const unlistedKeys = new Set(unlisted.map(threadShellKey));
  const allFolderList: readonly SidebarFolder[] = [...userFolders, ...(folderList ?? [])];
  const primaryRowKeys = new Set([
    ...allFolderList.flatMap((folder) => folder.threads.map(threadShellKey)),
    ...(flat ? listedActiveThreads.map(threadShellKey) : []),
    ...visibleUnlisted.map(threadShellKey),
  ]);
  // Project folders inside closed machine folders count too, so "all" means all.
  const allProjectFolders: readonly SidebarFolderState[] =
    folders?.flatMap((folder) =>
      folder.kind === "project" ? [folder] : folder.projectFolderStates,
    ) ?? [];
  // A working thread keeps its row in its folder; its Working shelf row is a copy.
  const workingCopyKeys = new Set(
    visibleWorkingThreads.map(threadShellKey).filter((key) => primaryRowKeys.has(key)),
  );
  const orderedThreads = [
    ...needsYouThreads,
    ...visiblePinnedThreads,
    ...userFolders.flatMap((folder) => folder.threads),
    ...(folderList === null ? listedActiveThreads : folderList.flatMap((folder) => folder.threads)),
    ...visibleUnlisted,
    ...visibleWorkingThreads.filter((thread) => !workingCopyKeys.has(threadShellKey(thread))),
    ...visibleSnoozedThreads,
    ...renderedSettledThreads,
  ];
  const sectionByThreadKey = new Map<string, SidebarSection>();
  for (const [list, section] of [
    [pinnedThreads, "pinned"],
    [allActiveThreads, "active"],
    [workingThreads, "working"],
    [snoozedThreads, "snoozed"],
    [allSettledThreads, "settled"],
  ] as const) {
    for (const thread of list) sectionByThreadKey.set(threadShellKey(thread), section);
  }
  const { topLevelKeys: topLevelDropKeys, ...dropOrders } = sidebarDropOrders(
    pinnedThreads,
    unlisted.length
      ? activeThreads.filter((thread) => !unlistedKeys.has(threadShellKey(thread)))
      : activeThreads,
    nestChildChats ? SIDEBAR_CHAT_NESTING : null,
    threadShellKey,
  );
  return {
    ...partition,
    operatorBlockers,
    // The lists the sidebar draws outside user folders; the partition's own lists hold every thread.
    activeThreads,
    listedActiveThreads,
    unlisted,
    visibleUnlisted,
    unlistedKeys,
    unlistedExpanded,
    setUnlistedExpanded,
    chatFamilyFiltered,
    nestedRows,
    workingNestedRows,
    topLevelDropKeys,
    settledThreads,
    userFolders,
    allFolderList,
    threads,
    workingShelfEnabled,
    searchableThreads: [
      ...needsYouThreads,
      ...pinnedThreads,
      ...allActiveThreads,
      ...workingThreads,
      ...snoozedThreads,
      ...allSettledThreads,
    ],
    settledFolderOptions,
    settledVisibleCount,
    settledCount,
    olderSettledShelf,
    hiddenSettledCount: settledFooterHiddenCount({
      filtered,
      hasMorePages: pagesOlderSettled && olderSettledShelf.hasMorePages,
      hiddenLoaded: settledThreads.length - visibleSettledThreads.length,
      displayCount: settledCount - visibleSettledThreads.length,
    }),
    showMoreSettled: () => {
      if (filtered) {
        const count = olderSettledShelf.showMoreFiltered(
          Math.min(listedSettledThreads.length, settledVisibleCount),
          listedSettledThreads.length,
        );
        setViewTargets((current) => ({ ...current, settled: count }));
      } else {
        setSettledTail({
          scopeKey: settledScopeKey,
          count: unfilteredVisibleCount + SETTLED_TAIL_PAGE_COUNT,
        });
      }
    },
    settledShelfExpanded,
    toggleSettledShelf: () => setSettledShelfExpanded((value) => !value),
    pinnedShelfExpanded,
    togglePinnedShelf: () => setPinnedShelfExpanded((value) => !value),
    snoozedShelfExpanded,
    toggleSnoozedShelf: () => setSnoozedShelfExpanded((value) => !value),
    workingShelfExpanded,
    toggleWorkingShelf: () => setWorkingShelfExpanded((value) => !value),
    folders,
    folderList,
    /** With `siblings`, every folder beside this one follows it, as Alt-click does in a file tree. */
    toggleFolder: (key: string, siblings = false) => {
      const folder = allFolderList.find((candidate) => candidate.key === key);
      if (!folder) return;
      const targets = siblings
        ? allFolderList.filter((candidate) => isSidebarFolderSibling(candidate, folder))
        : [folder];
      setProjectExpanded(
        targets.flatMap((target) => target.expansionKeys),
        folder.collapsed,
      );
    },
    allProjectFolders,
    /** Opens or closes every project folder, or every one but `exceptKey`, which opens. */
    setProjectFoldersExpanded: (expanded: boolean, exceptKey?: string) => {
      const others = allProjectFolders.filter((folder) => folder.key !== exceptKey);
      const kept = allProjectFolders.find((folder) => folder.key === exceptKey);
      setProjectExpanded(
        others.flatMap((folder) => folder.expansionKeys),
        expanded,
      );
      if (kept) setProjectExpanded(kept.expansionKeys, true);
    },
    /** Every folder, including projects inside closed machine folders. */
    setAllFoldersExpanded: (expanded: boolean) => {
      setProjectExpanded(
        [
          ...userFolders.flatMap((folder) => folder.expansionKeys),
          ...(folders ?? []).flatMap((folder) =>
            folder.kind === "machine" ? folder.expansionKeys : [],
          ),
          ...allProjectFolders.flatMap((folder) => folder.expansionKeys),
        ],
        expanded,
      );
    },
    setMachineFoldersExpanded: (expanded: boolean) => {
      setProjectExpanded(
        (folderList ?? [])
          .filter((folder) => folder.kind === "machine")
          .flatMap((folder) => folder.expansionKeys),
        expanded,
      );
    },
    toggleFolderOverflow: (key: string) => {
      const more = userFolders.find((candidate) => candidate.key === key)?.more;
      setViewTargets((current) => {
        if (current.viewKey !== filterViewKey) return current;
        const next = new Map(current.folders);
        if (filtered && more?.state === "show") next.set(key, more.shown + SETTLED_TAIL_PAGE_COUNT);
        else if (!next.delete(key)) next.set(key, 0);
        return { ...current, folders: next };
      });
    },
    renderedSettledThreads,
    visiblePinnedThreads,
    visibleSnoozedThreads,
    visibleWorkingThreads,
    workingCopyKeys,
    orderedThreadKeys: orderedThreads.map(threadShellKey),
    threadByKey: new Map(orderedThreads.map((thread) => [threadShellKey(thread), thread] as const)),
    // A settled thread waiting on the user is listed under Needs you; its menu still offers Un-settle.
    settledThreadKeys: new Set(
      [
        ...allSettledThreads,
        ...needsYouThreads.filter(
          (thread) =>
            serverConfigs.has(thread.environmentId) && thread.settledOverride === "settled",
        ),
      ].map(threadShellKey),
    ),
    snoozedThreadKeys: new Set(snoozedThreads.map(threadShellKey)),
    sectionByThreadKey,
    ...dropOrders,
    pinnedKeysById: new Map(
      threads.map((thread) => [threadShellKey(thread), thread.pinOrderKey ?? null] as const),
    ),
    activeKeysById: new Map([
      ...threads.map((thread) => [threadShellKey(thread), thread.activeOrderKey ?? null] as const),
      ...activeThreads.map(
        (thread) => [threadShellKey(thread), activeThreadSortKey(thread)] as const,
      ),
    ]),
  };
}

function partitionSidebarThreads(input: SidebarThreadPartitionInput) {
  const {
    threads,
    scopedProjectKeys,
    delegatedUnderParent,
    hiddenTaskThreadKeys,
    serverConfigs,
    optimisticDrop,
    workingShelfEnabled,
    sortActiveBySend,
  } = input;
  const preciseNow = new Date(input.nowMs).toISOString();
  const matchesFilters = (thread: EnvironmentThreadShell) =>
    matchesSidebarThreadFilters(thread, {
      statusFilter: input.statusFilter,
      tagFilter: input.tagFilter,
      locallyUnreadKeys: input.locallyUnreadKeys,
      now: preciseNow,
    });
  // Ignores the project scope, not the status and tag filters the user picked: a thread waiting
  // on the user must not hide in a folder, shelf, or project filter.
  const awaitingCandidates = filterSidebarV2VisibleThreads(
    threads,
    null,
    delegatedUnderParent,
  ).filter(matchesFilters);
  const needsYou = collectNeedsYouThreads(awaitingCandidates, { now: preciseNow });
  // Listed in the box beside Needs you, never counted with it; the threads keep their sections too.
  const finishedNotSeenThreads = collectFinishedNotSeen(awaitingCandidates, {
    now: preciseNow,
    locallyUnread: (thread) => input.locallyUnreadKeys.has(threadShellKey(thread)),
  });
  // Put-off threads still wait on the user, so they stay out of the other sections too.
  const needsYouThreads = [...needsYou.threads, ...needsYou.later];
  const needsYouKeys = new Set(needsYouThreads.map(threadShellKey));
  const visible = filterSidebarV2VisibleThreads(threads, scopedProjectKeys, delegatedUnderParent, {
    hiddenKeys: hiddenTaskThreadKeys,
    needsYouKeys,
  }).filter(matchesFilters);
  const inboxObservation = inboxReturns.observe(workingShelfEnabled ? threads : null);
  const pinned: EnvironmentThreadShell[] = [];
  const active: EnvironmentThreadShell[] = [];
  const working: EnvironmentThreadShell[] = [];
  const inbox = (thread: EnvironmentThreadShell, manuallyMoved = false) =>
    workingShelfEnabled &&
    (manuallyMoved ? isThreadWorking(thread) : inboxObservation.isWorking(thread))
      ? working
      : active;
  const snoozed: EnvironmentThreadShell[] = [];
  const settled: EnvironmentThreadShell[] = [];
  const { draggableThreadKeys, activeReorderableThreadKeys } = resolveSidebarReorderableThreadKeys({
    threads: visible.filter((thread) => !needsYouKeys.has(threadShellKey(thread))),
    serverConfigs,
    connectedEnvironmentIds: input.connectedEnvironmentIds,
  });
  for (const thread of visible) {
    const configLoaded = serverConfigs.has(thread.environmentId);
    const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    if (needsYouKeys.has(threadKey)) continue;
    if (optimisticDrop?.key === threadKey) {
      const projected = applySidebarThreadDrop(
        thread,
        optimisticDrop.section,
        optimisticDrop.occurredAt,
        optimisticDrop.assignedKeys.get(threadKey),
      );
      (optimisticDrop.section === "pinned"
        ? pinned
        : optimisticDrop.section === "settled"
          ? settled
          : inbox(projected, true)
      ).push(
        optimisticDrop.clearsSnooze
          ? projected
          : { ...projected, snoozedAt: thread.snoozedAt, snoozedUntil: thread.snoozedUntil },
      );
    } else {
      const section = resolveSidebarThreadSection({
        snoozed: configLoaded && effectiveSnoozed(thread, { now: preciseNow }),
        settled: configLoaded && thread.settledOverride === "settled",
        pinned: thread.pinnedAt != null,
      });
      (section === "snoozed"
        ? snoozed
        : section === "settled"
          ? settled
          : section === "pinned"
            ? pinned
            : inbox(thread)
      ).push(thread);
    }
  }
  // Availability gates dragging only; sorting must stay consistent across clients.
  const sortedPinned = sortPinnedThreadsForSidebar(pinned);
  const sortedActive =
    input.sort !== "default"
      ? sortThreadList(active, input.sort, input.lastActivityOrder)
      : sortActiveBySend
        ? sortWorkingThreadsBySend(active)
        : workingShelfEnabled
          ? sortInboxThreadsByReturn(active, inboxObservation.returnedAt)
          : sortThreadsForSidebar(active);
  return {
    needsYouThreads,
    needsYouNowThreads: needsYou.threads,
    needsYouLaterThreads: needsYou.later,
    needsYouSinceOf: needsYou.sinceOf,
    finishedNotSeenThreads,
    boxCandidateThreads: awaitingCandidates,
    pinnedThreads:
      optimisticDrop?.section !== "pinned" || optimisticDrop.order === null
        ? sortedPinned
        : orderItemsByPreferredIds({
            items: sortedPinned,
            preferredIds: optimisticDrop.order,
            getId: (thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          }),
    draggableThreadKeys,
    activeReorderableThreadKeys,
    activeThreads:
      optimisticDrop?.section !== "active" || optimisticDrop.order === null
        ? sortedActive
        : orderItemsByPreferredIds({
            items: sortedActive,
            preferredIds: optimisticDrop.order,
            getId: (thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          }),
    workingThreads:
      input.sort === "default"
        ? sortWorkingThreadsBySend(working)
        : sortThreadList(working, input.sort, input.lastActivityOrder),
    snoozedThreads:
      input.sort !== "default"
        ? sortThreadList(snoozed, input.sort, input.lastActivityOrder)
        : snoozed.toSorted(
            (left, right) =>
              firstValidTimestampMs(left.snoozedUntil ?? null) -
              firstValidTimestampMs(right.snoozedUntil ?? null),
          ),
    // Older settled threads load in settlement order, so the shelf keeps that order under any sort.
    settledThreads: sortSettledThreads(settled),
    snoozeNow: preciseNow,
  };
}

/** The sidebar's scope per environment: the scoped projects there, or every project. */
function olderSettledScopes(
  environmentIds: ReadonlyArray<EnvironmentId>,
  scopedProjectKeys: ReadonlySet<string> | null,
): ReadonlyArray<OlderSettledScope> {
  if (scopedProjectKeys === null) {
    return environmentIds.map((environmentId) => ({ environmentId, projectIds: null }));
  }
  return environmentIds.flatMap((environmentId) => {
    const prefix = `${environmentId}:`;
    const projectIds = [...scopedProjectKeys].flatMap((key) =>
      key.startsWith(prefix) ? [ProjectId.make(key.slice(prefix.length))] : [],
    );
    return projectIds.length === 0 ? [] : [{ environmentId, projectIds }];
  });
}

function isOptimisticDropReleased(input: {
  readonly optimisticDrop: SidebarOptimisticDrop;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly pinnedKeys: readonly string[];
  readonly activeKeys: readonly string[];
  readonly now: string;
}): boolean {
  const { optimisticDrop, threads, pinnedKeys, activeKeys, now } = input;
  const canonicalByKey = new Map(
    threads.map((thread) => [
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      thread,
    ]),
  );
  const thread = canonicalByKey.get(optimisticDrop.key);
  if (thread === undefined || thread.archivedAt !== null) {
    return true;
  }
  const canonicalSection = effectiveSnoozed(thread, { now })
    ? "snoozed"
    : thread.settledOverride === "settled"
      ? "settled"
      : thread.pinnedAt != null
        ? "pinned"
        : "active";
  if (
    canonicalSection !== optimisticDrop.sourceSection &&
    canonicalSection !== optimisticDrop.section
  ) {
    return true;
  }
  if (optimisticDrop.order === null) {
    // Settle emits unpin/unsnooze too; hold projected fields and sort times until the whole move completes.
    if (
      canonicalSection === optimisticDrop.section &&
      thread.pinnedAt == null &&
      (!optimisticDrop.clearsSnooze || thread.snoozedUntil == null)
    ) {
      return true;
    }
    return false;
  }
  if (canonicalSection !== optimisticDrop.section) return false;
  if (optimisticDrop.clearsSnooze && thread.snoozedUntil != null) return false;
  const destinationKeys = optimisticDrop.section === "pinned" ? pinnedKeys : activeKeys;
  const canonicalDestination = destinationKeys.flatMap((key) => {
    const canonical = canonicalByKey.get(key);
    return canonical === undefined ? [] : [canonical];
  });
  const keyByThread = new Map(
    canonicalDestination.map((thread) => [
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      (optimisticDrop.section === "pinned" ? thread.pinOrderKey : thread.activeOrderKey) ?? null,
    ]),
  );
  const heldOrder = optimisticDrop.order;
  const heldKeys = new Set(heldOrder);
  const membershipChanged =
    destinationKeys.length !== heldOrder.length ||
    destinationKeys.some((key) => !heldKeys.has(key));
  const foreignKeyLanded = destinationKeys.some((threadKey) => {
    const currentKey = keyByThread.get(threadKey) ?? null;
    if (currentKey === (optimisticDrop.keysAtDrop.get(threadKey) ?? null)) return false;
    return currentKey !== optimisticDrop.assignedKeys.get(threadKey);
  });
  const allAssignmentsLanded = [...optimisticDrop.assignedKeys].every(
    ([threadKey, orderKey]) => keyByThread.get(threadKey) === orderKey,
  );
  return membershipChanged || foreignKeyLanded || allAssignmentsLanded;
}

// Build maps in a hook so the compiler can prove they are frozen and cache them.
function useSidebarLookups() {
  const projects = useProjects();
  const environments = useEnvironmentIdentities();
  const serverConfigs = useServerConfigs();
  const taskEnvironmentIdsKey = JSON.stringify([...serverConfigs.keys()]);
  const hiddenTaskThreadKeys = useAtomValue(
    hiddenScheduledTaskThreadKeysAtom(taskEnvironmentIdsKey),
  );
  const providerEntriesByEnvironment = useAtomValue(sidebarProviderEntriesAtom);
  const projectGroups = useSidebarProjectGroups();
  const environmentLabelById = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );
  const projectByKey = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project] as const),
  );
  const projectDisplayNameByKey = new Map(
    projectGroups.flatMap((group) =>
      group.memberProjects.map(
        (project) => [`${project.environmentId}:${project.id}`, group.displayName] as const,
      ),
    ),
  );
  const projectGroupByScopeKey = new Map(
    projectGroups.map((project) => [project.projectKey, project] as const),
  );
  const projectScopeItems = pickableProjectGroups(projectGroups).map(
    (project): SidebarScopeItem => ({
      value: project.projectKey,
      label: project.displayName,
      machine: null,
    }),
  );
  return {
    projects,
    serverConfigs,
    projectGroups,
    environmentLabelById,
    providerEntriesByEnvironment,
    projectByKey,
    projectDisplayNameByKey,
    projectGroupByScopeKey,
    projectScopeItems,
    taskEnvironmentIdsKey,
    hiddenTaskThreadKeys,
  };
}

interface SidebarScopeItem {
  readonly value: string;
  readonly label: string;
  readonly machine: SidebarMachine | null;
}

function machineScopeItem(machine: SidebarMachine): SidebarScopeItem {
  // NUL keeps machine values out of the project key space.
  return { value: `\0machine:${machine.environmentId}`, label: machine.label, machine };
}

function ProjectScopeRowIcon(props: { isSelected: boolean; children: ReactNode }) {
  return (
    <span className="relative flex shrink-0">
      {props.children}
      {props.isSelected ? (
        <span className="pointer-events-none absolute -right-1 -bottom-1 grid size-3 place-items-center rounded-full bg-primary ring-2 ring-popover">
          <CheckIcon className="size-2 text-primary-foreground" strokeWidth={4} aria-hidden />
        </span>
      ) : null}
    </span>
  );
}

function canOperateThreads(
  threads: ReadonlyArray<Pick<SidebarThreadSummary, "environmentId">>,
  triage = false,
): boolean {
  return threads.every((thread) =>
    triage
      ? threadTriagePermitted(thread.environmentId)
      : readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope),
  );
}

function checkThreadOperations(
  threads: ReadonlyArray<Pick<SidebarThreadSummary, "environmentId">>,
  triage = false,
): boolean {
  if (canOperateThreads(threads, triage)) return true;
  toastManager.add({
    type: "error",
    title: t(msg("Thread action unavailable")),
    description: t(msg("This connection cannot change one or more selected threads.")),
  });
  return false;
}

const SIDEBAR_DRAG_DISTANCE = 6;

// dnd-kit's 20% edge zone at full speed runs the list away while the pointer rests near the bottom.
const SIDEBAR_AUTO_SCROLL: AutoScrollOptions = { threshold: { x: 0, y: 0.05 }, acceleration: 3 };

const SIDEBAR_DRAG_LABEL_HEIGHT = 24;

const threadSearchResultId = (index: number) => `sidebar-thread-search-result-${index}`;

// Continuations that outlive a render read the open thread from the router.
function readRouteThreadRef(router: AnyRouter): ScopedThreadRef | null {
  const target = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  const draft =
    target?.kind === "draft"
      ? useComposerDraftStore.getState().getDraftSession(target.draftId)
      : null;
  return resolveActiveThreadRouteRef(target, draft);
}

function readRouteThreadKey(router: AnyRouter): string | null {
  const ref = readRouteThreadRef(router);
  return ref === null ? null : scopedThreadKey(ref);
}

/** Long enough to reach Undo by keyboard after settling from the Needs you box. */
const BOX_SETTLE_UNDO_MS = 8_000;

type SettleOptions = {
  coSettlingKeys?: ReadonlySet<string>;
  unmergedWorkConfirmed?: boolean;
  runningChildrenConfirmed?: boolean;
  undoNoticeMs?: number;
};

export default function Sidebar({
  routeReveal,
  needsYouPanelTarget,
}: {
  routeReveal: SidebarRouteReveal;
  /** The box under the chat that lists what needs the user; null keeps it all in the thread list. */
  needsYouPanelTarget: HTMLElement | null;
}) {
  const {
    projects,
    serverConfigs,
    projectGroups,
    environmentLabelById,
    providerEntriesByEnvironment,
    projectByKey,
    projectDisplayNameByKey,
    projectGroupByScopeKey,
    projectScopeItems: lookupProjectScopeItems,
    taskEnvironmentIdsKey,
    hiddenTaskThreadKeys,
  } = useSidebarLookups();
  const delegatedUnderParent = useDelegatedUnderParent();
  const router = useRouter();
  const { isMobile, setOpenMobile } = useSidebar();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const confirmThreadDelete = useClientSettings((s) => s.confirmThreadDelete);
  const confirmThreadArchive = useClientSettings((s) => s.confirmThreadArchive);
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const {
    settleThread,
    confirmDismissingThreads,
    unsettleThread,
    snoozeThread,
    unsnoozeThread,
    pinThread,
    pinThreadsAtTop,
    unpinThread,
    confirmAndUnpinThread,
    setThreadAutoSettle,
    setThreadLater,
    turnThreadIntoProject,
    reorderPinnedThread,
    reorderActiveThread,
    markThreadUnread,
    archiveThread,
    deleteThread,
  } = useThreadActions();
  const setPreferences = useAtomCommand(
    threadEnvironment.setPreferences,
    t("Failed to update thread preferences"),
  );
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const regenerateThreadTitle = useOrchestrationCommand(threadEnvironment.regenerateTitle, {
    reportFailure: false,
  });
  const { copyToClipboard: copyPathToClipboard } = useCopyToClipboard<{ path: string }>({
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: t("Failed to copy path"),
          description: thrownErrorMessage(error, t) ?? t("An error occurred."),
        }),
      );
    },
  });
  const { copyToClipboard: copyBranchToClipboard } = useCopyToClipboard<{ branch: string }>({
    target: {
      target: "branch name",
      unavailableMessage: msg("Clipboard API is unavailable while copying branch name."),
      failureMessage: msg("Failed to copy branch name to the clipboard."),
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: t("Failed to copy branch"),
          description: thrownErrorMessage(error, t) ?? t("An error occurred."),
        }),
      );
    },
  });
  const { copyToClipboard: copyThreadIdToClipboard } = useCopyToClipboard<{ threadId: ThreadId }>({
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: t("Failed to copy thread ID"),
          description: thrownErrorMessage(error, t) ?? t("An error occurred."),
        }),
      );
    },
  });
  const groupBy = useSidebarGrouping();
  const machines = useSidebarMachines();
  const folderRowsMultiline = useClientSettings((settings) => settings.boringSidebarMultilineRows);
  const newThreadContext = useHandleNewThread();
  // Row callbacks capture only the handler; the rest of the context changes with the route.
  const { handleNewThread } = newThreadContext;
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const folderActions = useThreadFolderActions();
  const runThreadTagAction = useThreadTagActions();
  const clearSelection = useThreadSelectionStore((s) => s.clearSelection);
  const setSelectionAnchor = useThreadSelectionStore((s) => s.setAnchor);
  const toggleThreadSelection = useThreadSelectionStore((s) => s.toggleThread);
  const rangeSelectTo = useThreadSelectionStore((s) => s.rangeSelectTo);
  const acknowledgeWoke = useAcknowledgeThreadWoke();
  // A Settings or Usage modal keeps the thread behind it current.
  const routeTarget = useThreadRouteTarget();
  const routeDraftThread = useComposerDraftStore((store) =>
    routeTarget?.kind === "draft" ? store.getDraftSession(routeTarget.draftId) : null,
  );
  const routeDraftRedirect = useComposerDraftStore((store) =>
    routeTarget?.kind === "draft" ? store.getPromotedDraftRedirect(routeTarget.draftId) : null,
  );
  const environmentMachineById = useEnvironmentMachines();
  const projectGroupsRef = useRef(projectGroups);
  const [statusFilter, setStatusFilter] = useLocalStorage(
    "t3code:sidebar-status-filter",
    "all",
    ThreadListStatusFilter,
  );
  const [threadSort, setThreadSort] = useLocalStorage(
    "t3code:sidebar-thread-sort",
    "default",
    ThreadListSort,
  );
  const [selectedTags, setSelectedTags] = useLocalStorage(
    "t3code:sidebar-tag-filter",
    [],
    SidebarTagFilter,
  );
  const tagFilter = new Set(selectedTags);
  const [settledFolder, setSettledFolder] = useState<ThreadFolderEntry | null>(null);
  const [managedFolderKey, setManagedFolderKey] = useState<string | null>(null);
  const hasThreadFilters = statusFilter !== "all" || tagFilter.size > 0 || settledFolder !== null;
  const persistedProjectScopeKeys = useUiStateStore((store) => store.sidebarProjectScopeKeys);
  const setPersistedProjectScopeKeys = useUiStateStore((store) => store.setSidebarProjectScopeKeys);
  const persistedMachineScopeIds = useUiStateStore((store) => store.sidebarMachineScopeIds);
  const setPersistedMachineScopeIds = useUiStateStore((store) => store.setSidebarMachineScopeIds);
  const [projectScopeMenuState, dispatchProjectScopeMenu] = useReducer(
    reduceSidebarProjectScopeMenuState,
    { open: false, query: "" },
  );
  const projectScopeFilter = useComboboxFilter();
  const allProjectSnapshotsReady = useAllEnvironmentProjectSnapshotsReady();
  const allProjectConfigsReady = useAtomValue(environmentProjects.projectConfigsReadyAtom);
  // Safari may click after Ctrl+click opens settings; suppress that selection until the picker reopens.
  const suppressNextScopeChangeRef = useRef(false);
  const highlightedProjectScopeKeyRef = useRef<string | null>(null);
  // Hold dropped rows until server placement is confirmed; block another pickup from replacing the hold.
  const [optimisticDrop, setOptimisticDrop] = useState<SidebarOptimisticDrop | null>(null);
  const threadSearchInputRef = useRef<HTMLInputElement>(null);
  const [threadSearchQuery, setThreadSearchQuery] = useState("");
  const [searchHighlightKey, setSearchHighlightKey] = useState<string | null>(null);
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const queuePendingFileDrop = useSidebarPendingFileDropStore((s) => s.queuePendingFileDrop);
  const clearPendingFileDrop = useSidebarPendingFileDropStore((s) => s.clearPendingFileDrop);
  const [renamingThreadRef, setRenamingThreadRef] = useState<ScopedThreadRef | null>(null);
  const [renamingCopy, setRenamingCopy] = useState(false);
  const canOperateRenamingThread = useEnvironmentScope(
    renamingThreadRef?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  // Losing operate access cancels the rename without committing the title, so
  // the editor does not return and take focus when access comes back.
  if (renamingThreadRef !== null && !canOperateRenamingThread) setRenamingThreadRef(null);
  const renamingThreadKey =
    renamingThreadRef !== null && canOperateRenamingThread
      ? scopedThreadKey(renamingThreadRef)
      : null;
  const [renamingTitle, setRenamingTitle] = useState("");
  const renamingOriginalTitleRef = useRef("");
  const settlingThreadKeysRef = useRef(new Set<string>());
  const threadListRef = useRef<HTMLUListElement | null>(null);
  const searchResultsListRef = useRef<HTMLUListElement | null>(null);
  const sidebarContentRef = useRef<HTMLDivElement | null>(null);
  const dragLabelOffsetRef = useRef(0);
  const listMotionRef = useRef<ReturnType<typeof createSidebarListMotion> | null>(null);
  const shiftGuardRef = useRef<ReturnType<typeof createSidebarShiftGuard> | null>(null);
  const [dragState, setDragState] = useState<{
    readonly activeKey: string;
    readonly activeSection: SidebarSection;
    readonly occurredAt: string;
    readonly activationY: number | null;
    readonly targetSection: SidebarSection | null;
    readonly contextDrag: boolean;
  } | null>(null);
  const dragSensorRef = useRef<SidebarPointerSensor | null>(null);
  const contextDragKeyRef = useRef<string | null>(null);
  const dragScrollRef = useRef<{ readonly viewport: Element; readonly top: number } | null>(null);
  const [actionSweep, setActionSweep] = useState<{
    action: SidebarSweepAction;
    keys: ReadonlySet<string>;
  } | null>(null);
  const [projectFolderDrag, setProjectFolderDrag] = useState<{
    readonly folderKey: string;
    /** The sibling that draws the drop line, and the line's offset from its top. */
    readonly line: { readonly folderKey: string; readonly offset: number } | null;
  } | null>(null);
  const moveProjectGroup = useMoveProjectGroup();
  const snoozingThreadKeysRef = useRef(new Set<string>());
  const removeFromSelection = useThreadSelectionStore((s) => s.removeFromSelection);
  const openAddProjectCommandPalette = () => openCommandPalette({ open: "add-project" });
  const routeThreadRef = resolveActiveThreadRouteRef(
    routeTarget,
    routeDraftThread,
    routeDraftRedirect,
  );
  const routeThreadKey = routeThreadRef ? scopedThreadKey(routeThreadRef) : null;

  // A selection made under one scope can hold threads the next scope hides.
  // The viewport outlives the scope and does not anchor, so a new list starts at the top.
  const setProjectScopeKeys = (keys: readonly string[]) => {
    clearSelection();
    setPersistedProjectScopeKeys(keys);
    scrollSidebarToTop(sidebarContentRef.current);
  };
  const setMachineScopeIds = (environmentIds: readonly EnvironmentId[]) => {
    clearSelection();
    setPersistedMachineScopeIds(environmentIds);
  };
  const scopeGroups = pickableProjectGroups(projectGroups);
  const {
    projectScopeKeys: chosenProjectScopeKeys,
    projectGroups: chosenProjectGroups,
    machines: chosenMachines,
    scopedProjectKeys: chosenScopeProjectKeys,
  } = resolveSidebarChosenScope({
    projectGroups,
    projectScopeKeys: persistedProjectScopeKeys,
    machineScopeIds: persistedMachineScopeIds,
    machines,
    settings: projectGroupingSettings,
    canClearMissingScope: allProjectSnapshotsReady && allProjectConfigsReady,
  });
  const threads = useQuietThreadShells();
  const promotingDraftThreadKeys = usePromotingDraftThreadKeys();
  const listedThreads =
    promotingDraftThreadKeys.length === 0
      ? threads
      : threads.map((thread) =>
          promotingDraftThreadKeys.includes(threadShellKey(thread))
            ? asLaunchingThread(thread)
            : thread,
        );
  const chatFamilyFocus = useSidebarChatFamilyFocus();
  const setChatParentOpenState = useAtomSet(chatParentOpenStateAtom);
  const toggleNestedChildren = (threadKey: string, open: boolean) =>
    setChatParentOpenState((state) => setChatParentOpen(state, threadKey, open));
  const lastActivityOrder = useAtomValue(environmentThreadShells.lastActivityOrderAtom(threadSort));
  const locallyUnreadKeys = useLocallyUnreadThreadKeys(threads);
  const nowMs = useSidebarClock(threads, inboxReturns);
  const availableTags = useAtomValue(
    environmentThreadShells.threadFilterTagsAtom(
      hiddenScheduledTaskThreadKeysAtom(taskEnvironmentIdsKey),
    ),
  );
  const tagFilterOptions = threadTagFilterOptions(availableTags, selectedTags);
  const routeRowThreadKey =
    routeThreadRef === null
      ? null
      : scopedThreadKey(resolveListedAncestorThreadRef(routeThreadRef, threads));
  const isSearchingThreads = threadSearchQuery.trim().length > 0;
  // The open draft's first send names its thread in place; a finalized draft reached by
  // navigation resolves through its redirect instead, and still reveals.
  const routeKeyInPlace = routeDraftThread?.promotedTo != null;

  // History, the palette and links can open a thread the scope hides or the list
  // scrolled away; a remount starts at the top, so each mount scrolls to the open
  // thread once. Render decides the widening, so the first frame of the new route
  // already lists the row; the active row's ref callback scrolls to it.
  const { widensScope: revealWidensScope } = resolveSidebarRouteReveal({
    reveal: routeReveal,
    routeKey: routeRowThreadKey,
    routeKeyInPlace,
    isSearching: isSearchingThreads,
    scopedProjectKeys: chosenScopeProjectKeys,
    delegatedUnderParent,
    findThread: (key) => threads.find((candidate) => threadShellKey(candidate) === key),
    listsThread: (thread) =>
      sidebarSectionsListThread(thread, {
        statusFilter,
        tagFilter,
        locallyUnreadKeys,
        hiddenTaskThreadKeys,
        nowMs,
      }),
  });
  const projectScopeKeys = revealWidensScope ? [] : chosenProjectScopeKeys;
  const scopedMachines = revealWidensScope ? [] : chosenMachines;
  const scopedMachineIds = scopedMachines.map((machine) => machine.environmentId);
  const projectScopeKey =
    projectScopeKeys.length + scopedMachineIds.length === 0
      ? null
      : [...projectScopeKeys, ...scopedMachineIds].join("\n");
  const toggleProjectScopeKey = (key: string) =>
    setProjectScopeKeys(
      projectScopeKeys.includes(key)
        ? projectScopeKeys.filter((candidate) => candidate !== key)
        : [...projectScopeKeys, key],
    );
  const toggleMachineScopeId = (environmentId: EnvironmentId) =>
    setMachineScopeIds(
      scopedMachineIds.includes(environmentId)
        ? scopedMachineIds.filter((candidate) => candidate !== environmentId)
        : [...scopedMachineIds, environmentId],
    );
  // The widened scope outlives the reveal, so it is written back to the persisted
  // scope. Route changes arrive from history, links and the palette, and only this
  // component holds the project groups that decide a widening, so no single
  // navigation handler can make the write.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes a route reveal's widened project and machine scope back to the persisted sidebar scope and clears selection
  useEffect(() => {
    if (!revealWidensScope) return;
    markSidebarRouteRevealWidened(routeReveal);
    clearSelection();
    setPersistedProjectScopeKeys([]);
    setPersistedMachineScopeIds([]);
  }, [
    clearSelection,
    revealWidensScope,
    routeReveal,
    setPersistedProjectScopeKeys,
    setPersistedMachineScopeIds,
  ]);
  const revealActiveRow = useActiveRowReveal(routeReveal, routeRowThreadKey, routeKeyInPlace);
  const [departingThreadKey, setDepartingThreadKey] = useState<string | null>(null);
  if (departingThreadKey !== null && departingThreadKey !== routeThreadKey) {
    setDepartingThreadKey(null);
  }
  const departRouteThread = (threadKey: string) => setDepartingThreadKey(threadKey);
  const stayOnRouteThread = (threadKey: string) =>
    setDepartingThreadKey((current) => (current === threadKey ? null : current));
  const showProjectEnvironments = projectGroupsSpanEnvironments(projectGroups);
  const scratchMachineLabelFor = (
    thread: Pick<SidebarThreadSummary, "environmentId" | "projectId">,
  ) => {
    if (!showProjectEnvironments) return null;
    const project = projectByKey.get(`${thread.environmentId}:${thread.projectId}`);
    if (
      !project ||
      !isScratchProject(project, serverConfigs.get(thread.environmentId)?.scratchWorkspaceRoot)
    ) {
      return null;
    }
    return environmentLabelById.get(thread.environmentId) ?? null;
  };
  // One machine has nothing to tell apart, so the menu lists machines only with more.
  const machineScopeItems = machines.length > 1 ? machines.map(machineScopeItem) : [];
  // Pinning from a row keeps rows in place while the menu is open.
  const projectScopeItems = useOrderWhileOpen(
    lookupProjectScopeItems,
    (item) => item.value,
    projectScopeMenuState.open,
  );
  const scopeItems: readonly SidebarScopeItem[] = [
    {
      value: "all",
      label: machineScopeItems.length > 0 ? t("All machines and projects") : t("All projects"),
      machine: null,
    },
    { value: ADD_PROJECT_SCOPE_ITEM_VALUE, label: t("Add project"), machine: null },
    ...machineScopeItems,
    ...projectScopeItems,
  ];
  const isScopeItemSelected = (item: SidebarScopeItem) =>
    item.machine !== null
      ? scopedMachineIds.includes(item.machine.environmentId)
      : item.value === "all"
        ? projectScopeKeys.length + scopedMachineIds.length === 0
        : projectScopeKeys.includes(item.value);
  // The combobox reports a change only when its value changes, so it holds an
  // item only while that is the whole scope; any other click then registers.
  const selectedScopeItems = scopeItems.filter(isScopeItemSelected);
  const selectedScopeItem = selectedScopeItems.length === 1 ? selectedScopeItems[0]! : null;
  const filteredScopeItems = filterSidebarProjectScopeItems({
    items: scopeItems,
    query: projectScopeMenuState.query,
    matches: (item, query) =>
      projectScopeFilter.contains(item, query, (candidate) => candidate.label),
  });
  const scopedProjectGroups = revealWidensScope ? [] : chosenProjectGroups;
  const scopedProjectRefs = scopedProjectGroups.flatMap((project) => project.memberProjectRefs);
  const scopedProjectKeys = revealWidensScope ? null : chosenScopeProjectKeys;
  const threadSearch = useThreadSearch(
    scopedMachineIds.length === 0
      ? connectedEnvironmentIds
      : connectedEnvironmentIds.filter((environmentId) => scopedMachineIds.includes(environmentId)),
    threadSearchQuery,
    scopedProjectGroups.length === 0
      ? {}
      : { projectIds: scopedProjectRefs.map((projectRef) => projectRef.projectId) },
  );
  const routeDraftIdForRows = routeTarget?.kind === "draft" ? routeTarget.draftId : null;
  const draftTerminalLabels = useDraftTerminalLabels();
  const visibleDraftSessionCount = useComposerDraftStore((store) => {
    let count = 0;
    for (const [draftKey, session] of Object.entries(store.draftThreadsByThreadKey)) {
      if (session.promotedTo != null) {
        continue;
      }
      if (
        draftTerminalLabel(session, draftTerminalLabels) === null &&
        !composerDraftHasUserContent(store.draftsByThreadKey[draftKey])
      ) {
        continue;
      }
      if (
        scopedProjectKeys !== null &&
        !scopedProjectKeys.has(`${session.environmentId}:${session.projectId}`)
      ) {
        continue;
      }
      count += 1;
    }
    return count;
  });

  const openProjectSettings = useStableCallback(
    (projectGroup: SidebarProjectSnapshot, projectRef?: ScopedProjectRef) => {
      if (isMobile) {
        setOpenMobile(false);
      }
      void router.navigate({
        to: "/projects/$projectKey",
        params: {
          projectKey: getSidebarProjectSettingsKey(
            projectGroup,
            projectGroupingSettings,
            projects,
            projectRef,
          ),
        },
      });
    },
  );
  const {
    canPinProjectGroup: canPinProject,
    setProjectGroupPinned,
    toggleProjectGroupPin,
  } = useProjectPin();
  const handleProjectSettings = useStableCallback(
    (
      event: ReactMouseEvent<HTMLElement> | ReactKeyboardEvent<HTMLInputElement>,
      projectGroup: SidebarProjectSnapshot,
    ) => {
      event.preventDefault();
      event.stopPropagation();
      suppressNextScopeChangeRef.current = true;
      dispatchProjectScopeMenu({ type: "project-settings-opened" });
      openProjectSettings(projectGroup);
    },
  );
  const startThreadInProjectFolder = useStableCallback(
    (group: SidebarProjectSnapshot, member: SidebarProjectGroupMember | null) => {
      const preferredProjectRef = resolveThreadActionProjectRef({
        ...newThreadContext,
        activeThread: newThreadContext.activeThread ?? undefined,
      });
      const [entry] = buildSidebarProjectPickerEntries({ groups: [group], preferredProjectRef });
      const project = member ?? entry?.targetProject ?? group;
      if (isMobile) setOpenMobile(false);
      void handleNewThread(scopeProjectRef(project.environmentId, project.id));
    },
  );
  // A machine holds many projects, so the user picks one.
  const startThreadOnMachine = useStableCallback((machine: SidebarMachine) => {
    if (isMobile) setOpenMobile(false);
    openCommandPalette({ open: "new-thread-in", environmentId: machine.environmentId });
  });
  const {
    workingShelfEnabled,
    operatorBlockers,
    needsYouThreads,
    needsYouNowThreads,
    needsYouLaterThreads,
    needsYouSinceOf,
    finishedNotSeenThreads,
    boxCandidateThreads,
    pinnedThreads,
    draggableThreadKeys,
    activeReorderableThreadKeys,
    activeThreads,
    workingThreads,
    snoozedThreads,
    settledThreads,
    snoozeNow,
    searchableThreads,
    settledFolderOptions,
    settledVisibleCount,
    settledCount,
    olderSettledShelf,
    hiddenSettledCount,
    showMoreSettled,
    settledShelfExpanded,
    toggleSettledShelf,
    pinnedShelfExpanded,
    togglePinnedShelf,
    snoozedShelfExpanded,
    toggleSnoozedShelf,
    workingShelfExpanded,
    toggleWorkingShelf,
    folders,
    folderList,
    userFolders,
    toggleFolder,
    allProjectFolders,
    setProjectFoldersExpanded,
    setMachineFoldersExpanded,
    setAllFoldersExpanded,
    toggleFolderOverflow,
    renderedSettledThreads,
    visiblePinnedThreads,
    visibleSnoozedThreads,
    visibleWorkingThreads,
    workingCopyKeys,
    orderedThreadKeys,
    threadByKey,
    settledThreadKeys,
    snoozedThreadKeys,
    sectionByThreadKey,
    pinnedKeys,
    activeKeys,
    pinnedKeysById,
    activeKeysById,
    listedActiveThreads,
    unlisted,
    visibleUnlisted,
    unlistedKeys,
    unlistedExpanded,
    setUnlistedExpanded,
    chatFamilyFiltered,
    nestedRows,
    workingNestedRows,
    topLevelDropKeys,
  } = useSidebarThreads({
    settledFolder: settledFolder?.key,
    statusFilter,
    tagFilter,
    sort: threadSort,
    lastActivityOrder,
    locallyUnreadKeys,
    projectScopeKey,
    scopedProjectKeys,
    serverConfigs,
    connectedEnvironmentIds,
    optimisticDrop,
    threads: listedThreads,
    delegatedUnderParent,
    hiddenTaskThreadKeys,
    routeRowThreadKey,
    departingThreadKey,
    familyKeys: chatFamilyFocus?.keys ?? null,
    nowMs,
    grouping: {
      projects: groupBy.project
        ? {
            groups:
              scopedProjectGroups.length === 0
                ? // An archived project keeps a folder for its active threads, below the rest.
                  tierProjectGroups(projectGroups)
                : scopedProjectGroups,
            keepEmpty: (group) =>
              scopedProjectGroups.length > 0 || (group.pinned && !group.archived),
          }
        : null,
      machines: groupBy.machine
        ? {
            machines: scopedMachines.length === 0 ? machines : scopedMachines,
            keepEnvironmentIds: new Set(scopedMachineIds),
          }
        : null,
    },
  });
  const chatFamilyFocusTitle = chatFamilyFiltered
    ? (threads.find((thread) => threadShellKey(thread) === chatFamilyFocus?.focusKey)?.title ?? "")
    : "";
  const away = useAway();
  const awaySummary =
    away === null
      ? null
      : summarizeWhileAway({
          threads: boxCandidateThreads,
          needsYou: needsYouNowThreads,
          finishedNotSeen: finishedNotSeenThreads,
          away,
        });
  // Only what happened while away decides it, so the strip never appears mid-session; its
  // blocked line counts the box's rows now.
  const whileAway =
    awaySummary !== null && awaySummary.finished + awaySummary.recovered > 0 ? awaySummary : null;
  const repairGroups = collectAutomationRepairs(threads, operatorBlockers.repairs, nowMs);
  const needsYouBoxShown =
    repairGroups.length > 0 ||
    needsYouThreads.length > 0 ||
    finishedNotSeenThreads.length > 0 ||
    operatorBlockers.blockers.length > 0 ||
    whileAway !== null;
  const needsYouFocusFallbackRef = useRef<HTMLDivElement>(null);
  const signInWalk = useSignInWalk();
  const needsYouFocusProps = useNeedsYouFocusFallback(
    needsYouBoxShown && needsYouPanelTarget !== null,
    needsYouFocusFallbackRef,
  );

  // Siblings share a parent: the list's top level, or one machine folder.
  const projectFolderSiblings = (folderKey: string): SidebarProjectFolder[] => {
    const folder = folderList?.find((candidate) => candidate.key === folderKey);
    if (folderList === null || folder?.kind !== "project") return [];
    const parent = folder.member?.environmentId ?? null;
    // Pinned folders lead and archived ones trail, so a folder moves only within its tier.
    const tier = (group: SidebarProjectSnapshot) => (group.archived ? 2 : group.pinned ? 0 : 1);
    return folderList.filter(
      (candidate): candidate is SidebarProjectFolder =>
        candidate.kind === "project" &&
        (candidate.member?.environmentId ?? null) === parent &&
        tier(candidate.group) === tier(folder.group),
    );
  };
  const moveProjectFolder = useStableCallback(
    (folder: SidebarProjectFolder, target: SidebarProjectFolder, placement: "before" | "after") => {
      const movedKey = folder.group.projectKey;
      const orderedKeys = projectFolderSiblings(folder.key)
        .map((sibling) => sibling.group.projectKey)
        .filter((key) => key !== movedKey);
      const at = orderedKeys.indexOf(target.group.projectKey);
      if (at < 0) return;
      orderedKeys.splice(at + (placement === "after" ? 1 : 0), 0, movedKey);
      void moveProjectGroup({
        groups: projectGroups,
        keyOf: (group) => group.projectKey,
        projectsOf: (group) => group.memberProjects,
        orderedKeys,
        movedKey,
      });
    },
  );
  const startProjectFolderDrag = useStableCallback((folderKey: string, event: PointerEvent) => {
    const siblings = projectFolderSiblings(folderKey);
    const from = siblings.findIndex((candidate) => candidate.key === folderKey);
    const list = threadListRef.current;
    if (from < 0 || siblings.length < 2 || list === null) return;
    const folder = siblings[from]!;
    if (!canMoveProjectGroup(folder.group.memberProjects)) return;
    const others = siblings.filter((candidate) => candidate !== folder);
    const rowOf = (selector: string) => list.querySelector(selector)?.closest("li") ?? null;
    let drop: { target: SidebarProjectFolder; placement: "before" | "after" } | null = null;
    let lineKey = "";
    // The list scrolls while the pointer rests near its top or bottom, and the drop line follows
    // the rows that scroll under it, by wheel or by this.
    const scroller = getScrollableAncestors(list, 1)[0] ?? null;
    let pointerY = event.clientY;
    let dragging = false;
    let scrollFrame: number | null = null;
    const scrollStep = () => {
      scrollFrame = null;
      if (scroller === null) return;
      const delta = sidebarDragAutoScrollDelta(pointerY, scroller.getBoundingClientRect());
      const before = scroller.scrollTop;
      scroller.scrollTop = before + delta;
      if (scroller.scrollTop !== before) scrollFrame = requestAnimationFrame(scrollStep);
    };
    const followScroll = () => {
      if (dragging) moveTo(pointerY);
    };
    scroller?.addEventListener("scroll", followScroll, { passive: true });
    const moveTo = (y: number) => {
      // A folder spans its header and its rows, so an open folder is dropped around as a whole.
      const extents = others.flatMap((sibling) => {
        const header = rowOf(`[data-sidebar-row="${CSS.escape(sidebarFolderRowId(sibling.key))}"]`);
        if (header === null) return [];
        const lastThread = sibling.threads.at(-1);
        const last =
          sibling.more !== null
            ? rowOf(`[data-sidebar-row="${CSS.escape(sidebarFolderMoreRowId(sibling.key))}"]`)
            : lastThread
              ? rowOf(`li[data-thread-item="${CSS.escape(threadShellKey(lastThread))}"]`)
              : null;
        const top = header.getBoundingClientRect().top;
        return [{ folder: sibling, top, bottom: (last ?? header).getBoundingClientRect().bottom }];
      });
      const slot = resolveSidebarFolderDropSlot(extents, y);
      drop = null;
      let line: { folderKey: string; offset: number } | null = null;
      if (slot !== null) {
        const { folder: target, top, bottom } = slot.sibling;
        // Either side of its own place leaves the folder where it was.
        if (others.indexOf(target) + (slot.placement === "after" ? 1 : 0) !== from) {
          drop = { target, placement: slot.placement };
          line = { folderKey: target.key, offset: slot.placement === "before" ? 0 : bottom - top };
        }
      }
      // Re-render only when the line moves; pointer moves arrive every frame.
      const nextLineKey = line ? `${line.folderKey}:${line.offset}` : "none";
      if (nextLineKey === lineKey) return;
      lineKey = nextLineKey;
      setProjectFolderDrag({ folderKey, line });
    };
    dragSensorRef.current = new SidebarPointerSensor({
      active: folderKey,
      event,
      options: {
        distance: SIDEBAR_DRAG_DISTANCE,
        onAttach: () => {},
        onFinish: () => {
          if (scrollFrame !== null) cancelAnimationFrame(scrollFrame);
          scroller?.removeEventListener("scroll", followScroll);
          dragSensorRef.current = null;
          setProjectFolderDrag(null);
        },
      },
      onPending: () => {},
      onStart: () => {
        dragging = true;
      },
      onMove: ({ y }) => {
        pointerY = y;
        moveTo(y);
        if (
          scrollFrame === null &&
          scroller !== null &&
          sidebarDragAutoScrollDelta(y, scroller.getBoundingClientRect()) !== 0
        ) {
          scrollFrame = requestAnimationFrame(scrollStep);
        }
      },
      onEnd: () => {
        if (drop) moveProjectFolder(folder, drop.target, drop.placement);
      },
      onCancel: () => {},
      onAbort: () => {},
    });
  });
  const managedFolders = projectScopeMenuState.open ? readThreadFolderEntries() : [];
  const canEditFolders = projectScopeMenuState.open && readThreadFolderTargets().length > 0;
  const managedFolder = managedFolders.find((entry) => entry.key === managedFolderKey);
  const editFolder = async (entry: ThreadFolderEntry, action: "renameFolder" | "deleteFolder") => {
    dispatchProjectScopeMenu({ type: "open-changed", open: false });
    if (await folderActions[action](entry)) {
      setManagedFolderKey(null);
      setSettledFolder((selected) => (selected?.key === entry.key ? null : selected));
    }
  };
  const handleUserFolderContextMenu = useStableCallback(
    (entry: ThreadFolderEntry, position: { x: number; y: number }, source: ContextMenuSource) => {
      const api = readLocalApi();
      if (!api) return;
      const entries = userFolders.map((folder) => folder.entry);
      const index = entries.findIndex((candidate) => candidate.key === entry.key);
      const canChange = readThreadFolderTargets().length > 0;
      void (async () => {
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            [
              {
                id: "rename-folder",
                label: t("Rename folder…"),
                icon: "pencil",
                disabled: !canChange,
              },
              {
                id: "move-up",
                label: t("Move up"),
                disabled: index <= 0,
                separatorBefore: true,
              },
              {
                id: "move-down",
                label: t("Move down"),
                disabled: index < 0 || index >= entries.length - 1,
              },
              {
                id: "delete-folder",
                label: t("Delete folder…"),
                icon: "trash",
                destructive: true,
                disabled: !canChange,
                separatorBefore: true,
              },
            ],
            position,
            source,
          ),
        );
        if (clicked._tag === "Failure") return;
        switch (clicked.value) {
          case "rename-folder":
            await editFolder(entry, "renameFolder");
            return;
          case "delete-folder":
            await editFolder(entry, "deleteFolder");
            return;
          case "move-up":
            await folderActions.moveFolder(entries, entry, -1);
            return;
          case "move-down":
            await folderActions.moveFolder(entries, entry, 1);
            return;
        }
      })();
    },
  );
  const reconnectEnvironment = useReconnectEnvironment();
  const handleMachineFolderContextMenu = useStableCallback(
    (machine: SidebarMachine, position: { x: number; y: number }, source: ContextMenuSource) => {
      const api = readLocalApi();
      if (!api) return;
      const machineFolders = folderList?.filter((folder) => folder.kind === "machine") ?? [];
      const projectFolders = allProjectFolders;
      void (async () => {
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            [
              ...(machine.disconnected ? [{ id: "reconnect", label: t("Reconnect") }] : []),
              { id: "new-thread", label: t("New thread"), disabled: machine.disconnected },
              ...(projectFolders.length > 1
                ? [
                    {
                      id: "collapse-projects",
                      label: t("Collapse all projects"),
                      disabled: projectFolders.every((folder) => folder.collapsed),
                      separatorBefore: true,
                    },
                    {
                      id: "expand-projects",
                      label: t("Expand all projects"),
                      disabled: projectFolders.every((folder) => !folder.collapsed),
                    },
                  ]
                : []),
              ...(machineFolders.length > 1
                ? [
                    {
                      id: "collapse-machines",
                      label: t("Collapse all machines"),
                      disabled: machineFolders.every((folder) => folder.collapsed),
                      separatorBefore: true,
                    },
                    {
                      id: "expand-machines",
                      label: t("Expand all machines"),
                      disabled: machineFolders.every((folder) => !folder.collapsed),
                    },
                  ]
                : []),
            ],
            position,
            source,
          ),
        );
        if (clicked._tag === "Failure") return;
        switch (clicked.value) {
          case "reconnect":
            void reconnectEnvironment(machine.environmentId);
            return;
          case "new-thread":
            startThreadOnMachine(machine);
            return;
          case "collapse-projects":
            setProjectFoldersExpanded(false);
            return;
          case "expand-projects":
            setProjectFoldersExpanded(true);
            return;
          case "collapse-machines":
            setMachineFoldersExpanded(false);
            return;
          case "expand-machines":
            setMachineFoldersExpanded(true);
            return;
        }
      })();
    },
  );
  const handleProjectFolderContextMenu = useStableCallback(
    (
      group: SidebarProjectSnapshot,
      member: SidebarProjectGroupMember | null,
      position: { x: number; y: number },
      source: ContextMenuSource,
    ) => {
      const api = readLocalApi();
      if (!api) return;
      const folderKey = member
        ? sidebarMachineProjectFolderKey(member.environmentId, group.projectKey)
        : group.projectKey;
      // Moving without dragging, from the keyboard or a single click.
      const siblings = projectFolderSiblings(folderKey);
      const index = siblings.findIndex((candidate) => candidate.key === folderKey);
      const previous = siblings[index - 1];
      const next = siblings[index + 1];
      const movable = siblings.length > 1 && canMoveProjectGroup(group.memberProjects);
      const projectFolders = allProjectFolders;
      void (async () => {
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            [
              { id: "new-thread", label: t("New thread") },
              { id: "copy-path", label: t("Copy path") },
              ...(canPinProject(group)
                ? [
                    group.pinned
                      ? { id: "unpin", label: t("Unpin project"), icon: "pin-off" }
                      : { id: "pin", label: t("Pin project"), icon: "pin" },
                  ]
                : []),
              ...(projectFolders.length > 1
                ? [
                    {
                      id: "collapse-others",
                      label: t("Collapse others"),
                      disabled: projectFolders.every(
                        (folder) => folder.collapsed === (folder.key !== folderKey),
                      ),
                      separatorBefore: true,
                    },
                    {
                      id: "collapse-all",
                      label: t("Collapse all"),
                      disabled: projectFolders.every((folder) => folder.collapsed),
                    },
                    {
                      id: "expand-all",
                      label: t("Expand all"),
                      disabled: projectFolders.every((folder) => !folder.collapsed),
                    },
                  ]
                : []),
              ...(movable
                ? [
                    {
                      id: "move-up",
                      label: t("Move up"),
                      disabled: previous === undefined,
                      separatorBefore: true,
                    },
                    { id: "move-down", label: t("Move down"), disabled: next === undefined },
                  ]
                : []),
              {
                id: "project-settings",
                label: t("Project settings"),
                icon: "settings",
                separatorBefore: movable || projectFolders.length > 1,
              },
            ],
            position,
            source,
          ),
        );
        if (clicked._tag === "Failure") return;
        switch (clicked.value) {
          case "new-thread":
            startThreadInProjectFolder(group, member);
            return;
          case "copy-path": {
            const { workspaceRoot } = member ?? group;
            copyPathToClipboard(workspaceRoot, { path: workspaceRoot });
            return;
          }
          case "pin":
          case "unpin":
            setProjectGroupPinned(group, clicked.value === "pin");
            return;
          case "collapse-others":
            setProjectFoldersExpanded(false, folderKey);
            return;
          case "collapse-all":
            setProjectFoldersExpanded(false);
            return;
          case "expand-all":
            setProjectFoldersExpanded(true);
            return;
          case "move-up":
            if (previous) moveProjectFolder(siblings[index]!, previous, "before");
            return;
          case "move-down":
            if (next) moveProjectFolder(siblings[index]!, next, "after");
            return;
          case "project-settings":
            openProjectSettings(
              group,
              member ? scopeProjectRef(member.environmentId, member.id) : undefined,
            );
            return;
        }
      })();
    },
  );

  // Ranked across environments as the palette ranks them, so one
  // environment's list does not sit above another's better matches; rows
  // already shown keep their places while slower environments answer.
  const threadByMatchKey =
    threadSearch.matches.length === 0
      ? null
      : new Map(
          searchableThreads.map((thread) => [
            threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
            thread,
          ]),
        );
  const rankedServerMatches =
    threadByMatchKey === null
      ? []
      : rankMessageMatches(
          threadSearch.matches,
          (match) => {
            const thread = threadByMatchKey.get(threadSearchMatchKey(match));
            return thread ? threadSearchSubject(thread, null) : undefined;
          },
          foldSearchQuery(threadSearchQuery),
          // oxlint-disable-next-line react/purity -- Recency ranking samples the clock when the search matches change; the compiler recomputes it only then.
          Date.now(),
          // A list filter, as on mobile: a pick would move rows unexplained.
          { picks: false },
        );
  const serverMatchByKey = new Map(
    rankedServerMatches.map((match) => [threadSearchMatchKey(match), match] as const),
  );
  const [shownMessageOrder, setShownMessageOrder] = useState<ShownOrder | null>(null);
  const messageOrder = nextShownOrder(
    shownMessageOrder,
    threadSearch.query,
    [...serverMatchByKey.keys()],
    Number.POSITIVE_INFINITY,
  );
  if (messageOrder !== shownMessageOrder) setShownMessageOrder(messageOrder);
  const { titleMatches: threadTitleResults, contentMatches: threadContentResults } =
    searchSidebarThreads(searchableThreads, threadSearchQuery, new Set(messageOrder.keys));
  const threadSearchResults = [...threadTitleResults, ...threadContentResults];
  // Only rows listed for their messages show one, and open find on it.
  const threadSearchMatchByKey = new Map(
    threadContentResults.flatMap((thread) => {
      const key = threadSearchMatchKey({
        environmentId: thread.environmentId,
        threadId: thread.id,
      });
      const match = serverMatchByKey.get(key);
      return match ? [[key, match] as const] : [];
    }),
  );
  const threadSearchResultKeys = threadSearchResults.map((thread) =>
    scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
  );

  // The highlight follows its thread, so rows that arrive late do not move
  // it under Enter; a new query starts at the top.
  const activeSearchResultIndex = Math.max(
    0,
    searchHighlightKey === null ? 0 : threadSearchResultKeys.indexOf(searchHighlightKey),
  );
  const setActiveSearchResultIndex = (index: number | ((index: number) => number)) =>
    setSearchHighlightKey(
      threadSearchResultKeys[
        typeof index === "function" ? index(activeSearchResultIndex) : index
      ] ?? null,
    );
  const moveSearchHighlight = (step: 1 | -1) => {
    const count = threadSearchResults.length;
    setActiveSearchResultIndex((activeSearchResultIndex + step + count) % count);
  };

  const selectableThreads = resolveSidebarSelectableThreads({
    orderedThreadKeys,
    listedThreadKeys: threadByKey,
    boxedThreadKeys: needsYouPanelTarget === null ? null : needsYouThreads.map(threadShellKey),
  });
  const orderedThreadKeysRef = useRef(orderedThreadKeys);
  const selectableThreadKeysRef = useRef(selectableThreads.orderedKeys);
  // Read changing maps/sets through refs so streamed events preserve row callbacks.
  const threadByKeyRef = useRef(threadByKey);
  const settledThreadKeysRef = useRef(settledThreadKeys);
  const snoozedThreadKeysRef = useRef(snoozedThreadKeys);

  const { draftIds, routeDraftComposer } = useSidebarDrafts(
    scopedProjectKeys,
    routeDraftIdForRows,
    draftTerminalLabels,
  );
  // Draft rows sit above the threads, so jumps and traversal reach them first.
  // Search hides them, so they drop out while it is open.
  const listedDraftIds = isSearchingThreads ? EMPTY_DRAFT_IDS : draftIds;
  const draftIdByRowKey = new Map<string, DraftId>(listedDraftIds.map((id) => [`draft:${id}`, id]));
  const orderedRowKeys = [...draftIdByRowKey.keys(), ...orderedThreadKeys];
  const routeDraftRowKey = `draft:${routeDraftIdForRows}`;
  const routeRowKey = draftIdByRowKey.has(routeDraftRowKey) ? routeDraftRowKey : routeRowThreadKey;

  const jumpLabelByKey = (() => {
    const mapping = new Map<string, string>();
    for (const [index, rowKey] of orderedRowKeys.entries()) {
      const jumpCommand = threadJumpCommandForIndex(index);
      if (!jumpCommand) break;
      const label = shortcutLabelForCommand(keybindings, jumpCommand);
      if (label) mapping.set(rowKey, label);
    }
    return mapping;
  })();

  const navigateToThread = (threadRef: ScopedThreadRef) => {
    clearSelection();
    setSelectionAnchor(scopedThreadKey(threadRef));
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
    const landedBefore =
      router.buildLocation({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(threadRef),
      }).pathname === router.state.location.pathname;
    if (landedBefore) return;

    try {
      await navigateToThread(threadRef);
      const landed =
        router.buildLocation({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(threadRef),
        }).pathname === router.state.location.pathname;
      if (!landed) clearPendingFileDrop(dropId);
    } catch {
      clearPendingFileDrop(dropId);
    }
  };

  const navigateToDraft = (draftId: DraftId) => {
    clearSelection();
    if (isMobile) {
      setOpenMobile(false);
    }
    void router.navigate({ to: "/draft/$draftId", params: { draftId } });
  };

  const clearThreadSearch = () => {
    setThreadSearchQuery("");
    setSearchHighlightKey(null);
  };
  const selectThreadSearchResult = (thread: EnvironmentThreadShell) => {
    const ref = scopeThreadRef(thread.environmentId, thread.id);
    // A row listed for a message match opens find on it, as the palette does.
    const match = threadSearchMatchByKey.get(
      threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
    );
    const query = threadSearch.query;
    clearThreadSearch();
    navigateToThread(ref);
    if (match) openThreadFindOnQuery(scopedThreadKey(ref), findForMessageMatch(match, query));
  };
  const handleThreadSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape" && isSearchingThreads) {
      event.preventDefault();
      event.stopPropagation();
      clearThreadSearch();
      return;
    }
    if (threadSearchResults.length === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveSearchHighlight(1);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      moveSearchHighlight(-1);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const result = threadSearchResults[activeSearchResultIndex];
      if (result) selectThreadSearchResult(result);
    }
  };

  // The ref write stops the compiler memoizing this, and every row receives it.
  const startThreadRename = useStableCallback(
    (threadRef: ScopedThreadRef, title: string, copy: boolean) => {
      if (!readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)) return;
      setRenamingThreadRef(threadRef);
      setRenamingCopy(copy);
      setRenamingTitle(title);
      renamingOriginalTitleRef.current = title;
    },
  );
  const cancelThreadRename = () => setRenamingThreadRef(null);
  const commitThreadRename = (threadRef: ScopedThreadRef, title: string) => {
    const originalTitle = renamingOriginalTitleRef.current;
    void (async () => {
      if (!readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)) return;
      const trimmed = title.trim();
      setRenamingThreadRef(null);
      if (trimmed.length === 0) {
        toastManager.add({ type: "warning", title: t("Thread title cannot be empty") });
        return;
      }
      if (trimmed === originalTitle) return;
      const result = await updateThreadMetadata({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, title: trimmed },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: t("Failed to rename thread"),
            description: thrownErrorMessage(error, t) ?? t("An error occurred."),
          }),
        );
      }
    })();
  };

  const readOpensPullRequestsInRightPanel = useStableCallback(() => routeThreadRef !== null);
  const openThreadInSidePanel = (threadRef: ScopedThreadRef) => {
    const hostRef = readRouteThreadRef(router);
    if (hostRef === null) return;
    useRightPanelStore
      .getState()
      .openThread(hostRef, threadRef, readThreadShell(threadRef)?.lineage);
  };

  const handleThreadClick = (event: ReactMouseEvent, threadRef: ScopedThreadRef) => {
    if (isSidebarNestedLinkClick(event.target)) return;
    const isMac = isMacPlatform(navigator.platform);
    const isModClick = isMac ? event.metaKey : event.ctrlKey;
    const threadKey = scopedThreadKey(threadRef);
    if (isModClick) {
      event.preventDefault();
      toggleThreadSelection(threadKey);
      return;
    }
    if (event.shiftKey) {
      event.preventDefault();
      rangeSelectTo(threadKey, selectableThreadKeysRef.current);
      return;
    }
    // macOS keeps counting quick clicks across rows, so only the open row's trailing click is a double-click.
    if (isTrailingDoubleClick(event.detail) && routeThreadKey === threadKey) {
      return;
    }
    if (event.altKey && routeThreadRef !== null) {
      event.preventDefault();
      openThreadInSidePanel(threadRef);
      return;
    }
    navigateToThread(threadRef);
  };

  // Snapshot navigation before partition mutation; background parks use a null plan.
  const planForwardNavigation = (
    threadKey: string,
    coParkingKeys?: ReadonlySet<string>,
  ): (() => void) | null => {
    if (readRouteThreadKey(router) !== threadKey) return null;
    const shell = threadByKeyRef.current.get(threadKey);
    const settledKeys = settledThreadKeysRef.current;
    const snoozedKeys = snoozedThreadKeysRef.current;
    const nextCardKey = resolveNextThreadAfterPark({
      orderedKeys: orderedThreadKeysRef.current,
      currentKey: threadKey,
      isParked: (key) => settledKeys.has(key) || snoozedKeys.has(key) || !!coParkingKeys?.has(key),
      isWorking: (key) => {
        const thread = threadByKeyRef.current.get(key);
        return thread !== undefined && isThreadWorking(thread);
      },
    });
    const nextThread = nextCardKey ? threadByKeyRef.current.get(nextCardKey) : null;
    return nextThread
      ? () => navigateToThread(scopeThreadRef(nextThread.environmentId, nextThread.id))
      : shell
        ? () => void handleNewThread(scopeProjectRef(shell.environmentId, shell.projectId))
        : () => void router.navigate({ to: "/" });
  };

  const attemptSettle = (threadRef: ScopedThreadRef, opts: SettleOptions = {}) => {
    void (async () => {
      const threadKey = scopedThreadKey(threadRef);
      if (settlingThreadKeysRef.current.has(threadKey)) return;
      settlingThreadKeysRef.current.add(threadKey);
      const navigateAfterSettle = planForwardNavigation(threadKey, opts.coSettlingKeys);
      if (navigateAfterSettle) departRouteThread(threadKey);
      const result = await settleThread(threadRef, {
        unmergedWorkConfirmed: opts.unmergedWorkConfirmed ?? false,
        runningChildrenConfirmed: opts.runningChildrenConfirmed ?? false,
        ...(opts.undoNoticeMs === undefined ? {} : { undoNoticeMs: opts.undoNoticeMs }),
      });
      settlingThreadKeysRef.current.delete(threadKey);
      if (result._tag === "Failure") {
        stayOnRouteThread(threadKey);
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: t("Failed to settle thread"),
              description: thrownErrorMessage(error, t) ?? t("An error occurred."),
            }),
          );
        }
        return;
      }
      if (
        shouldNavigateAfterThreadPark({
          threadKey,
          currentThreadKey: readRouteThreadKey(router),
          action: "settle",
          now: new Date().toISOString(),
          thread: readThreadShell(threadRef),
        })
      ) {
        navigateAfterSettle?.();
      } else {
        stayOnRouteThread(threadKey);
      }
    })();
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this sidebar's settle handler in the module-level settleAndAdvance registry
  useEffect(() => registerSettleAndAdvance(attemptSettle), [attemptSettle]);
  /** False when the user cancels; synchronous when there is nothing to ask. */
  const settleThreads = (
    threadKeys: readonly string[],
    undoNoticeMs?: number,
  ): boolean | Promise<boolean> => {
    const coSettlingKeys = new Set(threadKeys);
    const threadRefs = threadKeys.flatMap((threadKey) => {
      const thread = threadByKeyRef.current.get(threadKey);
      return !thread || thread.settledOverride === "settled"
        ? []
        : [scopeThreadRef(thread.environmentId, thread.id)];
    });
    const settleAll = () => {
      for (const threadRef of threadRefs) {
        attemptSettle(threadRef, {
          coSettlingKeys,
          unmergedWorkConfirmed: true,
          runningChildrenConfirmed: true,
          ...(undoNoticeMs === undefined ? {} : { undoNoticeMs }),
        });
      }
      return true;
    };
    // One question for the whole range instead of one per thread.
    const confirmed = confirmDismissingThreads(threadRefs, "settle");
    if (typeof confirmed === "boolean") return confirmed && settleAll();
    return confirmed.then((answer) => answer && settleAll());
  };
  const attemptUnsettle = (threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await unsettleThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: t("Failed to un-settle thread"),
            description: thrownErrorMessage(error, t) ?? t("An error occurred."),
          }),
        );
      }
    })();
  };
  const attemptSetLater = async (threadRef: ScopedThreadRef, later: boolean) => {
    const result = await setThreadLater(threadRef, later);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: t("Failed to update Needs you"),
          description: error instanceof Error ? error.message : t("An error occurred."),
        }),
      );
    }
    return result._tag === "Success";
  };
  const settleFromBox = (threadRef: ScopedThreadRef) =>
    attemptSettle(threadRef, { undoNoticeMs: BOX_SETTLE_UNDO_MS });
  // One question about unmerged work for the whole section; the settles share one Undo notice.
  const settleAllFinished = () => {
    void settleThreads(finishedNotSeenThreads.map(threadShellKey), BOX_SETTLE_UNDO_MS);
  };
  const putBackNeedsYou = (threadRef: ScopedThreadRef) => {
    void attemptSetLater(threadRef, false);
  };
  const decideLater = (threadRef: ScopedThreadRef) => {
    void attemptSetLater(threadRef, true).then((done) => {
      if (!done) return;
      const toastId = toastManager.add({
        type: "info",
        title: t("Moved to Later"),
        actionProps: {
          children: t("Undo"),
          onClick: () => {
            toastManager.close(toastId);
            putBackNeedsYou(threadRef);
          },
        },
      });
    });
  };
  const attemptUnsnooze = (threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await unsnoozeThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: t("Failed to wake thread"),
            description: thrownErrorMessage(error, t) ?? t("An error occurred."),
          }),
        );
      }
    })();
  };
  const restrictBelowPins: Modifier = (args) =>
    restrictBelowSidebarLabel(args, dragLabelOffsetRef.current);
  const dndModifiers = [
    restrictToVerticalAxis,
    restrictBelowPins,
    restrictToFirstScrollableAncestor,
  ];
  const attachListMotionRef = (node: HTMLUListElement) => {
    threadListRef.current = node;
    const motion = createSidebarListMotion(node);
    listMotionRef.current = motion;
    const shiftGuard = createSidebarShiftGuard(node);
    shiftGuardRef.current = shiftGuard;
    return () => {
      // Search replaces this list while the Sidebar stays mounted, and a drag
      // whose rows are gone can never drop. The compiler memoizes this callback
      // with no deps (it reads only refs), so the cleanup runs only on unmount.
      dragSensorRef.current?.cancel();
      motion.dispose();
      shiftGuard.dispose();
      if (listMotionRef.current === motion) listMotionRef.current = null;
      if (shiftGuardRef.current === shiftGuard) shiftGuardRef.current = null;
      if (threadListRef.current === node) threadListRef.current = null;
    };
  };

  const attachTreeRef = (node: HTMLUListElement) => {
    const detachMotion = attachListMotionRef(node);
    const detachTree = attachSidebarTree(node);
    return () => {
      detachTree?.();
      detachMotion();
    };
  };

  // Folder rows only drag out to the composer; folders own their order, so nothing drops in the list.
  const isContextDrag =
    folders !== null || dragState?.contextDrag === true || dragState?.activeSection === "working";
  const dragTargetSection = isContextDrag ? null : (dragState?.targetSection ?? null);
  const finishThreadDrag = (started: boolean) => {
    dragSensorRef.current = null;
    contextDragKeyRef.current = null;
    dragScrollRef.current = null;
    endThreadContextDrag();
    if (started) {
      listMotionRef.current?.release();
      setDragState(null);
    }
  };
  const attachDragSensor = (sensor: SidebarPointerSensor) => {
    dragSensorRef.current = sensor;
  };
  const cancelThreadDrag = () => {
    dragSensorRef.current?.cancel();
  };
  const contextDragThreads = (): ReadonlyArray<ScopedThreadRef> => {
    const key = contextDragKeyRef.current;
    if (key === null || !threadByKeyRef.current.has(key)) return [];
    const selected = useThreadSelectionStore.getState().shownSelection();
    const keys = selected.includes(key) ? selected : [key];
    return keys.flatMap((candidate) => {
      const ref = parseScopedThreadKey(candidate);
      return ref ? [ref] : [];
    });
  };
  const pointerOutsideThreadList = (point: { x: number; y: number }) => {
    // Search results replace the thread list, so only one of them is mounted.
    const bounds = (threadListRef.current ?? searchResultsListRef.current)?.getBoundingClientRect();
    return bounds !== undefined && (point.x < bounds.left || point.x > bounds.right);
  };
  // The path out of the list often crosses dnd-kit's edge zone, which autoscrolls the sidebar.
  const restoreDragScroll = () => {
    const scroll = dragScrollRef.current;
    if (scroll && scroll.viewport.scrollTop !== scroll.top) scroll.viewport.scrollTop = scroll.top;
  };
  const moveThreadContextDrag = (point: { x: number; y: number }) => {
    // Search results cannot reorder, so their context preview starts inside the list.
    const contextDrag = searchResultsListRef.current !== null || pointerOutsideThreadList(point);
    setDragState((current) =>
      current === null || current.contextDrag === contextDrag
        ? current
        : { ...current, contextDrag },
    );
    if (!contextDrag) {
      endThreadContextDrag();
      return false;
    }
    restoreDragScroll();
    const threads = contextDragThreads();
    const threadRef = parseScopedThreadKey(contextDragKeyRef.current ?? "");
    const title = (threadRef && readThreadShell(threadRef)?.title.trim()) || t("Thread");
    moveThreadContextDragGhost(point, { title, count: threads.length });
    return true;
  };
  const dropThreadContextDrag = (point: { x: number; y: number }) => {
    if (!pointerOutsideThreadList(point)) return false;
    restoreDragScroll();
    dropThreadContext(point, contextDragThreads());
    return true;
  };
  // useSensor memoizes options identity; fresh options rebuild DndContext and every sortable row.
  const pointerSensorOptions = {
    distance: SIDEBAR_DRAG_DISTANCE,
    onAttach: attachDragSensor,
    onFinish: finishThreadDrag,
    onMove: moveThreadContextDrag,
    onDrop: dropThreadContextDrag,
  };
  const dndSensors = useSensors(useSensor(SidebarPointerSensor, pointerSensorOptions));
  const sectionByThreadKeyRef = useRef(sectionByThreadKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed rows for drag, sweep, and selection handlers
  useLayoutEffect(() => {
    projectGroupsRef.current = projectGroups;
    orderedThreadKeysRef.current = orderedThreadKeys;
    selectableThreadKeysRef.current = selectableThreads.orderedKeys;
    threadByKeyRef.current = threadByKey;
    settledThreadKeysRef.current = settledThreadKeys;
    snoozedThreadKeysRef.current = snoozedThreadKeys;
    sectionByThreadKeyRef.current = sectionByThreadKey;
    return publishShownThreadKeys(isSearchingThreads ? null : selectableThreads);
  });
  const startActionSweep = useStableCallback(
    (threadRef: ScopedThreadRef, action: SidebarSweepAction, event: PointerEvent) => {
      const originKey = scopedThreadKey(threadRef);
      const originSection = sectionByThreadKeyRef.current.get(originKey);
      const canApply = (key: string) => {
        const thread = threadByKeyRef.current.get(key);
        return (
          thread !== undefined &&
          sectionByThreadKeyRef.current.get(key) === originSection &&
          serverConfigs.has(thread.environmentId)
        );
      };
      let targetKey: string | null = null;
      let sweptKeys: string[] = [];
      const sweepTo = (key: string | null) => {
        if (key === null || key === targetKey) return;
        targetKey = key;
        sweptKeys = resolveSidebarSweepKeys(orderedThreadKeysRef.current, originKey, key, canApply);
        setActionSweep({ action, keys: new Set(sweptKeys) });
      };
      dragSensorRef.current = new SidebarPointerSensor({
        active: originKey,
        event,
        options: {
          distance: SIDEBAR_DRAG_DISTANCE,
          onAttach: () => {},
          onFinish: () => {
            dragSensorRef.current = null;
            setActionSweep(null);
          },
        },
        onPending: () => {},
        onStart: () => sweepTo(originKey),
        onMove: ({ y }) =>
          sweepTo(threadListRef.current && sidebarThreadKeyAtY(threadListRef.current, y)),
        onEnd: () => {
          const keys = sweptKeys.filter(canApply);
          if (action === "settle") {
            void settleThreads(keys);
            return;
          }
          for (const key of keys) {
            const ref = parseScopedThreadKey(key);
            if (ref === null) continue;
            if (action === "unsettle") attemptUnsettle(ref);
            else attemptUnsnooze(ref);
          }
        },
        onCancel: () => {},
        onAbort: () => {},
      });
    },
  );
  // Release during render when server state catches up so canonical order appears in the same frame.
  if (
    optimisticDrop !== null &&
    isOptimisticDropReleased({
      optimisticDrop,
      threads,
      pinnedKeys,
      activeKeys,
      now: snoozeNow,
    })
  ) {
    setOptimisticDrop(null);
  }
  const attemptPin = (threadRefs: ReadonlyArray<ScopedThreadRef>) => {
    void (async () => {
      const failure = (await pinThreadsAtTop(threadRefs)).find(
        (result) => result._tag === "Failure" && !isAtomCommandInterrupted(result),
      );
      if (failure !== undefined && failure._tag === "Failure") {
        const error = squashAtomCommandFailure(failure);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: t("Failed to pin thread"),
            description: thrownErrorMessage(error, t) ?? t("An error occurred."),
          }),
        );
      }
    })();
  };
  const attemptPinThread = (threadRef: ScopedThreadRef) => attemptPin([threadRef]);
  const attemptUnpin = (threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await confirmAndUnpinThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: t("Failed to unpin thread"),
            description: thrownErrorMessage(error, t) ?? t("An error occurred."),
          }),
        );
      }
    })();
  };

  const handleThreadDragStart = (event: DragStartEvent) => {
    const activeKey = String(event.active.id);
    contextDragKeyRef.current = activeKey;
    const activeSection = sectionByThreadKey.get(activeKey);
    if (activeSection === undefined) return;
    listMotionRef.current?.suspend();
    const list = threadListRef.current;
    const viewport = list?.closest('[data-slot="scroll-area-viewport"]');
    dragScrollRef.current = viewport ? { viewport, top: viewport.scrollTop } : null;
    const header = list?.querySelector<HTMLElement>('[data-testid="sidebar-pinned-header"]');
    if (list && header) {
      const listRect = list.getBoundingClientRect();
      const scale = list.offsetWidth > 0 ? listRect.width / list.offsetWidth : 1;
      const headerRect = header.getBoundingClientRect();
      // A listed Pinned header is taller than the label an empty one shows while dragging.
      dragLabelOffsetRef.current =
        Math.max(headerRect.bottom, headerRect.top + SIDEBAR_DRAG_LABEL_HEIGHT * scale) -
        listRect.top;
    } else {
      dragLabelOffsetRef.current = 0;
    }
    setDragState({
      activeKey,
      activeSection,
      targetSection: activeSection,
      contextDrag: false,
      occurredAt: new Date().toISOString(),
      activationY:
        event.activatorEvent instanceof PointerEvent ? event.activatorEvent.clientY : null,
    });
  };
  const hasFolders = (folders !== null && folders.length > 0) || userFolders.length > 0;
  const setAllFoldersExpandedStable = useStableCallback(setAllFoldersExpanded);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- offers open and close for every folder to the command palette while the sidebar shows folders
  useEffect(() => {
    if (!hasFolders) return;
    return publishSidebarFolderControls({ setAllExpanded: setAllFoldersExpandedStable });
  }, [hasFolders, setAllFoldersExpandedStable]);
  const sidebarListItemsFresh = ((): readonly SidebarListItem[] => {
    const rowsOf = (
      list: readonly EnvironmentThreadShell[],
      section: SidebarSection,
    ): SidebarListItem[] =>
      list.map((thread) => {
        const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
        return { kind: "thread", key, section };
      });
    // Folders keep a pinned open project, or a project or machine the user filtered to, so it can start a thread.
    if (
      !hasFolders &&
      !olderSettledShelf.failed &&
      hiddenSettledCount !== null &&
      pinnedThreads.length +
        activeThreads.length +
        workingThreads.length +
        snoozedThreads.length +
        settledCount ===
        0
    ) {
      return [];
    }
    const items: SidebarListItem[] = [{ kind: "marker", marker: "pinned-header" }];
    const pinnedRows = rowsOf(visiblePinnedThreads, "pinned");
    items.push(...pinnedRows);
    items.push({ kind: "marker", marker: "pinned-divider" });
    const activeRows = rowsOf(
      folders === null
        ? listedActiveThreads
        : listedActiveThreads.filter((thread) => !unlistedKeys.has(threadShellKey(thread))),
      "active",
    );
    items.push({ kind: "marker", marker: "active-placeholder" });
    items.push(...activeRows);
    if (unlisted.length > 0) {
      items.push({ kind: "marker", marker: "agents-header" });
      items.push(...rowsOf(visibleUnlisted, "active"));
    }
    if (workingThreads.length > 0) {
      items.push({ kind: "marker", marker: "working-header" });
      items.push(...rowsOf(visibleWorkingThreads, "working"));
    }
    if (snoozedThreads.length > 0) {
      items.push({ kind: "marker", marker: "snoozed-header" });
      items.push(...rowsOf(visibleSnoozedThreads, "snoozed"));
    }
    items.push({ kind: "marker", marker: "settled-header" });
    const settledRows = rowsOf(renderedSettledThreads, "settled");
    items.push({ kind: "marker", marker: "settled-placeholder" });
    items.push(...settledRows);
    return items;
  })();
  // Preserve the list while streamed updates leave order unchanged to retain row memoization.
  const sidebarListItemsKey = sidebarListItemsFresh
    .map((item) => (item.kind === "thread" ? item.section + ":" + item.key : item.marker))
    .join("\n");
  const [sidebarListItemsState, setSidebarListItems] = useState(sidebarListItemsFresh);
  const [sidebarListItemsKeyState, setSidebarListItemsKeyState] = useState(sidebarListItemsKey);
  let sidebarListItems = sidebarListItemsState;
  if (sidebarListItemsKeyState !== sidebarListItemsKey) {
    setSidebarListItemsKeyState(sidebarListItemsKey);
    setSidebarListItems(sidebarListItemsFresh);
    // Update the local list too; threadByKey already omits rows moved into collapsed shelves.
    sidebarListItems = sidebarListItemsFresh;
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the dnd-kit drag sensor when the dragged row leaves the list
  useEffect(() => {
    if (
      dragState !== null &&
      !sidebarListItems.some((item) => item.kind === "thread" && item.key === dragState.activeKey)
    ) {
      cancelThreadDrag();
    }
  }, [cancelThreadDrag, dragState, sidebarListItems]);
  // The draft block grows and shrinks in place; every other change adds, removes or moves a row.
  const listMotionSizeKey = `${visibleDraftSessionCount}:${routeDraftIdForRows ?? ""}`;
  const listMotionAnimate =
    dragState === null &&
    needsYouThreads.length + sidebarListItems.length + visibleDraftSessionCount > 0;
  const shelfExpansionKey = [
    pinnedShelfExpanded,
    unlistedExpanded,
    workingShelfExpanded,
    snoozedShelfExpanded,
    settledShelfExpanded,
  ].join(":");
  const previousShelfExpansionKeyRef = useRef(shelfExpansionKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records moved rows and measures the list after every commit so the motion controller animates what changed
  useLayoutEffect(() => {
    shiftGuardRef.current?.update();
    // Shelf rows would travel over stationary headers below the bottom-anchored shelf.
    const shelvesUnchanged = previousShelfExpansionKeyRef.current === shelfExpansionKey;
    previousShelfExpansionKeyRef.current = shelfExpansionKey;
    listMotionRef.current?.update(listMotionAnimate && shelvesUnchanged, listMotionSizeKey);
  });
  const sortableItems =
    workingCopyKeys.size === 0
      ? sidebarListItems
      : sidebarListItems.filter(
          (item) =>
            item.kind !== "thread" || item.section !== "working" || !workingCopyKeys.has(item.key),
        );
  const resolveDropTarget = (activeKey: string, overId: string) =>
    resolveSidebarDropTarget(
      sortableItems,
      activeKey,
      overId,
      pinnedShelfExpanded ? undefined : pinnedKeys,
    );
  const handleThreadDragOver = (event: DragOverEvent) => {
    const target = event.over
      ? resolveDropTarget(String(event.active.id), String(event.over.id))
      : null;
    setDragState((current) =>
      current === null || current.activeKey !== String(event.active.id)
        ? current
        : { ...current, targetSection: target?.section ?? null },
    );
  };
  const sortableIds = sortableItems.map(sidebarListItemId);
  // Keep non-drag orders constant to preserve sorting strategy and row identity during streaming.
  const { settledOrder: draggedSettledOrder, activeOrder: draggedActiveOrder } =
    dragState === null
      ? NO_DRAGGED_ORDERS
      : resolveDraggedOrders({
          drag: dragState,
          threadByKey,
          settledThreads,
          activeThreads,
          workingShelfEnabled,
          sort: threadSort,
          lastActivityOrder,
        });
  const activeTimeOrdered = workingShelfEnabled || threadSort !== "default";
  const sidebarSortingStrategy = createSidebarSortingStrategy({
    items: sortableItems,
    enabled: !isContextDrag,
    boundaryLabelHeight: SIDEBAR_DRAG_LABEL_HEIGHT,
    settledOrder: draggedSettledOrder,
    ...(draggedActiveOrder === undefined ? {} : { activeOrder: draggedActiveOrder }),
    settledExpanded: settledShelfExpanded,
    pinnedExpanded: pinnedShelfExpanded,
    settledVisibleCount,
    routeThreadKey: routeRowThreadKey,
    snoozedThreadCount: snoozedThreads.length,
  });
  const draggedThreadKey = dragState?.activeKey;
  const draggedFromSection = dragState?.activeSection;
  const dragActivationY = dragState?.activationY;
  const dndCollisionDetection = (() => {
    if (draggedThreadKey === undefined || draggedFromSection === undefined)
      return createSidebarCollisionDetection(() => true);
    const source = threadByKey.get(draggedThreadKey);
    if (source === undefined) return createSidebarCollisionDetection(() => false);
    return createSidebarCollisionDetection(
      (id) => {
        const target = resolveDropTarget(draggedThreadKey, id);
        if (target === null) return false;
        return (
          planSidebarThreadDrop({
            activeKey: draggedThreadKey,
            activeSection: draggedFromSection,
            activePinned: source.pinnedAt != null,
            activeSettled: source.settledOverride === "settled",
            supportsSettlement: serverConfigs.has(source.environmentId),
            target,
            pinnedOrder: pinnedKeys,
            pinnedKeysById,
            reorderableKeys: draggableThreadKeys,
            activeOrder: activeKeys,
            activeKeysById,
            activeReorderableKeys: activeReorderableThreadKeys,
            activeTimeOrdered,
            topLevelKeys: topLevelDropKeys,
          }).kind !== "none"
        );
      },
      {
        items: sortableItems,
        activationY: dragActivationY ?? null,
      },
    );
  })();
  const handleThreadDragEnd = (event: DragEndEvent) => {
    if (folders !== null) return;
    const activeKey = String(event.active.id);
    const activeSection = sectionByThreadKey.get(activeKey);
    const target = event.over === null ? null : resolveDropTarget(activeKey, String(event.over.id));
    const activeThread = threadByKey.get(activeKey);
    if (activeSection === undefined || target === null || activeThread === undefined) return;
    const threadRef = scopeThreadRef(activeThread.environmentId, activeThread.id);
    const plan = planSidebarThreadDrop({
      activeKey,
      activeSection,
      activePinned: activeThread.pinnedAt != null,
      activeSettled: activeThread.settledOverride === "settled",
      supportsSettlement: serverConfigs.has(activeThread.environmentId),
      target,
      pinnedOrder: pinnedKeys,
      pinnedKeysById,
      reorderableKeys: draggableThreadKeys,
      activeOrder: activeKeys,
      activeKeysById,
      activeReorderableKeys: activeReorderableThreadKeys,
      activeTimeOrdered,
      topLevelKeys: topLevelDropKeys,
    });
    if (plan.kind === "none") return;
    if (plan.kind === "settle" && settlingThreadKeysRef.current.has(activeKey)) return;
    const assignments =
      plan.kind === "pin"
        ? [
            ...(plan.orderKey === undefined ? [] : [{ id: activeKey, orderKey: plan.orderKey }]),
            ...plan.extraAssignments,
          ]
        : plan.kind === "reorder-pinned" || plan.kind === "move-active"
          ? plan.assignments
          : [];
    if (
      !checkThreadOperations(
        [activeKey, ...assignments.map(({ id }) => id)].flatMap((key) => {
          const thread = threadByKey.get(key);
          return thread ? [thread] : [];
        }),
      )
    )
      return;
    const drop = {
      key: activeKey,
      sourceSection: activeSection,
      section: target.section,
      occurredAt: new Date().toISOString(),
      clearsSnooze:
        plan.kind === "pin" ||
        plan.kind === "settle" ||
        (plan.kind === "move-active" && plan.unsnooze),
      order: plan.kind === "settle" ? null : plan.order,
      // Stored keys, not sort keys: an unpinned row gaining its implied key is not a foreign write.
      keysAtDrop:
        target.section === "active"
          ? new Map([...threadByKey].map(([key, thread]) => [key, thread.activeOrderKey ?? null]))
          : pinnedKeysById,
      assignedKeys: new Map(assignments.map(({ id, orderKey }) => [id, orderKey])),
    };
    setOptimisticDrop(drop);
    void (async () => {
      const run = async (
        operation: Promise<AtomCommandResult<unknown, unknown>>,
        title: string,
      ) => {
        const result = await operation;
        if (result._tag === "Success") return true;
        setOptimisticDrop((current) => (current === drop ? null : current));
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title,
              description: thrownErrorMessage(error, t) ?? t("An error occurred."),
            }),
          );
        }
        return false;
      };
      switch (plan.kind) {
        case "settle": {
          settlingThreadKeysRef.current.add(activeKey);
          const navigateAfterSettle = planForwardNavigation(activeKey);
          if (navigateAfterSettle) departRouteThread(activeKey);
          const settled = await run(settleThread(threadRef), t("Failed to settle thread")).finally(
            () => settlingThreadKeysRef.current.delete(activeKey),
          );
          if (
            settled &&
            shouldNavigateAfterThreadPark({
              threadKey: activeKey,
              currentThreadKey: readRouteThreadKey(router),
              action: "settle",
              now: new Date().toISOString(),
              thread: readThreadShell(threadRef),
            })
          )
            navigateAfterSettle?.();
          else stayOnRouteThread(activeKey);
          return;
        }
        case "move-active":
          if (plan.unpin && !(await run(unpinThread(threadRef), t("Failed to unpin thread"))))
            return;
          if (
            plan.unsettle &&
            !(await run(unsettleThread(threadRef), t("Failed to un-settle thread")))
          )
            return;
          if (plan.unsnooze && !(await run(unsnoozeThread(threadRef), t("Failed to wake thread"))))
            return;
          break;
        case "pin":
          if (
            !(await run(
              pinThread(threadRef, plan.orderKey === undefined ? {} : { orderKey: plan.orderKey }),
              t("Failed to pin thread"),
            ))
          )
            return;
          break;
        case "reorder-pinned":
          break;
      }
      const keyWrites = plan.kind === "pin" ? plan.extraAssignments : plan.assignments;
      for (const assignment of keyWrites) {
        const thread = threadByKey.get(assignment.id);
        if (thread === undefined) continue;
        if (
          !(await run(
            (plan.kind === "move-active" ? reorderActiveThread : reorderPinnedThread)(
              scopeThreadRef(thread.environmentId, thread.id),
              assignment.orderKey,
            ),
            plan.kind === "move-active"
              ? t("Failed to reorder active threads")
              : t("Failed to reorder pinned threads"),
          ))
        )
          return;
      }
    })();
  };
  const performSnooze = async (
    threadRef: ScopedThreadRef,
    preset: Pick<SnoozePreset, "snoozedUntil">,
    opts: { coSnoozingKeys?: ReadonlySet<string> } = {},
  ) => {
    const threadKey = scopedThreadKey(threadRef);
    if (snoozingThreadKeysRef.current.has(threadKey)) {
      return { status: "skipped" } as const;
    }
    snoozingThreadKeysRef.current.add(threadKey);
    const navigateAfterSnooze = planForwardNavigation(threadKey, opts.coSnoozingKeys);
    if (navigateAfterSnooze) departRouteThread(threadKey);
    const result = await snoozeThread(threadRef, preset.snoozedUntil);
    snoozingThreadKeysRef.current.delete(threadKey);
    if (result._tag === "Failure") {
      stayOnRouteThread(threadKey);
      return isAtomCommandInterrupted(result)
        ? ({ status: "interrupted" } as const)
        : ({ status: "failure", error: squashAtomCommandFailure(result) } as const);
    }
    if (
      shouldNavigateAfterThreadPark({
        threadKey,
        currentThreadKey: readRouteThreadKey(router),
        action: "snooze",
        now: new Date().toISOString(),
        thread: readThreadShell(threadRef),
      })
    ) {
      navigateAfterSnooze?.();
    } else {
      stayOnRouteThread(threadKey);
    }
    return { status: "success" } as const;
  };
  const attemptSnooze = useStableCallback(
    (
      threadRef: ScopedThreadRef,
      preset: Pick<SnoozePreset, "snoozedUntil">,
      opts: { coSnoozingKeys?: ReadonlySet<string> } = {},
    ) => {
      void (async () => {
        const outcome = await performSnooze(threadRef, preset, opts);
        if (outcome.status === "failure") {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: t("Failed to snooze thread"),
              description: thrownErrorMessage(outcome.error, t) ?? t("An error occurred."),
            }),
          );
          return;
        }
      })();
    },
  );

  const handleMultiSelectContextMenu = useStableCallback(
    async (position: { x: number; y: number }, source: ContextMenuSource) => {
      const api = readLocalApi();
      if (!api) return;
      const threadKeys = useThreadSelectionStore.getState().shownSelection();
      if (threadKeys.length === 0) return;
      const count = threadKeys.length;
      const selectionNow = new Date();
      const selectedThreads = threadKeys.flatMap((threadKey) => {
        const thread = threadByKeyRef.current.get(threadKey);
        return thread ? [thread] : [];
      });
      const settlingThreads = selectedThreads.filter(
        (thread) => thread.settledOverride !== "settled",
      );
      const canSnoozeSelection = selectedThreads.every(
        (thread) =>
          serverConfigs.has(thread.environmentId) &&
          canSnooze(thread, { now: selectionNow.toISOString() }),
      );
      const titleRegenerationThreads = selectedThreads.filter((thread) =>
        serverConfigs.has(thread.environmentId),
      );
      const regeneratableTitleThreads = titleRegenerationThreads.filter(
        (thread) => thread.titleRegeneration == null,
      );
      const titleRegenerationMenuItem = buildBulkTitleRegenerationContextMenuItem({
        supportedCount: titleRegenerationThreads.length,
        actionableCount: regeneratableTitleThreads.length,
      });
      const pinnedSelectedThreads = selectedThreads.filter(
        (thread) => serverConfigs.has(thread.environmentId) && thread.pinnedAt != null,
      );
      // Running threads cannot be archived, so the rest go and those stay selected.
      const archivableThreads = selectedThreads.filter((thread) =>
        threadRuntimeCanArchive(thread.runtime),
      );
      const unpinnedSelectedThreads = selectedThreads.filter(
        (thread) => serverConfigs.has(thread.environmentId) && thread.pinnedAt == null,
      );
      const pinMenuItem = buildBulkPinContextMenuItem({
        unpinnedCount: unpinnedSelectedThreads.length,
      });
      const unpinMenuItem = buildBulkUnpinContextMenuItem({
        pinnedCount: pinnedSelectedThreads.length,
      });
      const selectedThreadRefs = selectedThreads.map((thread) =>
        scopeThreadRef(thread.environmentId, thread.id),
      );
      const selectionFolderState = readThreadFolderMenuState(selectedThreadRefs);
      // Presets sync across environments, so the first selected thread's stand for all.
      const menuOpenedAt = new Date();
      const snoozePresets = resolveSnoozePresets(
        menuOpenedAt,
        timestampFormat,
        selectedThreads[0]!.environmentId,
      );
      const clicked = await settlePromise(() =>
        api.contextMenu.show(
          [
            ...(pinMenuItem
              ? [{ ...pinMenuItem, disabled: !canOperateThreads(unpinnedSelectedThreads) }]
              : []),
            ...(unpinMenuItem
              ? [{ ...unpinMenuItem, disabled: !canOperateThreads(pinnedSelectedThreads) }]
              : []),
            {
              id: "settle",
              label: t("Settle ({count})", { count }),
              disabled: settlingThreads.length === 0 || !canOperateThreads(settlingThreads, true),
            },
            ...(canSnoozeSelection
              ? [
                  {
                    id: "snooze",
                    label: t("Snooze ({count})", { count }),
                    disabled: !canOperateThreads(selectedThreads, true),
                    children: [
                      ...snoozePresets.map((preset) => ({
                        id: `snooze:${preset.id}`,
                        label: preset.label,
                        detail: preset.whenLabel,
                        disabled: !canOperateThreads(selectedThreads, true),
                      })),
                      {
                        id: "snooze:custom",
                        label: t("Custom…"),
                        separatorBefore: snoozePresets.length > 0,
                        disabled: !canOperateThreads(selectedThreads, true),
                      },
                    ],
                  },
                ]
              : []),
            ...(titleRegenerationMenuItem
              ? [
                  {
                    ...titleRegenerationMenuItem,
                    disabled:
                      titleRegenerationMenuItem.disabled ||
                      !canOperateThreads(regeneratableTitleThreads),
                  },
                ]
              : []),
            ...(selectionFolderState
              ? [
                  {
                    ...buildThreadFolderMenuItem(selectionFolderState),
                    disabled: !canOperateThreads(selectedThreads),
                  },
                ]
              : []),
            ...(selectedThreads.every((thread) => serverConfigs.has(thread.environmentId))
              ? [buildThreadTagsMenuItem(readThreadTagsMenuState(selectedThreadRefs))]
              : []),
            { id: "mark-unread", label: t("Mark unread ({count})", { count }) },
            {
              id: "archive",
              label: t("Archive ({count})", { count: archivableThreads.length }),
              disabled: archivableThreads.length === 0 || !canOperateThreads(archivableThreads),
            },
            {
              id: "delete",
              label: t("Delete ({count})", { count }),
              destructive: true,
              disabled: !canOperateThreads(selectedThreads),
            },
          ],
          position,
          source,
        ),
      );
      if (clicked._tag === "Failure" || clicked.value === null) return;
      const actionTargets =
        clicked.value === "pin"
          ? unpinnedSelectedThreads
          : clicked.value === "unpin"
            ? pinnedSelectedThreads
            : clicked.value === "regenerate-title"
              ? regeneratableTitleThreads
              : clicked.value === "archive"
                ? archivableThreads
                : clicked.value === "settle"
                  ? settlingThreads.flatMap((thread) => {
                      const current = threadByKeyRef.current.get(
                        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
                      );
                      return current && current.settledOverride !== "settled" ? [current] : [];
                    })
                  : selectedThreads;
      if (clicked.value === "settle" && actionTargets.length === 0) return;
      if (
        clicked.value !== "mark-unread" &&
        !checkThreadOperations(actionTargets, isThreadTriageAction(clicked.value))
      )
        return;
      if (isThreadFolderMenuAction(clicked.value)) {
        clearSelection();
        await folderActions.runMenuAction(clicked.value, selectedThreadRefs);
        return;
      }
      if (clicked.value.startsWith("tag:")) {
        await runThreadTagAction(clicked.value, selectedThreadRefs);
        return;
      }
      if (clicked.value?.startsWith("snooze:")) {
        const preset =
          clicked.value === "snooze:custom"
            ? await requestCustomSnooze()
            : pickSnoozePreset(
                snoozePresets,
                clicked.value.slice("snooze:".length),
                timestampFormat,
                selectedThreads[0]!.environmentId,
              );
        if (preset) {
          const coSnoozingKeys = new Set(threadKeys);
          clearSelection();
          const outcomes = await Promise.all(
            selectedThreads.map(async (thread) => {
              const threadRef = scopeThreadRef(thread.environmentId, thread.id);
              const outcome = await performSnooze(threadRef, preset, { coSnoozingKeys });
              return { outcome, threadRef };
            }),
          );
          const snoozedThreadRefs = outcomes.flatMap(({ outcome, threadRef }) =>
            outcome.status === "success" ? [threadRef] : [],
          );
          const failures = outcomes.flatMap(({ outcome }) =>
            outcome.status === "failure" ? [outcome.error] : [],
          );

          if (failures.length > 0) {
            const firstError = failures[0];
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title:
                  snoozedThreadRefs.length > 0
                    ? tn(
                        failures.length,
                        "Failed to snooze {count} thread",
                        "Failed to snooze {count} threads",
                      )
                    : t("Failed to snooze threads"),
                description:
                  firstError instanceof Error ? firstError.message : t("An error occurred."),
              }),
            );
          }
        }
        return;
      }
      if (clicked.value === "pin") {
        attemptPin(
          unpinnedSelectedThreads.map((thread) => scopeThreadRef(thread.environmentId, thread.id)),
        );
        clearSelection();
        return;
      }
      if (clicked.value === "unpin") {
        for (const thread of pinnedSelectedThreads) {
          attemptUnpin(scopeThreadRef(thread.environmentId, thread.id));
        }
        clearSelection();
        return;
      }
      if (clicked.value === "regenerate-title") {
        clearSelection();
        const toast = titleRegenerationToast(
          await Promise.all(
            regeneratableTitleThreads.map((thread) =>
              regenerateThreadTitle({
                environmentId: thread.environmentId,
                input: { threadId: thread.id },
              }),
            ),
          ),
        );
        if (toast) toastManager.add(toast);
        return;
      }
      if (clicked.value === "settle") {
        const settled = settleThreads(
          actionTargets.map((thread) =>
            scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          ),
        );
        // A cancelled question keeps the selection, so the user can act on it again.
        if (await settled) clearSelection();
        return;
      }
      if (clicked.value === "mark-unread") {
        for (const threadKey of threadKeys) {
          const thread = threadByKeyRef.current.get(threadKey);
          if (thread) markThreadUnread(scopeThreadRef(thread.environmentId, thread.id));
        }
        clearSelection();
        return;
      }
      if (clicked.value === "archive") {
        const archiveRefs = archivableThreads.map((thread) =>
          scopeThreadRef(thread.environmentId, thread.id),
        );
        // The running-children question asks before archiving, so it stands in for this one.
        if (confirmThreadArchive && !threadsHaveRunningChildren(archiveRefs, "archive")) {
          const confirmed = await settlePromise(() =>
            api.dialogs.confirm(
              tn(archivableThreads.length, "Archive {count} thread?", "Archive {count} threads?"),
            ),
          );
          if (confirmed._tag === "Failure" || !confirmed.value) return;
        }
        if (!(await confirmDismissingThreads(archiveRefs, "archive"))) return;
        const results = await Promise.all(
          archiveRefs.map((threadRef) =>
            archiveThread(threadRef, { runningChildrenConfirmed: true }),
          ),
        );
        const failure = results
          .filter((result) => result._tag === "Failure")
          .find((result) => !isAtomCommandInterrupted(result));
        if (failure !== undefined) {
          const error = squashAtomCommandFailure(failure);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: t("Failed to archive threads"),
              description: error instanceof Error ? error.message : t("An error occurred."),
            }),
          );
        }
        removeFromSelection(
          archivableThreads.map((thread) =>
            scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          ),
        );
        return;
      }
      if (clicked.value !== "delete") return;
      if (confirmThreadDelete) {
        const confirmed = await settlePromise(() =>
          api.dialogs.confirm(
            [
              tn(count, "Delete {count} thread?", "Delete {count} threads?"),
              t("This permanently clears conversation history for these threads."),
            ].join("\n"),
            { variant: "destructive" },
          ),
        );
        if (confirmed._tag === "Failure" || !confirmed.value) return;
      }
      if (
        !checkThreadOperations(
          threadKeys.flatMap((threadKey) => {
            const thread = threadByKeyRef.current.get(threadKey);
            return thread ? [thread] : [];
          }),
        )
      )
        return;
      const { deletedThreadKeys, firstFailure } = await deleteSelectedThreadEntries({
        entries: threadKeys.map((threadKey) => ({ threadKey })),
        delete: async ({ threadKey }, deletedThreadKeys) => {
          const thread = threadByKeyRef.current.get(threadKey);
          if (!thread) return null;
          return deleteThread(scopeThreadRef(thread.environmentId, thread.id), {
            deletedThreadKeys,
          });
        },
      });
      if (firstFailure !== null) {
        const firstError = squashAtomCommandFailure(firstFailure);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: t("Failed to delete threads"),
            description: thrownErrorMessage(firstError, t) ?? t("An error occurred."),
          }),
        );
      }
      removeFromSelection(
        getThreadKeysToDeselectAfterDelete(threadKeys, deletedThreadKeys, (threadKey) => {
          const threadRef = parseScopedThreadKey(threadKey);
          return threadRef !== null && readThreadShell(threadRef) !== null;
        }),
      );
    },
  );

  const handleDraftContextMenu = useStableCallback(
    (draftId: DraftId, position: { x: number; y: number }, source: ContextMenuSource) => {
      void (async () => {
        const api = readLocalApi();
        const session = useComposerDraftStore.getState().getDraftSession(draftId);
        if (!api || !session || session.promotedTo) return;
        const projectGroup = projectGroupsRef.current.find((group) =>
          group.memberProjectRefs.some(
            (ref) =>
              ref.environmentId === session.environmentId && ref.projectId === session.projectId,
          ),
        );
        const workspacePath =
          session.worktreePath ??
          projectByKey.get(`${session.environmentId}:${session.projectId}`)?.workspaceRoot;
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            buildDraftActionMenuItems({
              hasPath: Boolean(workspacePath),
              hasBranch: Boolean(session.branch),
              hasProject: projectGroup != null,
            }),
            position,
            source,
          ),
        );
        if (clicked._tag === "Failure") return;
        switch (clicked.value) {
          case "project-settings":
            if (projectGroup)
              openProjectSettings(projectGroup, {
                environmentId: session.environmentId,
                projectId: session.projectId,
              });
            return;
          case "copy-path":
            if (workspacePath) copyPathToClipboard(workspacePath, { path: workspacePath });
            return;
          case "copy-branch":
            if (session.branch) copyBranchToClipboard(session.branch, { branch: session.branch });
            return;
          case "discard": {
            // The menu may outlive draft promotion; discarding then would strand the send.
            const current = useComposerDraftStore.getState().getDraftSession(draftId);
            if (current && !current.promotedTo) discardComposerDraft(draftId);
            return;
          }
        }
      })();
    },
  );

  const handleThreadContextMenu = useStableCallback(
    (
      threadRef: ScopedThreadRef,
      position: { x: number; y: number },
      copy: boolean,
      source: ContextMenuSource,
      fromSearch = false,
    ) => {
      void (async () => {
        const api = readLocalApi();
        if (!api) return;
        const threadKey = scopedThreadKey(threadRef);
        const selectionState = useThreadSelectionStore.getState();
        // Search results are not selectable rows, so they always act on their own thread.
        if (!fromSearch && selectionState.shownSelection().includes(threadKey)) {
          await handleMultiSelectContextMenu(position, source);
          return;
        }
        // Search results also reach threads in collapsed shelves, which are not rendered rows.
        const thread =
          threadByKeyRef.current.get(threadKey) ??
          searchableThreads.find((candidate) => threadShellKey(candidate) === threadKey);
        if (!thread) return;
        const threadWorkspacePath =
          thread.worktreePath ??
          projectByKey.get(`${thread.environmentId}:${thread.projectId}`)?.workspaceRoot ??
          null;
        const configLoaded = serverConfigs.has(thread.environmentId);
        const supportsAutoSettleOptOut =
          serverConfigs.get(thread.environmentId)?.environment.capabilities
            .threadAutoSettleOptOut === true;
        const isRegeneratingTitle = thread.titleRegeneration != null;
        const isSettled = settledThreadKeysRef.current.has(threadKey);
        const isSnoozed = snoozedThreadKeysRef.current.has(threadKey);
        const isPinned = thread.pinnedAt != null;
        const snoozePresets = resolveSnoozePresets(
          new Date(),
          timestampFormat,
          thread.environmentId,
        );
        const parentRef = readLoadedChatParentRef(thread);
        const threadProjectGroup =
          projectGroupsRef.current.find((project) =>
            project.memberProjectRefs.some(
              (projectRef) =>
                projectRef.environmentId === thread.environmentId &&
                projectRef.projectId === thread.projectId,
            ),
          ) ?? null;
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            buildThreadActionMenuItems({
              canGoToParent: parentRef !== null,
              canOpenInSidePanel: routeThreadKey !== null && routeThreadKey !== threadKey,
              canOperate: readEnvironmentScope(
                threadRef.environmentId,
                AuthOrchestrationOperateScope,
              ),
              canTriage: threadTriagePermitted(threadRef.environmentId),
              branch: thread.branch ?? null,
              // An archived project is not a filter choice.
              projectFilter:
                threadProjectGroup && !threadProjectGroup.archived
                  ? {
                      label: threadProjectGroup.displayName,
                      isActive: projectScopeKeys.includes(threadProjectGroup.projectKey),
                    }
                  : null,
              familyFilter: chatFamilyFiltered
                ? { isActive: true }
                : chatParentRef(thread) !== null ||
                    threads.some((candidate) => {
                      const parent = chatParentRef(candidate);
                      return parent !== null && scopedThreadKey(parent) === threadKey;
                    })
                  ? { isActive: false }
                  : null,
              isPinned,
              isSettled,
              autoSettleEnabled: thread.autoSettleDisabledAt == null,
              isSnoozed,
              canSnoozeNow: canSnooze(thread, { now: new Date().toISOString() }),
              needsYou: readThreadNeedsYou(threadRef),
              isRegeneratingTitle,
              isRunning: !threadRuntimeCanArchive(thread.runtime),
              hasCompletedRun: thread.latestRun?.completedAt != null,
              canShareWithGuest: appAtomRegistry.get(
                canShareWithGuestAtom(threadRef.environmentId),
              ),
              canTurnIntoProject: canTurnThreadIntoProject(threadRef),
              folders: readThreadFolderMenuState([threadRef]),
              ...(configLoaded ? { tags: readThreadTagsMenuState([threadRef]) } : {}),
              preferenceItems: appAtomRegistry.get(
                threadEnvironment.setPreferences.permissionAtom(threadRef.environmentId),
              )
                ? threadPreferenceMenuItems(
                    thread,
                    serverConfigs.get(thread.environmentId)?.environment.capabilities,
                  )
                : [],
              canRename: !fromSearch,
              supports: {
                settlement: configLoaded,
                autoSettleOptOut: supportsAutoSettleOptOut,
                snooze: configLoaded,
                later:
                  serverConfigs.get(thread.environmentId)?.environment.capabilities.threadLater ===
                  true,
                pinning: configLoaded,
                titleRegeneration: configLoaded,
              },
              snoozePresets,
            }),
            position,
            source,
          ),
        );
        if (clicked._tag === "Failure" || clicked.value === null) return;
        if (
          threadActionRequiresOperate(clicked.value) &&
          !checkThreadOperations([thread], isThreadTriageAction(clicked.value))
        )
          return;
        const preference = threadPreferenceCommand(clicked.value, threadRef.threadId, randomUUID);
        if (preference) {
          await setPreferences({ environmentId: threadRef.environmentId, input: preference });
          return;
        }
        if (isThreadFolderMenuAction(clicked.value)) {
          await folderActions.runMenuAction(clicked.value, [threadRef]);
          return;
        }
        if (clicked.value.startsWith("tag:")) {
          await runThreadTagAction(clicked.value, [threadRef]);
          return;
        }
        if (clicked.value?.startsWith("snooze:")) {
          const preset =
            clicked.value === "snooze:custom"
              ? await requestCustomSnooze()
              : pickSnoozePreset(
                  snoozePresets,
                  clicked.value.slice("snooze:".length),
                  timestampFormat,
                  thread.environmentId,
                );
          if (preset) attemptSnooze(threadRef, preset);
          return;
        }
        switch (clicked.value) {
          case "go-to-parent":
            if (parentRef !== null) void navigateToThread(parentRef);
            return;
          case "open-in-side-panel":
            openThreadInSidePanel(threadRef);
            return;
          case "filter-by-family":
            clearSelection();
            setSidebarChatFamilyFocus(chatFamilyFiltered ? null : threadKey);
            scrollSidebarToTop(sidebarContentRef.current);
            return;
          case "filter-by-project":
            if (threadProjectGroup) {
              setProjectScopeKeys(
                projectScopeKeys.includes(threadProjectGroup.projectKey)
                  ? []
                  : [threadProjectGroup.projectKey],
              );
            }
            return;
          case "project-settings":
            if (threadProjectGroup)
              openProjectSettings(threadProjectGroup, {
                environmentId: threadRef.environmentId,
                projectId: thread.projectId,
              });
            return;
          case "new-thread-on-branch": {
            const result = await settlePromise(() =>
              handleNewThread(scopeProjectRef(thread.environmentId, thread.projectId), {
                branch: thread.branch,
                worktreePath: thread.worktreePath,
                envMode: thread.worktreePath ? "worktree" : "local",
                startFromOrigin: false,
              }),
            );
            if (result._tag === "Failure") {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: t("Could not create thread"),
                  description: thrownErrorMessage(error, t) ?? t("An error occurred."),
                }),
              );
            }
            return;
          }
          case "settle":
            attemptSettle(threadRef);
            return;
          case "unsettle":
            attemptUnsettle(threadRef);
            return;
          case "unsnooze":
            attemptUnsnooze(threadRef);
            return;
          case "later":
            decideLater(threadRef);
            return;
          case "later:back":
            putBackNeedsYou(threadRef);
            return;
          case "pin":
            attemptPinThread(threadRef);
            return;
          case "unpin":
            attemptUnpin(threadRef);
            return;
          case "turn-into-project": {
            const result = await turnThreadIntoProject(threadRef);
            if (result._tag === "Success") {
              toastManager.add({
                type: "success",
                title: t("Project created"),
                description: thread.title,
              });
            } else if (!isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: t("Could not turn thread into a project"),
                  description: thrownErrorMessage(error, t) ?? t("An error occurred."),
                }),
              );
            }
            return;
          }
          case "auto-settle:enabled":
          case "auto-settle:disabled": {
            const result = await setThreadAutoSettle(
              threadRef,
              clicked.value === "auto-settle:enabled",
            );
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: t("Failed to update auto-settle"),
                  description: thrownErrorMessage(error, t) ?? t("An error occurred."),
                }),
              );
            }
            return;
          }
          case "rename":
            startThreadRename(threadRef, thread.title, copy);
            return;
          case "share-guest":
            openGuestShareDialog(threadRef);
            return;
          case "regenerate-title": {
            if (isRegeneratingTitle) return;
            const toast = titleRegenerationToast([
              await regenerateThreadTitle({
                environmentId: threadRef.environmentId,
                input: { threadId: threadRef.threadId },
              }),
            ]);
            if (toast) toastManager.add(toast);
            return;
          }
          case "mark-unread":
            markThreadUnread(threadRef);
            return;
          case "copy-path":
            if (!threadWorkspacePath) {
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: t("Path unavailable"),
                  description: t("This thread does not have a workspace path to copy."),
                }),
              );
              return;
            }
            copyPathToClipboard(threadWorkspacePath, { path: threadWorkspacePath });
            return;
          case "copy-branch":
            if (thread.branch) {
              copyBranchToClipboard(thread.branch, { branch: thread.branch });
            }
            return;
          case "copy-thread":
            void copyThreadReference(
              threadChipCopyTarget(threadRef, thread.title, configuredHostedAppUrl(), t),
            );
            return;
          case "copy-thread-id":
            copyThreadIdToClipboard(thread.id, { threadId: thread.id });
            return;
          case "archive":
            await archiveThreadWithConfirm({
              threadRef,
              title: thread.title,
              confirm: confirmThreadArchive,
              archiveThread,
            });
            return;
          case "delete": {
            if (confirmThreadDelete) {
              const confirmed = await settlePromise(() =>
                api.dialogs.confirm(
                  [
                    t('Delete thread "{title}"?', { title: thread.title }),
                    t("This permanently clears conversation history for this thread."),
                  ].join("\n"),
                  { variant: "destructive" },
                ),
              );
              if (confirmed._tag === "Failure" || !confirmed.value) return;
            }
            const result = await deleteThread(threadRef);
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: t("Failed to delete thread"),
                  description: thrownErrorMessage(error, t) ?? t("An error occurred."),
                }),
              );
              return;
            }
            return;
          }
          default:
            return;
        }
      })();
    },
  );
  const handleSearchResultContextMenu = useStableCallback(
    (threadRef: ScopedThreadRef, position: { x: number; y: number }, source: ContextMenuSource) =>
      handleThreadContextMenu(threadRef, position, false, source, true),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to window keydown for thread navigation shortcuts using the current thread list
  useEffect(() => {
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || isCommandPaletteOpen() || isModelPickerOpen()) {
        return;
      }
      const command = resolveShortcutCommand(event, keybindings, {
        platform: navigator.platform,
        context: threadShortcutContext(routeThreadRef),
      });
      const navigateToRowKey = (targetRowKey: string | null) => {
        if (!targetRowKey) return false;
        const targetDraftId = draftIdByRowKey.get(targetRowKey);
        const targetThread = threadByKey.get(targetRowKey);
        if (targetDraftId === undefined && !targetThread) return false;
        event.preventDefault();
        event.stopPropagation();
        if (targetDraftId !== undefined) navigateToDraft(targetDraftId);
        else if (targetThread)
          navigateToThread(scopeThreadRef(targetThread.environmentId, targetThread.id));
        return true;
      };
      if (command === "thread.nextNeedsYou") {
        const next = nextNeedsYouThread(
          appAtomRegistry.get(environmentThreadShells.needsYouThreadsAtom).threads,
          routeThreadRef,
        );
        if (next !== null) {
          event.preventDefault();
          event.stopPropagation();
          navigateToThread(scopeThreadRef(next.environmentId, next.id));
        }
        return;
      }
      const traversalDirection = threadTraversalDirectionFromCommand(command);
      if (traversalDirection !== null) {
        navigateToRowKey(
          resolveAdjacentThreadId({
            threadIds: orderedRowKeys,
            currentThreadId: routeRowKey,
            direction: traversalDirection,
          }),
        );
        return;
      }
      const jumpIndex = threadJumpIndexFromCommand(command ?? "");
      if (jumpIndex === null) return;
      navigateToRowKey(orderedRowKeys[jumpIndex] ?? null);
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [
    draftIdByRowKey,
    keybindings,
    navigateToDraft,
    navigateToThread,
    orderedRowKeys,
    routeRowKey,
    routeThreadRef,
    threadByKey,
  ]);

  const showJumpHints = useThreadJumpHintsVisible(keybindings, routeThreadRef);
  const draftJumpLabelById = showJumpHints
    ? new Map(
        listedDraftIds.flatMap((id) => {
          const label = jumpLabelByKey.get(`draft:${id}`);
          return label ? [[id, label] as const] : [];
        }),
      )
    : null;

  const handleNewThreadClick = (event?: ReactMouseEvent) => {
    const scopedProjectRef = resolveScopedNewThreadProjectRef({
      shiftKey: event?.shiftKey ?? false,
      // The folder sidebar's header button always opens the picker.
      scopedProjectGroups,
      viewed: newThreadContext.activeThread ?? newThreadContext.activeDraftThread,
    });
    if (scopedProjectRef) {
      if (isMobile) setOpenMobile(false);
      void handleNewThread(scopedProjectRef);
      return;
    }
    if (
      event?.shiftKey === true ||
      !newThreadAsksForProject(groupBy, scopeGroups.length, projectGroups.length)
    ) {
      if (isMobile) setOpenMobile(false);
      // With no current or open project, such as when every project is archived, pick one.
      void startNewThreadFromContext({
        activeDraftThread: newThreadContext.activeDraftThread,
        activeThread: newThreadContext.activeThread ?? undefined,
        defaultProjectRef: newThreadContext.defaultProjectRef,
        handleNewThread,
      }).then((started) => {
        if (!started) openCommandPalette({ open: "new-thread-in" });
      });
      return;
    }
    if (isMobile) setOpenMobile(false);
    openCommandPalette({ open: "new-thread-in" });
  };

  const newThreadShortcutLabel =
    shortcutLabelForCommand(keybindings, "chat.new") ??
    (!newThreadAsksForProject(groupBy, scopeGroups.length, projectGroups.length)
      ? shortcutLabelForCommand(keybindings, "chat.newLocal")
      : undefined);
  const newThreadInProjectShortcutLabel = shortcutLabelForCommand(keybindings, "chat.newLocal");
  return (
    <SidebarFolderDrop>
      <SidebarContent
        ref={sidebarContentRef}
        className="min-h-full"
        fixedHeader={
          <SidebarGroup
            ref={needsYouFocusFallbackRef}
            {...needsYouFocusTargetProps()}
            className="z-[1]"
          >
            <SidebarThreadHeader
              hasProjects={projectGroups.length > 0}
              projectScope={
                <Combobox
                  items={scopeItems}
                  filteredItems={filteredScopeItems}
                  autoHighlight
                  itemToStringLabel={(item) => item.label}
                  isItemEqualToValue={(a, b) => a.value === b.value}
                  open={projectScopeMenuState.open}
                  onOpenChange={(open, eventDetails) => {
                    if (eventDetails.isCanceled) return;
                    if (open) suppressNextScopeChangeRef.current = false;
                    dispatchProjectScopeMenu({ type: "open-changed", open });
                  }}
                  onItemHighlighted={(item) => {
                    highlightedProjectScopeKeyRef.current = item?.value ?? null;
                  }}
                  value={selectedScopeItem}
                  onValueChange={(item, eventDetails) => {
                    if (suppressNextScopeChangeRef.current) {
                      suppressNextScopeChangeRef.current = false;
                      return;
                    }
                    if (!item) return;
                    if (item.value === ADD_PROJECT_SCOPE_ITEM_VALUE) {
                      dispatchProjectScopeMenu({ type: "open-changed", open: false });
                      openAddProjectCommandPalette();
                    } else if (item.value === "all") {
                      setProjectScopeKeys([]);
                      setMachineScopeIds([]);
                    } else if (
                      eventDetails.event instanceof MouseEvent &&
                      eventDetails.event.shiftKey
                    ) {
                      // Canceling skips Base UI's commit, which would freeze the search query, and its close.
                      eventDetails.cancel();
                      if (item.machine) toggleMachineScopeId(item.machine.environmentId);
                      else toggleProjectScopeKey(item.value);
                    } else if (item.machine) {
                      setMachineScopeIds([item.machine.environmentId]);
                    } else {
                      setProjectScopeKeys([item.value]);
                    }
                  }}
                >
                  <ComboboxTrigger
                    render={
                      <SidebarHeaderIconButton
                        label={
                          selectedScopeItems.length > 0 && selectedScopeItems[0]!.value !== "all"
                            ? t("Filter threads: {scope}", {
                                scope: selectedScopeItems.map((item) => item.label).join(", "),
                              })
                            : machineScopeItems.length > 0
                              ? t("Filter and group threads")
                              : t("Filter threads by project")
                        }
                      />
                    }
                  >
                    {scopedProjectGroups.length === 0 && scopedMachines[0] ? (
                      <EnvironmentMachineIcon
                        aria-hidden
                        kind={scopedMachines[0].machineKind}
                        className="size-4 shrink-0"
                      />
                    ) : scopedProjectGroups.length > 1 ? (
                      <span className="flex shrink-0">
                        {scopedProjectGroups.slice(0, 2).map((project, index) => (
                          <span
                            key={project.projectKey}
                            className={
                              index === 0
                                ? "flex"
                                : "-ml-1 flex rounded-[25%] bg-sidebar ring-2 ring-sidebar"
                            }
                          >
                            <ProjectFavicon project={project} className="size-3.5" />
                          </span>
                        ))}
                      </span>
                    ) : scopedProjectGroups[0] ? (
                      <span className="flex shrink-0">
                        <ProjectFavicon project={scopedProjectGroups[0]} className="size-4" />
                      </span>
                    ) : (
                      <FolderIcon className="size-4" />
                    )}
                  </ComboboxTrigger>
                  {/* Refocusing the trigger after a pointer close shows its focus ring and opens its tooltip. */}
                  <ComboboxPopup
                    align="start"
                    collisionAvoidance={{ side: "flip", align: "shift" }}
                    className="w-[min(18rem,var(--available-width))] overflow-hidden"
                    finalFocus={(closeType) => closeType === "keyboard"}
                    render={<TooltipScrollDismissArea holdPositionOnExit />}
                  >
                    <div className="flex items-center gap-2 px-2.5 pt-2">
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {t("Group by")}
                      </span>
                      <ToggleGroup
                        aria-label={t("Group threads")}
                        className="flex-1 *:flex-1"
                        value={[groupBy.project ? "project" : "none"]}
                        onValueChange={(next) => {
                          // Pressing the chosen item again reports no value; the choice stays.
                          if (next[0] !== undefined)
                            updateClientSettings({ sidebarGroupByProject: next[0] === "project" });
                        }}
                      >
                        <Toggle value="none">{t("None")}</Toggle>
                        <Toggle value="project">{t("Project")}</Toggle>
                      </ToggleGroup>
                    </div>
                    <div className="flex items-center justify-between gap-2 px-2.5 pt-2 text-xs text-muted-foreground">
                      <span>{t("Status")}</span>
                      <Select
                        value={statusFilter}
                        onValueChange={(value) => {
                          if (value === null || value === statusFilter) return;
                          clearSelection();
                          setStatusFilter(value);
                        }}
                      >
                        <SelectTrigger aria-label={t("Filter threads by status")} size="xs">
                          <SelectValue>{t(THREAD_LIST_STATUS_LABELS[statusFilter])}</SelectValue>
                        </SelectTrigger>
                        <SelectPopup>
                          {ThreadListStatusFilter.literals.map((status) => (
                            <SelectItem key={status} value={status}>
                              {t(THREAD_LIST_STATUS_LABELS[status])}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    </div>
                    <div className="flex items-center justify-between gap-2 px-2.5 pt-2 text-xs text-muted-foreground">
                      <span>{t("Sort by")}</span>
                      <Select
                        value={threadSort}
                        onValueChange={(value) => {
                          if (value === null || value === threadSort) return;
                          clearSelection();
                          setThreadSort(value);
                        }}
                      >
                        <SelectTrigger aria-label={t("Sort by")} size="xs">
                          <SelectValue>{t(THREAD_LIST_SORT_LABELS[threadSort])}</SelectValue>
                        </SelectTrigger>
                        <SelectPopup>
                          {ThreadListSort.literals.map((sort) => (
                            <SelectItem key={sort} value={sort}>
                              {t(THREAD_LIST_SORT_LABELS[sort])}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    </div>
                    {threadSort === "default" ? null : (
                      <p className="px-2.5 pt-1 text-xs text-muted-foreground">
                        {t("Choose Default sorting to manually arrange active threads.")}
                      </p>
                    )}
                    {settledFolderOptions.length > 0 || settledFolder !== null ? (
                      <div className="flex items-center justify-between gap-2 px-2.5 pt-2 text-xs text-muted-foreground">
                        <span>{t("Settled")}</span>
                        <Select
                          value={settledFolder?.key ?? ""}
                          onValueChange={(key) => {
                            clearSelection();
                            setSettledFolder(
                              settledFolderOptions.find((entry) => entry.key === key) ?? null,
                            );
                            if (!settledShelfExpanded) toggleSettledShelf();
                          }}
                        >
                          <SelectTrigger aria-label={t("Filter settled chats by folder")} size="xs">
                            <SelectValue>{settledFolder?.name ?? t("All folders")}</SelectValue>
                          </SelectTrigger>
                          <SelectPopup>
                            <SelectItem value="">{t("All folders")}</SelectItem>
                            {settledFolderOptions.map((entry) => (
                              <SelectItem key={entry.key} value={entry.key}>
                                {entry.name}
                              </SelectItem>
                            ))}
                          </SelectPopup>
                        </Select>
                      </div>
                    ) : null}
                    {tagFilterOptions.length > 0 ? (
                      <fieldset className="px-2.5 pt-2 text-xs text-muted-foreground">
                        <legend>{t("Filter by tags")}</legend>
                        <div className="max-h-28 overflow-y-auto">
                          {tagFilterOptions.map((tag) => (
                            <label key={tag} className="flex min-h-6 min-w-0 items-center gap-2">
                              <Checkbox
                                aria-label={tag}
                                checked={tagFilter.has(tag)}
                                onCheckedChange={() => {
                                  clearSelection();
                                  setSelectedTags((current) =>
                                    toggleThreadTagSelection(current, tag),
                                  );
                                }}
                              />
                              <span className="truncate">{tag}</span>
                            </label>
                          ))}
                        </div>
                      </fieldset>
                    ) : null}
                    {offersSidebarMachineGrouping(machines.length, groupBy) ? (
                      <label className="flex items-center justify-between gap-2 px-2.5 pt-2 text-xs text-muted-foreground">
                        {t("Group by machine")}
                        <Switch
                          size="sm"
                          checked={groupBy.machine}
                          onCheckedChange={(checked) =>
                            updateClientSettings({ sidebarGroupByMachine: checked })
                          }
                        />
                      </label>
                    ) : null}
                    {anyEnvironmentSupportsThreadFolders(serverConfigs) ? (
                      <div className="px-2.5 pt-2">
                        <Button
                          size="xs"
                          variant="outline"
                          className="w-full"
                          disabled={!canEditFolders}
                          onClick={() => {
                            dispatchProjectScopeMenu({ type: "open-changed", open: false });
                            void folderActions.createFolder([]);
                          }}
                        >
                          {t("New folder…")}
                        </Button>
                        {managedFolders.length > 0 && (
                          <div className="mt-2 flex items-center gap-1">
                            <Select
                              value={managedFolder?.key ?? ""}
                              onValueChange={setManagedFolderKey}
                            >
                              <SelectTrigger
                                aria-label={t("Manage folders")}
                                className="min-w-0 flex-1"
                                size="xs"
                              >
                                <SelectValue>
                                  {managedFolder?.name ?? t("Manage folders")}
                                </SelectValue>
                              </SelectTrigger>
                              <SelectPopup>
                                {managedFolders.map((entry) => (
                                  <SelectItem key={entry.key} value={entry.key}>
                                    {entry.name}
                                  </SelectItem>
                                ))}
                              </SelectPopup>
                            </Select>
                            {managedFolder && (
                              <>
                                <Button
                                  size="xs"
                                  variant="outline"
                                  disabled={!canEditFolders}
                                  aria-label={t("Rename folder…")}
                                  title={t("Rename folder…")}
                                  onClick={() => void editFolder(managedFolder, "renameFolder")}
                                >
                                  <PencilIcon className="size-3.5" />
                                </Button>
                                <Button
                                  size="xs"
                                  variant="outline"
                                  disabled={!canEditFolders}
                                  aria-label={t("Delete folder…")}
                                  title={t("Delete folder…")}
                                  onClick={() => void editFolder(managedFolder, "deleteFolder")}
                                >
                                  <TrashIcon className="size-3.5" />
                                </Button>
                              </>
                            )}
                          </div>
                        )}
                      </div>
                    ) : null}
                    {hasFolders ? (
                      <div className="flex items-center gap-2 px-2.5 pt-2">
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {t("Folders")}
                        </span>
                        <div role="group" aria-label={t("Folders")} className="flex flex-1 gap-1">
                          <Button
                            size="xs"
                            variant="outline"
                            className="flex-1"
                            onClick={() => setAllFoldersExpanded(false)}
                          >
                            {t("Collapse all")}
                          </Button>
                          <Button
                            size="xs"
                            variant="outline"
                            className="flex-1"
                            onClick={() => setAllFoldersExpanded(true)}
                          >
                            {t("Expand all")}
                          </Button>
                        </div>
                      </div>
                    ) : null}
                    <div className="px-2.5 pt-2">
                      <Button
                        size="xs"
                        variant="outline"
                        className="w-full justify-start"
                        onClick={() => {
                          dispatchProjectScopeMenu({ type: "open-changed", open: false });
                          if (isMobile) setOpenMobile(false);
                          void router.navigate({ to: "/archived" });
                        }}
                      >
                        <ArchiveIcon />
                        {t("Archived threads")}
                      </Button>
                    </div>
                    <ComboboxSearchInput
                      aria-label={
                        machineScopeItems.length > 0
                          ? t("Search machines and projects")
                          : t("Search projects")
                      }
                      placeholder={
                        machineScopeItems.length > 0
                          ? t("Search machines and projects...")
                          : t("Search projects...")
                      }
                      value={projectScopeMenuState.query}
                      onKeyDown={(event) => {
                        if (
                          event.defaultPrevented ||
                          event.nativeEvent.isComposing ||
                          event.keyCode === 229
                        ) {
                          return;
                        }
                        const scopeKey = highlightedProjectScopeKeyRef.current;
                        const project = scopeKey ? projectGroupByScopeKey.get(scopeKey) : null;
                        const machine =
                          machineScopeItems.find((item) => item.value === scopeKey)?.machine ??
                          null;
                        // The thread pin shortcut pins the highlighted project here.
                        if (
                          project &&
                          canPinProject(project) &&
                          isProjectPinShortcut(event, keybindings)
                        ) {
                          event.preventDefault();
                          event.stopPropagation();
                          toggleProjectGroupPin(project);
                          return;
                        }
                        if (event.ctrlKey || event.altKey || event.metaKey) return;
                        if (event.shiftKey && event.key === "Enter") {
                          if (machine) {
                            event.preventDefault();
                            toggleMachineScopeId(machine.environmentId);
                            return;
                          }
                          if (!project) return;
                          event.preventDefault();
                          toggleProjectScopeKey(project.projectKey);
                          return;
                        }
                        if (
                          event.key !== "ContextMenu" &&
                          !(event.shiftKey && event.key === "F10")
                        ) {
                          return;
                        }
                        if (project) handleProjectSettings(event, project);
                      }}
                      onChange={(event) =>
                        dispatchProjectScopeMenu({
                          type: "query-changed",
                          query: event.target.value,
                        })
                      }
                    />
                    <ComboboxEmpty>
                      {machineScopeItems.length > 0
                        ? t("No matching machines or projects.")
                        : t("No matching projects.")}
                    </ComboboxEmpty>
                    <ComboboxList aria-multiselectable>
                      {(item: SidebarScopeItem) => {
                        if (item.value === ADD_PROJECT_SCOPE_ITEM_VALUE) {
                          return (
                            <ComboboxItem key={item.value} value={item}>
                              <ProjectScopeRowIcon isSelected={false}>
                                <PlusIcon className="size-4" />
                              </ProjectScopeRowIcon>
                              <span className="truncate">{item.label}</span>
                            </ComboboxItem>
                          );
                        }
                        const project = projectGroupByScopeKey.get(item.value) ?? null;
                        const isSelected = isScopeItemSelected(item);
                        return (
                          <ComboboxItem
                            key={item.value}
                            hideIndicator
                            value={item}
                            aria-selected={isSelected}
                            // The icon badge marks selection; Base UI's single value would shade one row.
                            data-selected={undefined}
                            onContextMenu={(event) => {
                              if (project) handleProjectSettings(event, project);
                            }}
                          >
                            <ProjectScopeRowIcon isSelected={isSelected}>
                              {project ? (
                                <ProjectFavicon project={project} className="size-4 shrink-0" />
                              ) : item.machine ? (
                                <EnvironmentMachineIcon
                                  aria-hidden
                                  kind={item.machine.machineKind}
                                  className="size-4 shrink-0"
                                />
                              ) : (
                                <FolderIcon className="size-4 shrink-0" />
                              )}
                            </ProjectScopeRowIcon>
                            <span className="min-w-0 truncate text-sm">{item.label}</span>
                            {item.machine?.disconnected ? (
                              <span className="shrink-0 text-xs text-muted-foreground">
                                {t("Offline")}
                              </span>
                            ) : null}
                            {project && showProjectEnvironments ? (
                              <ProjectEnvironmentBadge
                                group={project}
                                primaryEnvironmentId={primaryEnvironmentId}
                                machineByEnvironmentId={environmentMachineById}
                              />
                            ) : null}
                            {project ? (
                              <ProjectRowActions
                                pin={
                                  canPinProject(project) ? (
                                    <ProjectPinButton
                                      name={project.displayName}
                                      pinned={project.pinned}
                                      shortcutLabel={shortcutLabelForCommand(
                                        keybindings,
                                        "thread.pin",
                                      )}
                                      onToggle={() => toggleProjectGroupPin(project)}
                                    />
                                  ) : null
                                }
                                settings={
                                  <Button
                                    size="icon-xs"
                                    variant="ghost-muted"
                                    tabIndex={-1}
                                    aria-hidden="true"
                                    title={t("Project settings for {project}", {
                                      project: project.displayName,
                                    })}
                                    onPointerDown={(event) => event.stopPropagation()}
                                    onClick={(event) => {
                                      void handleProjectSettings(event, project);
                                    }}
                                  >
                                    <SettingsIcon className="size-3.5" />
                                  </Button>
                                }
                              />
                            ) : (
                              // Keeps "All projects" as tall as the project rows.
                              <span className="ml-auto size-7 shrink-0 sm:size-6" />
                            )}
                          </ComboboxItem>
                        );
                      }}
                    </ComboboxList>
                  </ComboboxPopup>
                </Combobox>
              }
              onNewProject={openAddProjectCommandPalette}
              onNewThread={handleNewThreadClick}
              newThreadDisabled={projects.length === 0}
              newThreadShortcutLabel={newThreadShortcutLabel}
              newThreadInProjectShortcutLabel={newThreadInProjectShortcutLabel}
              showNewThreadInProjectHint={newThreadAsksForProject(
                groupBy,
                scopeGroups.length,
                projectGroups.length,
              )}
              searchInputRef={threadSearchInputRef}
              searchQuery={threadSearchQuery}
              onSearchQueryChange={(value) => {
                setThreadSearchQuery(value);
                setSearchHighlightKey(null);
              }}
              onSearchKeyDown={handleThreadSearchKeyDown}
              isSearching={isSearchingThreads}
              searchResultCount={threadSearchResults.length}
              activeSearchResultIndex={activeSearchResultIndex}
              onClearSearch={clearThreadSearch}
            />
            {hasThreadFilters ? (
              <div className="mt-1 flex items-center justify-between gap-2 px-1 text-xs text-muted-foreground">
                <span>
                  {[
                    ...(settledFolder
                      ? [t("Settled in {folder}", { folder: settledFolder.name })]
                      : []),
                    ...(statusFilter === "all" ? [] : [t(THREAD_LIST_STATUS_LABELS[statusFilter])]),
                    ...(tagFilter.size === 0
                      ? []
                      : [tn(tagFilter.size, "{count} tag", "{count} tags")]),
                  ].join(" · ")}
                </span>
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    clearSelection();
                    setStatusFilter("all");
                    setSelectedTags([]);
                    setSettledFolder(null);
                  }}
                >
                  {t("Clear filter")}
                </Button>
              </div>
            ) : null}
            {chatFamilyFiltered ? (
              <div className="mt-1 flex min-w-0 items-center justify-between gap-2 px-1 text-xs text-muted-foreground">
                <span className="min-w-0 truncate">
                  {t("Family of {title}", { title: chatFamilyFocusTitle })}
                </span>
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    clearSelection();
                    setSidebarChatFamilyFocus(null);
                  }}
                >
                  {t("Show all chats")}
                </Button>
              </div>
            ) : null}
            {signInWalk.dialog}
          </SidebarGroup>
        }
      >
        <SidebarGroup className="flex-1" role="presentation">
          {isSearchingThreads ? (
            threadSearchResults.length > 0 ? (
              <DndContext
                sensors={dndSensors}
                autoScroll={false}
                onDragStart={(event) => {
                  contextDragKeyRef.current = String(event.active.id);
                }}
              >
                <ul
                  ref={searchResultsListRef}
                  id="sidebar-thread-search-results"
                  role="listbox"
                  aria-label={t("Thread search results")}
                  className="flex flex-col gap-px"
                >
                  {threadSearchResults.map((thread, index) => {
                    const threadKey = scopedThreadKey(
                      scopeThreadRef(thread.environmentId, thread.id),
                    );
                    return (
                      <SidebarSearchResultRow
                        isSettled={settledThreadKeys.has(threadKey)}
                        key={threadKey}
                        thread={thread}
                        project={
                          projectByKey.get(`${thread.environmentId}:${thread.projectId}`) ?? null
                        }
                        projectDisplayName={
                          projectDisplayNameByKey.get(
                            `${thread.environmentId}:${thread.projectId}`,
                          ) ?? null
                        }
                        environmentLabel={environmentLabelById.get(thread.environmentId) ?? null}
                        environmentMachine={
                          environmentMachineById.get(thread.environmentId) ?? "server"
                        }
                        providerEntryByInstanceId={
                          providerEntriesByEnvironment.get(thread.environmentId) ??
                          EMPTY_PROVIDER_ENTRIES
                        }
                        isHighlighted={activeSearchResultIndex === index}
                        isRouteActive={routeRowThreadKey === threadKey}
                        resultId={threadSearchResultId(index)}
                        searchMatch={
                          threadSearchMatchByKey.get(
                            threadSearchMatchKey({
                              environmentId: thread.environmentId,
                              threadId: thread.id,
                            }),
                          ) ?? null
                        }
                        searchQuery={threadSearchQuery}
                        searchMatchQuery={threadSearch.query}
                        onHighlight={() => setActiveSearchResultIndex(index)}
                        onSelect={() => selectThreadSearchResult(thread)}
                        onContextMenu={handleSearchResultContextMenu}
                        onFileDropThreads={handleThreadFileDrop}
                      />
                    );
                  })}
                </ul>
              </DndContext>
            ) : (
              <p
                role="status"
                className="px-2 py-6 text-center text-xs text-sidebar-muted-foreground"
              >
                {threadSearch.isPending
                  ? t("Searching thread messages…")
                  : threadSearch.failed
                    ? t("Couldn't search thread messages")
                    : t("No threads found")}
              </p>
            )
          ) : null}
          {/* A scope can hide every active thread; say so even when its project still has settled ones. */}
          {!isSearchingThreads &&
          !hasFolders &&
          visibleDraftSessionCount === 0 &&
          needsYouThreads.length +
            pinnedThreads.length +
            activeThreads.length +
            workingThreads.length +
            snoozedThreads.length ===
            0 &&
          (settledCount === 0 || scopedProjectGroups.length > 0 || scopedMachines.length > 0) ? (
            <div className="flex flex-col items-center gap-2 px-2 py-6 text-center text-xs text-muted-foreground/60">
              {hasThreadFilters ? (
                t("No threads match your filters")
              ) : projects.length === 0 ? (
                <>
                  <span>{t("No projects yet")}</span>
                  <button
                    type="button"
                    onClick={openAddProjectCommandPalette}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-2xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                  >
                    <PlusIcon className="-mx-0.5 size-3" />
                    {t("Add project")}
                  </button>
                </>
              ) : scopedProjectGroups.length > 0 ? (
                <>
                  <span>
                    {settledCount > 0
                      ? scopedProjectGroups.length > 1
                        ? t("No active threads in these projects")
                        : t("No active threads in {project}", {
                            project: scopedProjectGroups[0]!.displayName,
                          })
                      : scopedProjectGroups.length > 1
                        ? t("No threads in these projects yet")
                        : t("No threads in {project} yet", {
                            project: scopedProjectGroups[0]!.displayName,
                          })}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setProjectScopeKeys([]);
                      setMachineScopeIds([]);
                    }}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-2xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                  >
                    {t("Show all projects")}
                  </button>
                </>
              ) : scopedMachines.length > 1 ? (
                t("No threads on these machines yet")
              ) : scopedMachines[0] ? (
                t("No threads on {machine} yet", { machine: scopedMachines[0].label })
              ) : (
                t("No threads yet")
              )}
            </div>
          ) : null}
          {!isSearchingThreads ? (
            <DndContext
              sensors={dndSensors}
              autoScroll={isContextDrag ? false : SIDEBAR_AUTO_SCROLL}
              collisionDetection={dndCollisionDetection}
              modifiers={dndModifiers}
              onDragStart={handleThreadDragStart}
              onDragOver={handleThreadDragOver}
              onDragEnd={handleThreadDragEnd}
            >
              <SortableContext items={sortableIds} strategy={sidebarSortingStrategy}>
                <ul
                  ref={attachTreeRef}
                  // Presentation flattens VoiceOver's list interaction boundary while preserving descendant
                  // controls.
                  role="presentation"
                  className={cn(
                    "relative flex flex-col gap-px",
                    sidebarListItems.length > 0 && "flex-1",
                    actionSweep !== null && "**:pointer-events-none",
                    projectFolderDrag !== null && "cursor-grabbing **:pointer-events-none",
                    // Projected rows (two boundary labels, two hints) extend the scroll range; a range that
                    // shrinks as the target changes clamps scrollTop and flips the target under a still pointer.
                    dragState !== null &&
                      "after:pointer-events-none after:absolute after:inset-x-0 after:-bottom-30 after:h-px after:content-['']",
                  )}
                >
                  {(() => {
                    const renderThreadRow = (
                      thread: EnvironmentThreadShell,
                      section: SidebarSection | "needs-you",
                      folder?: SidebarFolder,
                    ) => {
                      // The tree row of the folder this row sits in.
                      const folderRow = folder ? sidebarFolderRowId(folder.key) : undefined;
                      const inMachineFolder =
                        folder !== undefined &&
                        (folder.kind === "machine" ||
                          (folder.kind === "project" && folder.member !== null));
                      const threadKey = scopedThreadKey(
                        scopeThreadRef(thread.environmentId, thread.id),
                      );
                      const copy =
                        folder === undefined &&
                        section === "working" &&
                        workingCopyKeys.has(threadKey);
                      const needsYou = section === "needs-you";
                      const onWorkingShelf = folder === undefined && section === "working";
                      const nested = needsYou
                        ? undefined
                        : (onWorkingShelf ? workingNestedRows : nestedRows).get(threadKey);
                      const unlistedChild = section === "active" && unlistedKeys.has(threadKey);
                      const nestedParentRow =
                        nested?.parentKey == null
                          ? undefined
                          : sidebarNestedParentRowId(
                              nested.parentKey,
                              onWorkingShelf,
                              workingCopyKeys,
                            );
                      // A rename begun on a copy stays there while the copy is listed.
                      const isRenaming =
                        renamingThreadKey === threadKey &&
                        (copy ? renamingCopy : !renamingCopy || !workingCopyKeys.has(threadKey));
                      const isCard = needsYou || section === "active" || section === "working";
                      // Pinned rows list one line each, as pinned tasks do; so does the Working
                      // shelf beside one-line folder rows.
                      const rowVariant = folderRow
                        ? folderRowsMultiline
                          ? "folder-multiline"
                          : "folder"
                        : section === "pinned" ||
                            (section === "working" && folders !== null && !folderRowsMultiline)
                          ? "line"
                          : isCard
                            ? "card"
                            : "slim";
                      return (
                        <SortableThreadRow
                          key={copy ? `copy:${threadKey}` : threadKey}
                          // Needs you rows sit outside the sortable list, whose sections they would cross.
                          sortableId={copy || needsYou ? null : threadKey}
                          copy={copy}
                          contextDrag={isContextDrag}
                          sortableDisabled={
                            renamingThreadKey === threadKey ||
                            !draggableThreadKeys.has(threadKey) ||
                            optimisticDrop !== null ||
                            unlistedChild ||
                            (nested?.depth ?? 0) > 0
                          }
                          thread={thread}
                          variant={rowVariant}
                          inMachineFolder={inMachineFolder}
                          inProjectFolder={folder?.kind === "project"}
                          nestDepth={unlistedChild ? 1 : nested?.depth}
                          agentRollup={nested?.rollup}
                          nestedChildrenExpanded={nested?.expanded}
                          onToggleNestedChildren={toggleNestedChildren}
                          navigationParent={
                            (unlistedChild ? "shelf:agents" : nestedParentRow) ??
                            folderRow ??
                            (section === "pinned" ||
                            section === "working" ||
                            section === "snoozed" ||
                            section === "settled"
                              ? `shelf:${section}`
                              : undefined)
                          }
                          variantAction={
                            section === "snoozed"
                              ? "unsnooze"
                              : section === "settled"
                                ? "unsettle"
                                : "settle"
                          }
                          // Settling would not move a thread a request holds; a failure it clears.
                          settlementSupported={
                            (!needsYou || !threadAwaitsUser(thread)) &&
                            serverConfigs.has(thread.environmentId)
                          }
                          snoozeSupported={serverConfigs.has(thread.environmentId)}
                          pinningSupported={serverConfigs.has(thread.environmentId)}
                          isPinned={thread.pinnedAt != null}
                          dropVerb={
                            dragState?.activeKey === threadKey
                              ? resolveSidebarDropVerb(dragState.activeSection, dragTargetSection)
                              : null
                          }
                          dragOverPinned={
                            dragState?.activeKey === threadKey && dragTargetSection === "pinned"
                          }
                          sweepAction={actionSweep?.keys.has(threadKey) ? actionSweep.action : null}
                          snoozeWakeLabelText={
                            section === "snoozed" && thread.snoozedUntil != null
                              ? snoozeWakeLabel(thread.snoozedUntil, {
                                  now: new Date().toISOString(),
                                })
                              : null
                          }
                          wokeAt={threadWokeAt(thread, { now: snoozeNow })}
                          waitingSince={needsYou ? needsYouSinceOf(thread) : null}
                          isActive={routeRowThreadKey === threadKey}
                          revealRef={
                            routeRowThreadKey === threadKey && !copy ? revealActiveRow : undefined
                          }
                          isRouteThread={routeThreadKey === threadKey}
                          readOpensPullRequestsInRightPanel={readOpensPullRequestsInRightPanel}
                          jumpLabel={
                            showJumpHints && !copy ? (jumpLabelByKey.get(threadKey) ?? null) : null
                          }
                          currentEnvironmentId={primaryEnvironmentId}
                          environmentLabel={environmentLabelById.get(thread.environmentId) ?? null}
                          environmentMachine={
                            environmentMachineById.get(thread.environmentId) ?? "server"
                          }
                          scratchMachineLabel={
                            inMachineFolder ? null : scratchMachineLabelFor(thread)
                          }
                          project={
                            projectByKey.get(`${thread.environmentId}:${thread.projectId}`) ?? null
                          }
                          projectDisplayName={
                            projectDisplayNameByKey.get(
                              `${thread.environmentId}:${thread.projectId}`,
                            ) ?? null
                          }
                          providerEntryByInstanceId={
                            providerEntriesByEnvironment.get(thread.environmentId) ??
                            EMPTY_PROVIDER_ENTRIES
                          }
                          timestampFormat={timestampFormat}
                          onThreadClick={handleThreadClick}
                          onThreadActivate={navigateToThread}
                          onStartRename={startThreadRename}
                          onRenameTitleChange={setRenamingTitle}
                          onCommitRename={commitThreadRename}
                          onCancelRename={cancelThreadRename}
                          isRenaming={isRenaming}
                          renamingTitle={isRenaming ? renamingTitle : ""}
                          onContextMenu={handleThreadContextMenu}
                          onSettle={attemptSettle}
                          onActionSweepStart={startActionSweep}
                          onUnsettle={attemptUnsettle}
                          onSnooze={attemptSnooze}
                          onUnsnooze={attemptUnsnooze}
                          onPin={attemptPinThread}
                          onUnpin={attemptUnpin}
                          onAcknowledgeWoke={acknowledgeWoke}
                          onFileDropThreads={handleThreadFileDrop}
                        />
                      );
                    };
                    const from = isContextDrag ? null : (dragState?.activeSection ?? null);
                    const items: ReactNode[] = [
                      <SidebarDraftBlock
                        key="draft-sessions"
                        projectByKey={projectByKey}
                        projectDisplayNameByKey={projectDisplayNameByKey}
                        draftIds={listedDraftIds}
                        routeDraftComposer={routeDraftComposer}
                        terminalLabels={draftTerminalLabels}
                        jumpLabelByDraftId={draftJumpLabelById}
                        routeDraftId={routeDraftIdForRows}
                        onNavigateToDraft={navigateToDraft}
                        onDraftContextMenu={handleDraftContextMenu}
                      />,
                      <SidebarPinnedTasksBlock
                        key="pinned-tasks"
                        environmentIdsKey={taskEnvironmentIdsKey}
                        scopedProjectKeys={scopedProjectKeys}
                        projectDisplayNameByKey={projectDisplayNameByKey}
                        environmentLabelById={environmentLabelById}
                        environmentMachineById={environmentMachineById}
                        routeThreadKey={routeThreadKey}
                        onNavigateToThread={navigateToThread}
                      />,
                    ];
                    const repairs =
                      repairGroups.length > 0 ? (
                        <AutomationRepairRows groups={repairGroups} onOpen={navigateToThread} />
                      ) : null;
                    const systemCount = operatorBlockers.blockers.length;
                    const needsYouNowCount = needsYouNowThreads.length + systemCount;
                    if (
                      needsYouPanelTarget === null &&
                      (needsYouThreads.length > 0 || repairs || systemCount > 0)
                    ) {
                      items.push(
                        ...(needsYouNowCount > 0
                          ? [
                              <SidebarNeedsYouHeader
                                key="needs-you-header"
                                count={needsYouNowCount}
                              />,
                              ...needsYouNowThreads.map((thread) =>
                                renderThreadRow(thread, "needs-you"),
                              ),
                            ]
                          : []),
                        <li key="needs-you-system" role="none">
                          <SidebarNeedsYouSystemGroup
                            selection={operatorBlockers}
                            onSignIn={signInWalk.start}
                          />
                        </li>,
                        ...(needsYouLaterThreads.length > 0
                          ? [
                              <SidebarNeedsYouLaterHeader
                                key="needs-you-later-header"
                                count={needsYouLaterThreads.length}
                              />,
                              ...needsYouLaterThreads.map((thread) =>
                                renderThreadRow(thread, "needs-you"),
                              ),
                            ]
                          : []),
                        repairs && (
                          <li key="automation-repairs" role="none">
                            {repairs}
                          </li>
                        ),
                        <li
                          key="needs-you-divider"
                          aria-hidden
                          className="mx-2.5 my-1.5 h-px list-none bg-sidebar-border/60"
                        />,
                      );
                    }
                    if (needsYouPanelTarget !== null && needsYouBoxShown) {
                      const renderBoxRow = (
                        thread: EnvironmentThreadShell,
                        placement: "box" | "later",
                      ) => {
                        const threadKey = threadShellKey(thread);
                        const projectKey = `${thread.environmentId}:${thread.projectId}` as const;
                        return (
                          <NeedsYouBoxRow
                            key={threadKey}
                            thread={thread}
                            since={needsYouSinceOf(thread)}
                            placement={placement}
                            isOpen={routeThreadKey === threadKey}
                            project={projectByKey.get(projectKey) ?? null}
                            projectDisplayName={projectDisplayNameByKey.get(projectKey) ?? null}
                            jumpLabel={
                              showJumpHints ? (jumpLabelByKey.get(threadKey) ?? null) : null
                            }
                            settlementSupported={serverConfigs.has(thread.environmentId)}
                            laterSupported={
                              serverConfigs.get(thread.environmentId)?.environment.capabilities
                                .threadLater === true
                            }
                            onOpen={navigateToThread}
                            onDecideLater={decideLater}
                            onPutBack={putBackNeedsYou}
                            onSettle={settleFromBox}
                          />
                        );
                      };
                      const renderFinishedRow = (thread: EnvironmentThreadShell) => {
                        const threadKey = threadShellKey(thread);
                        const projectKey = `${thread.environmentId}:${thread.projectId}` as const;
                        return (
                          <FinishedNotSeenRow
                            key={threadKey}
                            thread={thread}
                            isOpen={routeThreadKey === threadKey}
                            project={projectByKey.get(projectKey) ?? null}
                            projectDisplayName={projectDisplayNameByKey.get(projectKey) ?? null}
                            settlementSupported={serverConfigs.has(thread.environmentId)}
                            onOpen={navigateToThread}
                            onSettle={settleFromBox}
                          />
                        );
                      };
                      items.push(
                        createPortal(
                          <SidebarNeedsYouPanel
                            rows={operatorBlockers.entries.flatMap((entry) =>
                              entry.type === "thread" ? [renderBoxRow(entry.thread, "box")] : [],
                            )}
                            laterRows={needsYouLaterThreads.map((thread) =>
                              renderBoxRow(thread, "later"),
                            )}
                            system={
                              <>
                                <SidebarNeedsYouSystemGroup
                                  selection={operatorBlockers}
                                  onSignIn={signInWalk.start}
                                />
                                {repairs}
                              </>
                            }
                            systemCount={operatorBlockers.blockers.length}
                            finishedRows={finishedNotSeenThreads.map(renderFinishedRow)}
                            onSettleAllFinished={settleAllFinished}
                            whileAway={whileAway}
                            onCaughtUp={markCaughtUp}
                            focusProps={needsYouFocusProps}
                          />,
                          needsYouPanelTarget,
                          "details-column-foot",
                        ),
                      );
                    }
                    const pushFolderMoreRow = (folder: SidebarFolder, nested: boolean) => {
                      if (folder.more === null) return;
                      items.push(
                        <SidebarFolderMoreRow
                          key={`folder-more:${folder.key}`}
                          folderKey={folder.key}
                          nested={nested}
                          state={folder.more.state}
                          count={folder.more.count}
                          onToggle={toggleFolderOverflow}
                        />,
                      );
                    };
                    // The user's own folders lead the Active area, above project and machine folders.
                    const pushUserFolders = () => {
                      for (const folder of userFolders) {
                        items.push(
                          <SidebarUserFolderHeader
                            key={`user-folder:${folder.key}`}
                            entry={folder.entry}
                            folderKey={folder.key}
                            collapsed={folder.collapsed}
                            hiddenThreads={folder.hiddenThreads}
                            onToggle={toggleFolder}
                            onContextMenu={handleUserFolderContextMenu}
                          />,
                        );
                        for (const thread of folder.threads) {
                          items.push(
                            renderThreadRow(
                              thread,
                              sectionByThreadKey.get(threadShellKey(thread)) ?? "active",
                              folder,
                            ),
                          );
                        }
                        pushFolderMoreRow(folder, false);
                      }
                    };
                    for (const item of sidebarListItems) {
                      if (item.kind === "thread") {
                        // Folders draw active rows in their own place below.
                        if (
                          folders !== null &&
                          item.section === "active" &&
                          !unlistedKeys.has(item.key)
                        )
                          continue;
                        items.push(renderThreadRow(threadByKey.get(item.key)!, item.section));
                        continue;
                      }
                      if (item.marker === "active-placeholder") pushUserFolders();
                      if (folders !== null && item.marker === "active-placeholder") {
                        const pushProjectFolder = (folder: SidebarProjectFolder) => {
                          items.push(
                            <SidebarProjectFolderHeader
                              key={`project-folder:${folder.key}`}
                              folderKey={folder.key}
                              group={folder.group}
                              member={folder.member}
                              collapsed={folder.collapsed}
                              hiddenThreads={folder.hiddenThreads}
                              dragging={projectFolderDrag?.folderKey === folder.key}
                              dropLineOffset={
                                projectFolderDrag?.line?.folderKey === folder.key
                                  ? projectFolderDrag.line.offset
                                  : null
                              }
                              onToggle={toggleFolder}
                              onDragStart={startProjectFolderDrag}
                              onNewThread={startThreadInProjectFolder}
                              onContextMenu={handleProjectFolderContextMenu}
                            />,
                          );
                          for (const thread of folder.threads) {
                            items.push(renderThreadRow(thread, "active", folder));
                          }
                          pushFolderMoreRow(folder, folder.member !== null);
                        };
                        for (const folder of folders) {
                          if (folder.kind === "project") {
                            pushProjectFolder(folder);
                            continue;
                          }
                          items.push(
                            <SidebarMachineFolderHeader
                              key={`machine-folder:${folder.key}`}
                              machine={folder.machine}
                              collapsed={folder.collapsed}
                              hiddenThreads={folder.hiddenThreads}
                              onToggle={toggleFolder}
                              onNewThread={startThreadOnMachine}
                              onContextMenu={handleMachineFolderContextMenu}
                            />,
                          );
                          for (const thread of folder.threads) {
                            items.push(renderThreadRow(thread, "active", folder));
                          }
                          pushFolderMoreRow(folder, false);
                          for (const project of folder.projects) pushProjectFolder(project);
                        }
                        continue;
                      }
                      switch (item.marker) {
                        case "pinned-header":
                          // With no pins, the header shows only while a drag offers to pin.
                          items.push(
                            pinnedThreads.length > 0 ? (
                              <SidebarSectionHeader
                                key="pinned-header"
                                marker="pinned-header"
                                label={t("Pinned")}
                                count={pinnedThreads.length}
                                dragging={from !== null}
                                isDropTarget={dragTargetSection === "pinned"}
                                toggle={{
                                  expanded: pinnedShelfExpanded,
                                  onToggle: togglePinnedShelf,
                                }}
                              />
                            ) : (
                              <SidebarDragBoundary
                                key="pinned-header"
                                marker="pinned-header"
                                label={t("Pinned")}
                                visible={from !== null}
                                isDropTarget={dragTargetSection === "pinned"}
                              />
                            ),
                          );
                          break;
                        case "pinned-divider":
                          items.push(
                            <SidebarDragBoundary
                              key="pinned-divider"
                              marker="pinned-divider"
                              label={t("Active")}
                              visible={from !== null}
                              isDropTarget={dragTargetSection === "active"}
                              rule={pinnedThreads.length > 0}
                            />,
                          );
                          break;
                        case "active-placeholder":
                          items.push(
                            <SidebarSectionPlaceholder
                              key="active-placeholder"
                              marker="active-placeholder"
                              label={t("Active")}
                              showHint={
                                from !== null &&
                                (activeThreads.length === 0 ||
                                  (from === "active" &&
                                    activeThreads.length === 1 &&
                                    dragTargetSection !== null &&
                                    dragTargetSection !== "active"))
                              }
                              isDropTarget={dragTargetSection === "active"}
                            />,
                          );
                          break;
                        case "agents-header":
                          items.push(
                            <SidebarSectionHeader
                              key="agents-header"
                              marker="agents-header"
                              label={t("Agent chats without a listed parent")}
                              count={unlisted.length}
                              toggle={{
                                expanded: unlistedExpanded,
                                onToggle: () => setUnlistedExpanded((value) => !value),
                              }}
                            />,
                          );
                          break;
                        case "working-header":
                          items.push(
                            <SidebarSectionHeader
                              key="working-shelf-header"
                              marker="working-header"
                              className="mt-auto"
                              label={t("Working")}
                              count={workingThreads.length}
                              toggle={{
                                expanded: workingShelfExpanded,
                                onToggle: toggleWorkingShelf,
                              }}
                            />,
                          );
                          break;
                        case "snoozed-header":
                          items.push(
                            <SidebarSectionHeader
                              key="snoozed-shelf-header"
                              marker="snoozed-header"
                              className={cn(workingThreads.length === 0 && "mt-auto")}
                              label={t("Snoozed")}
                              count={snoozedThreads.length}
                              toggle={{
                                expanded: snoozedShelfExpanded,
                                onToggle: toggleSnoozedShelf,
                              }}
                            />,
                          );
                          break;
                        case "settled-header":
                          items.push(
                            chatFamilyFiltered && settledCount === 0 ? (
                              <SidebarDragBoundary
                                key="settled-shelf-header"
                                marker="settled-header"
                                label={t("Settled")}
                                visible={from !== null}
                                isDropTarget={dragTargetSection === "settled"}
                              />
                            ) : (
                              <SidebarSectionHeader
                                key="settled-shelf-header"
                                marker="settled-header"
                                className={cn(
                                  workingThreads.length + snoozedThreads.length === 0 && "mt-auto",
                                )}
                                label={t("Settled")}
                                count={settledCount}
                                dragging={from !== null}
                                isDropTarget={dragTargetSection === "settled"}
                                toggle={{
                                  expanded: settledShelfExpanded,
                                  onToggle: toggleSettledShelf,
                                }}
                              />
                            ),
                          );
                          break;
                        case "settled-placeholder":
                          items.push(
                            <SidebarSectionPlaceholder
                              key="settled-placeholder"
                              marker="settled-placeholder"
                              label={t("Settled")}
                              showHint={
                                from !== null &&
                                (renderedSettledThreads.length === 0 ||
                                  (from === "settled" &&
                                    renderedSettledThreads.length === 1 &&
                                    dragTargetSection !== null &&
                                    dragTargetSection !== "settled"))
                              }
                              isDropTarget={dragTargetSection === "settled"}
                            />,
                          );
                          break;
                      }
                    }
                    return items;
                  })()}
                  {settledShelfExpanded && olderSettledShelf.failed ? (
                    <li className="list-none">
                      <button
                        type="button"
                        role="treeitem"
                        tabIndex={-1}
                        data-sidebar-row="settled:retry"
                        data-sidebar-parent="shelf:settled"
                        onClick={olderSettledShelf.retry}
                        className="flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                      >
                        <ChevronDownIcon aria-hidden className="size-4 shrink-0" />
                        {t("Could not load older threads. Retry")}
                      </button>
                    </li>
                  ) : null}
                  {settledShelfExpanded && hiddenSettledCount !== 0 ? (
                    <li className="list-none">
                      <button
                        type="button"
                        data-sidebar-row="settled:more"
                        data-sidebar-parent="shelf:settled"
                        aria-disabled={olderSettledShelf.loading}
                        onClick={() => {
                          if (olderSettledShelf.loading) return;
                          olderSettledShelf.retry();
                          showMoreSettled();
                        }}
                        className="flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground aria-disabled:cursor-default"
                      >
                        {/* Plus means "add", so revealing more uses a chevron. */}
                        <ChevronDownIcon aria-hidden className="size-4 shrink-0" />
                        {olderSettledShelf.loading
                          ? t("Loading")
                          : hiddenSettledCount === null
                            ? t("Show more")
                            : t("Show {count} more", {
                                count: Math.min(hiddenSettledCount, SETTLED_TAIL_PAGE_COUNT),
                              })}
                      </button>
                    </li>
                  ) : null}
                </ul>
              </SortableContext>
            </DndContext>
          ) : null}
        </SidebarGroup>
      </SidebarContent>
      <SidebarChromeFooter />
    </SidebarFolderDrop>
  );
}
