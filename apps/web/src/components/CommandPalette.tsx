import { STUDIO_APPS } from "@t3tools/contracts/studio";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { type MessageResolver } from "../i18n/messages";
import { isPingFeatureOn } from "@t3tools/client-runtime/ping-features";
import { promptLinkRepositoryOf } from "@t3tools/client-runtime/prompt-links";
import { threadPullRequestLinkMode } from "@t3tools/client-runtime/thread-pull-request-compatibility";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";

import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  canCreateProjectInEnvironment,
  getCloneDestinationBrowsePath,
  getCloneDestinationForPickedFolder,
  getCloneDestinationPath,
  getCloneDirectoryLeafName,
  getCloneDirectoryPath,
  getDefaultCloneUrl,
  getNewProjectPathPreview,
  getNewProjectPublishTarget,
  getNewProjectPublishTargets,
  getNewProjectRepository,
  getAddProjectInitialQuery,
  githubIncompleteOwnerRepositoryMessage,
  normalizePastedCloneUrl,
  projectPathWhitespaceMessage,
  addProjectRemoteSourceLabel,
  addProjectRemoteSourcePathHint,
  addProjectRemoteSourceProvider,
  sortAddProjectProviderSources,
  type AddProjectRemoteSource,
  type AddProjectRemoteSourceReadiness,
} from "@t3tools/client-runtime/operations/projects";
import {
  sourceControlClients,
  sourceControlProviderName,
} from "@t3tools/client-runtime/source-control-clients";
import { connectionStatusText } from "@t3tools/client-runtime/connection";
import {
  canPreloadBrowsePath,
  createBrowseNavigationCoordinator,
  filterFilesystemBrowseEntries,
  getFilesystemBrowsePath,
  getFilesystemBrowseTabCompletion,
} from "@t3tools/client-runtime/state/filesystem";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  AuthFilesystemReadScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { FilesystemBrowseResult } from "@t3tools/contracts/filesystem";
import { type DesktopWslState, PRIMARY_LOCAL_ENVIRONMENT_ID } from "@t3tools/contracts/ipc";
import type { Project } from "@t3tools/contracts/project";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import {
  AppWindowIcon,
  BellIcon,
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowLeftRightIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  BotIcon,
  BugIcon,
  MousePointerClickIcon,
  ChartNoAxesColumnIcon,
  GiftIcon,
  CheckIcon,
  ChevronRightIcon,
  Columns2Icon,
  CornerLeftUpIcon,
  FileSearchIcon,
  FolderGit2Icon,
  FolderIcon,
  FolderPlusIcon,
  Maximize2Icon,
  MessageSquareDashedIcon,
  LinkIcon,
  MessageSquareIcon,
  MessageSquareTextIcon,
  PaletteIcon,
  RotateCcwIcon,
  SettingsIcon,
  ShieldIcon,
  SlidersHorizontalIcon,
  MonitorIcon,
  PinIcon,
  PinOffIcon,
  PlugIcon,
  SquarePenIcon,
  TextSearchIcon,
  Code2Icon,
  InboxIcon,
  ListIcon,
  MessagesSquareIcon,
  WorkflowIcon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import { openThreadFind } from "./chat/threadFindStore";
import {
  openStudioForThread,
  runStudioSharePaletteEntry,
  studioSharePaletteEntries,
  type StudioSharePaletteEntry,
} from "./studio/studioPaletteActions";
import { preloadThreadPullRequestsPanel } from "./chat/rightPanelSurfacePreload";
import { dispatchPreviewAction } from "./preview/previewActionBus";
import { previewBridge } from "./preview/previewBridge";
import {
  useDeferredValue,
  useEffect,
  useId,
  useImperativeHandle,
  useReducer,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";
import type { LegendListRef } from "@legendapp/list/react";
import { useAtomValue } from "@effect/atom-react";
import { useStore } from "zustand";

import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { isDesktopLocalConnectionTarget } from "../connection/desktopLocal";
import { useDesktopLocalBootstraps } from "../connection/useDesktopLocalBootstraps";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useActiveCopyReferenceTarget } from "../hooks/useActiveCopyReferenceTarget";
import { configuredHostedAppUrl } from "../hostedPairing";
import { copyActiveReference, resolveActiveReferenceCopyTarget } from "../lib/copyThreadReference";
import { moveDraftToProject } from "../lib/moveDraftToProject";
import {
  queueWorkspaceFocusFromPalette,
  restoreWorkspaceFocusFromPalette,
} from "../lib/workspaceFocus";
import { composerPromptLink, copyPromptLink } from "./promptLinks/copyPromptLink";
import { updateClientSettings, useClientSettings } from "../hooks/useSettings";
import { useStableCallback } from "../hooks/useStableCallback";
import { readLocalApi } from "../localApi";
import { desktopLocalBackendId } from "../connection/desktopLocal";
import { filesystemEnvironment, useFilesystemReadAccess } from "../state/filesystem";
import { projectEnvironment } from "../state/projects";
import { useEnvironmentQuery } from "../state/query";
import { serverEnvironment } from "../state/server";
import { threadEnvironment } from "../state/threads";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { sourceControlEnvironment } from "../state/sourceControl";
import { useAtomCommand } from "../state/use-atom-command";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";
import { useScratchProject } from "../hooks/useScratchProject";
import { useWorkflowEnvironmentIds } from "./workflows/useWorkflowEnvironmentIds";
import { useStartTriage } from "../hooks/useStartTriage";
import { pickTriageEnvironment } from "@t3tools/client-runtime/state/triage-target";
import { useNewProject } from "../hooks/useNewProject";
import { useSetEnvironmentPinned } from "../hooks/useEnvironmentPin";
import { useOrderWhileOpen } from "../hooks/useOrderWhileOpen";
import { reportProjectFailure, useProjectPin } from "../hooks/useProjectGroupUpdate";
import {
  readEnvironmentProviders,
  useEnvironmentProviders,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../state/environments";
import {
  readVisibleThreadShells,
  useAnyEnvironmentHiding,
  useHiddenThreadKeys,
  useEnvironmentThreadRefs,
  useProjects,
  useServerConfigs,
  useThreadHasSubagents,
  waitForProject,
} from "../state/entities";
import { visibleLinkedThreads } from "@t3tools/client-runtime/state/threads";
import { filterSearchableThreads } from "@t3tools/client-runtime/state/thread-search";
import {
  resolveThreadActionProjectRef,
  startNewThreadFromContext,
  threadHasStarted,
} from "../lib/chatThreadActions";
import { readNewThreadProjectRef } from "../lib/newThreadProject";
import {
  appendBrowsePathSegment,
  findProjectByPath,
  getBrowseDirectoryPath,
  hasTrailingPathSeparator,
  inferProjectTitleFromPath,
  isBotsProject,
  isBotThreadId,
  isExplicitRelativeProjectPath,
  isFilesystemBrowseQuery,
  isScratchProject,
  hasUnrepresentableProjectPathWhitespace,
  isUnsupportedWindowsProjectPath,
  resolveProjectPathForDispatch,
} from "@t3tools/client-runtime/state/projects";
import { resolvePastedPath } from "@t3tools/shared/path";
import {
  getCommandPaletteReturnFocus,
  useCommandPalettePopupMount,
  useCommandPaletteStore,
} from "../commandPaletteStore";
import {
  ISSUES_PANEL_REF,
  PULL_REQUESTS_PANEL_REF,
  selectActiveRightPanel,
  useRightPanelStore,
} from "../rightPanelStore";
import { getLatestThreadForProject, sortThreads } from "@t3tools/client-runtime/state/thread-sort";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import {
  cn,
  getLocalFileManagerName,
  isMacPlatform,
  isWindowsPlatform,
  newProjectId,
} from "../lib/utils";
import { buildThreadRouteParams } from "../threadRoutes";
import {
  applyWslEnvironmentConfiguration,
  parseWslUncPath,
  resolveProjectPickerTarget,
  resolveWslProjectSelection,
} from "../wslPaths";
import {
  resolveCommandPaletteProject,
  ADDON_ICON_CLASS,
  browseInputEndPaddingClass,
  buildBrowseGroups,
  buildRootGroups,
  buildLinkedThreadActionItems,
  buildCommandPaletteRows,
  enumerateCommandPaletteItems,
  findHighlightedCommandPaletteItem,
  type CommandPaletteActionItem,
  type CommandPaletteOpenIntent,
  type CommandPaletteProject,
  type CommandPaletteReturnContext,
  type CommandPaletteSubmenuItem,
  type CommandPaletteView,
  filterCommandPaletteGroups,
  buildNestedSearchItems,
  filterPinnedBrowseEntries,
  getCommandPaletteInputPlaceholder,
  getCommandPaletteMode,
  ITEM_ICON_CLASS,
  RECENT_THREAD_LIMIT,
  createCommandPaletteSearchState,
  type CommandPaletteGroup,
  resolveAddProjectEntry,
  type AddProjectCloneFlow,
  type AddProjectEnvironmentOption,
  buildPaletteRemoteSourceReadiness,
  errorMessage,
  getEnvironmentBrowsePlatform,
  remoteProjectInputPlaceholder,
  reduceCommandPaletteSearchState,
  type SearchOverlayMode,
} from "./CommandPalette.logic";
import { resolveEnvironmentOptionLabel } from "./BranchToolbar.logic";
import { CommandPaletteContent, type PendingInputSelection } from "./CommandPaletteContent";
import {
  selectCommandPaletteClientSettings,
  useEnvironmentLookups,
  useProjectLookups,
  useSortedProjectGroups,
} from "./CommandPaletteLookups";
import {
  buildNewThreadInProjectItems,
  NEW_THREAD_NO_PROJECT_VALUE,
  buildProjectSearchItems,
} from "./CommandPaletteProjectItems";
import {
  CommandPaletteSubmitButton,
  NewProjectPublishHostPicker,
  NewProjectSummary,
  RemoteRepositorySummary,
  remoteProjectSourceIcon,
  sourceControlHostIcon,
} from "./CommandPaletteAddProject";
import { useCommandPaletteThreadActions } from "./CommandPaletteThreadActions";
import {
  CommandPaletteThreadQueryContext,
  useCommandPaletteThreadItems,
} from "./CommandPaletteThreadItems";
import { PROBLEM_REPORT_COPY } from "@t3tools/client-runtime/problem-reports";
import { openTandemReportDialog } from "./problemReports/problemReportDialogStore";
import {
  useDesktopLauncher,
  useTandemReportEnvironmentId,
  useTandemThread,
} from "../state/desktopControl";
import { useCommandPaletteSettingsItems } from "./CommandPaletteSettingsItems";
import { useExtensionCommandItems } from "../extensions/useExtensionCommandItems";
import { useCommandPaletteThemeItems } from "./CommandPaletteThemeItems";
import {
  PORT_FORWARD_GROUP_PREFIX,
  useCommandPalettePortForwardItem,
} from "./CommandPalettePortForwardItems";
import {
  CommandPaletteVirtualizedResults,
  createPaletteHighlight,
  scrollCommandPaletteRowIntoView,
} from "./CommandPaletteResults";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { Checkbox } from "./ui/checkbox";
import { ProjectFilePicker } from "./files/ProjectFilePicker";
import { openLinkPullRequestDialog } from "./pullRequest/LinkPullRequestDialog";
import { jumpToPing } from "./teamRelay/ping/pingJump";
import { PING_JUMP_COMMANDS } from "./teamRelay/ping/pingShortcutCommands";
import { usePingPaletteItems } from "./teamRelay/ping/PingSwitcherItems";
import { pingViewsOn } from "./teamRelay/ping/pingViews";
import { useTeamRelayChatEnvironmentId } from "./teamRelay/teamRelayAvailability";
import { useBotsEnabledEnvironmentIds } from "./bots/botPresentation";
import { useCommsTabs } from "./comms/useCommsTabs";
import { activateSidebarMode, syncSidebarModeForSection } from "../sidebarModeStore";
import {
  countSplitPanes,
  flattenSplitPanes,
  isSplitPaneThread,
  MAX_TOTAL_PANES,
  paneCurrentTarget,
  useSplitViewStore,
} from "../splitViewStore";
import { canOpenTargetInSplit, openTargetBeside } from "./split/openInSplit";
import { paneTargetKey, type PaneTarget } from "./split/paneTargets";
import { PaneTargetIcon } from "./split/paneDisplay";
import { openUseInAnotherApp } from "./mcp/useInAnotherAppDialogStore";
import { ProjectContentSearchDialog } from "./search/ProjectContentSearchDialog";
import { primaryServerKeybindingsAtom } from "../state/server";
import { resolveShortcutCommand, threadJumpIndexFromCommand } from "../keybindings";
import { CommandDialogPopup, CommandFooterAction } from "./ui/command";
import { Button } from "./ui/button";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { suggestAppAccessForRemote } from "./sourceControlAppAccessToast";
import { useComposerHandleContext } from "../composerHandleContext";
import { pickableProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import { projectHasReadyProvider } from "@t3tools/client-runtime/state/new-thread-project";
import { buildSidebarProjectPickerEntries } from "../sidebarProjectGrouping";
import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { readPullRequestListPreferences } from "~/components/pullRequest/pullRequestListPreferences";
import { readIssueListPreferences } from "~/components/issue/issueListPreferences";
import { IssueGlyph } from "~/components/issue/issuePresentation";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { threadRecentUse } from "@t3tools/shared/paletteSearch";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

const EMPTY_BROWSE_ENTRIES: FilesystemBrowseResult["entries"] = [];
const ADD_PROJECT_ENTRY_GROUP = "add-project";
const NEW_THREAD_IN_GROUP = "projects";
const SPLIT_PICKER_GROUP = "split-picker";
const latestProjectOpen = new Map<DraftId | null, symbol>();

/** The submenu an open intent starts in; its groups resolve while rendering. */
function openIntentView(
  intent: CommandPaletteOpenIntent | null,
  resolve: MessageResolver,
): CommandPaletteView | null {
  switch (intent?.kind) {
    case "add-project":
      return {
        addonIcon: <FolderPlusIcon className={ADDON_ICON_CLASS} />,
        groups: [{ value: ADD_PROJECT_ENTRY_GROUP, label: "", items: [] }],
      };
    case "new-thread-in":
      return {
        addonIcon: <SquarePenIcon className={ADDON_ICON_CLASS} />,
        groups: [{ value: NEW_THREAD_IN_GROUP, label: resolve(msg("Projects")), items: [] }],
      };
    case "change-theme":
      return {
        addonIcon: <PaletteIcon className={ADDON_ICON_CLASS} />,
        groups: [{ value: "themes", label: resolve(msg("Change theme")), items: [] }],
      };
    case "open-split-picker":
      return {
        addonIcon: <Columns2Icon className={ADDON_ICON_CLASS} />,
        groups: [
          { value: SPLIT_PICKER_GROUP, label: resolve(msg("Open in split view")), items: [] },
        ],
      };
    case "search":
    case "change-workspace-folder":
    case undefined:
      return null;
  }
}

// A sync IPC read, so it runs once: switching frontends always reloads the window.
let runningCustomFrontend: boolean | undefined;
function isRunningCustomFrontend(): boolean {
  runningCustomFrontend ??= window.desktopBridge?.isCustomFrontend?.() === true;
  return runningCustomFrontend;
}

function CommandPalettePopupMountMarker() {
  useCommandPalettePopupMount();
  return null;
}

export function CommandPaletteDialog(props: {
  readonly mode: SearchOverlayMode;
  readonly session: number;
  readonly openIntent: CommandPaletteOpenIntent | null;
  readonly setOpen: (open: boolean) => void;
  readonly openChildSearch: (
    mode: "files" | "content",
    context: CommandPaletteReturnContext,
  ) => void;
  readonly initialContext: CommandPaletteReturnContext | undefined;
  readonly submenuEscapeRef: RefObject<(() => boolean) | null>;
}) {
  const gt = useGT();
  const composerHandleRef = useComposerHandleContext();

  return (
    <CommandDialogPopup
      aria-label={
        props.mode === "files"
          ? gt`File picker`
          : props.mode === "content"
            ? gt`Search project contents`
            : gt`Command palette`
      }
      className={cn("overflow-hidden", props.mode === "content" && "h-105")}
      data-command-palette="true"
      data-palette-mode={props.mode}
      data-testid="command-palette"
      finalFocus={() => {
        if (restoreWorkspaceFocusFromPalette()) return false;
        const returnFocus = getCommandPaletteReturnFocus();
        if (returnFocus === false) return false;
        const composer = composerHandleRef?.current;
        // Behind the Settings modal the composer is inert and cannot take focus.
        if (!composer || document.querySelector("[data-app-modal]")) return returnFocus;
        composer.focusAtEnd();
        return false;
      }}
      onBackdropPointerDown={() => {
        props.setOpen(false);
      }}
    >
      <CommandPalettePopupMountMarker />
      {props.mode === "files" ? (
        <ProjectFilePicker setOpen={props.setOpen} />
      ) : props.mode === "content" ? (
        <ProjectContentSearchDialog onOpenChange={props.setOpen} />
      ) : (
        <OpenCommandPaletteDialog
          key={props.session}
          openIntent={props.openIntent}
          setOpen={props.setOpen}
          openChildSearch={props.openChildSearch}
          initialContext={props.initialContext}
          submenuEscapeRef={props.submenuEscapeRef}
        />
      )}
    </CommandDialogPopup>
  );
}

function OpenCommandPaletteDialog(props: {
  readonly openIntent: CommandPaletteOpenIntent | null;
  readonly setOpen: (open: boolean) => void;
  readonly openChildSearch: (
    mode: "files" | "content",
    context: CommandPaletteReturnContext,
  ) => void;
  readonly initialContext: CommandPaletteReturnContext | undefined;
  readonly submenuEscapeRef: RefObject<(() => boolean) | null>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const router = useRouter();
  const navigate = useNavigate();
  const pathname = useLocation({ select: (location) => location.pathname });
  const { openChildSearch, setOpen } = props;
  const { environments } = useEnvironments();
  const setEnvironmentPinned = useSetEnvironmentPinned();
  const [workspaceFolder] = useState(() =>
    props.openIntent?.kind === "change-workspace-folder" ? props.openIntent.target : null,
  );
  // Keyed by palette session: the intent and restored search only seed this
  // mount, and closing must not change what the closing palette shows.
  const [initialSearch] = useState(() => {
    if (props.initialContext) return props.initialContext;
    if (props.openIntent?.kind === "search") {
      return { query: props.openIntent.query, linkedThreadSearch: props.openIntent };
    }
    if (workspaceFolder !== null) {
      const owner = environments.find(
        (environment) => environment.environmentId === workspaceFolder.thread.environmentId,
      );
      const path = getAddProjectInitialQuery(owner?.serverConfig?.settings.addProjectBaseDirectory);
      return {
        query: isExplicitRelativeProjectPath(path) ? "~/" : path,
        linkedThreadSearch: null,
      };
    }
    return { query: "", linkedThreadSearch: null };
  });
  const linkedThreadSearch = initialSearch.linkedThreadSearch;
  // Rows were captured when the palette opened; drop any hidden since then.
  const hiddenKeys = useHiddenThreadKeys();
  const linkedEnvironmentId = linkedThreadSearch?.linkedThreads?.environmentId ?? null;
  const hidingAnywhere = useAnyEnvironmentHiding();
  const linkedThreadRefs = useEnvironmentThreadRefs(linkedEnvironmentId);
  const [searchState, dispatchSearch] = useReducer(reduceCommandPaletteSearchState, null, () => {
    const view = props.initialContext ? null : openIntentView(props.openIntent, messages);
    return view
      ? { query: "", views: [{ view, parentQuery: "" }] }
      : createCommandPaletteSearchState(initialSearch.query);
  });
  const { query, views: viewStack } = searchState;
  const viewGeneration = useRef(0);
  const setQuery = (query: string) => dispatchSearch({ type: "query", query });
  const lazyQuery = useDeferredValue(query);
  // Enter and numbered shortcuts apply the typed text at once, so they never run a row that older
  // text left on screen.
  const [enteredSearch, setEnteredSearch] = useState<typeof searchState | null>(null);
  const deferredQuery = enteredSearch === searchState ? query : lazyQuery;
  const isActionsOnly = deferredQuery.startsWith(">");
  const [highlight] = useState(createPaletteHighlight);
  const setHighlightedItemValue = (value: string | null) => highlight.setState({ value });
  const [interactedSearchQuery, setInteractedSearchQuery] = useState<string | null>(null);
  const resultListRef = useRef<LegendListRef | null>(null);
  // A pushed view drops the typed highlight until the user moves it again.
  const highlightClearedRef = useRef(viewStack.length > 0);
  // Entering or leaving browse mode remounts the input; carry the caret across it.
  const remountSelectionRef = useRef<PendingInputSelection | null>(null);
  function clearTypedHighlight(): void {
    highlightClearedRef.current = true;
    setHighlightedItemValue(null);
  }
  function highlightItem(value: string | null): void {
    setHighlightedItemValue(value);
    if (value === "action:open-thread-pull-requests") preloadThreadPullRequestsPanel();
  }
  const clientSettings = useClientSettings(selectCommandPaletteClientSettings);
  const boringSidebarEnabled = useClientSettings((settings) => settings.boringSidebarEnabled);
  const moveWorkspace = useAtomCommand(projectEnvironment.moveThreadWorkspace, {
    reportFailure: false,
  });
  const [workspaceFolderPending, setWorkspaceFolderPending] = useState(false);
  const [workspaceFolderError, setWorkspaceFolderError] = useState<string | null>(null);
  const workspaceFolderSubmitting = useRef(false);
  const createProject = useAtomCommand(projectEnvironment.create, {
    reportFailure: false,
  });
  const updateProject = useOrchestrationCommand(projectEnvironment.update, {
    label: "project unarchive",
  });
  const { scratchEnvironmentId, scratchWorkspaceRootFor, startScratchThread } = useScratchProject();
  const startTriage = useStartTriage();
  const lookupRepository = useAtomQueryRunner(sourceControlEnvironment.repository, {
    reportFailure: false,
  });
  const loadBrowsePath = useAtomQueryRunner(filesystemEnvironment.browse, {
    reportFailure: false,
    reportDefect: false,
  });
  const startProjectClone = useAtomCommand(sourceControlEnvironment.startProjectClone, {
    reportFailure: false,
  });
  const stopThreadSession = useAtomCommand(threadEnvironment.stopSession, {
    reportFailure: false,
  });
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const desktopLocalBootstraps = useDesktopLocalBootstraps();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const settingsSearchItems = useCommandPaletteSettingsItems(deferredQuery.trim().length > 0);
  const extensionCommandItems = useExtensionCommandItems();
  const { activeDraftThread, activeThread, defaultProjectRef, handleNewThread } =
    useHandleNewThread();
  const paletteRouteTarget = useThreadRouteTarget();
  const projects = useProjects();
  const issuesPanelEnvironmentId =
    environments.find((environment) => environment.serverConfig?.environment.capabilities.issues)
      ?.environmentId ?? null;
  const referencePanelRef =
    pathname === "/pull-requests"
      ? environments.some((environment) => environment.serverConfig !== null)
        ? PULL_REQUESTS_PANEL_REF
        : null
      : pathname === "/issues"
        ? issuesPanelEnvironmentId !== null
          ? ISSUES_PANEL_REF
          : null
        : activeThread
          ? scopeThreadRef(activeThread.environmentId, activeThread.id)
          : paletteRouteTarget?.kind === "draft" && activeDraftThread?.threadId
            ? scopeThreadRef(activeDraftThread.environmentId, activeDraftThread.threadId)
            : null;
  const activeCopyThreadOrDraft =
    activeThread ?? (paletteRouteTarget?.kind === "draft" ? activeDraftThread : null);
  const activeCopyProject = activeCopyThreadOrDraft
    ? projects.find(
        (project) =>
          project.environmentId === activeCopyThreadOrDraft.environmentId &&
          project.id === activeCopyThreadOrDraft.projectId,
      )
    : undefined;
  const workflowsReachable = useWorkflowEnvironmentIds().length > 0;
  const serverConfigs = useServerConfigs();
  const activeThreadServerConfig = serverConfigs.get(
    activeThread?.environmentId ?? ("" as EnvironmentId),
  );
  const teamRelayEnvId = useTeamRelayChatEnvironmentId();
  const commsTabs = useCommsTabs(teamRelayEnvId).tabs;
  const pingItems = usePingPaletteItems(teamRelayEnvId, deferredQuery.trim().length > 0);
  const splitColumns = useSplitViewStore((state) => state.columns);
  const splitFocusedPaneId = useSplitViewStore((state) => state.focusedPaneId);
  const splitTotalPanes = countSplitPanes(splitColumns);
  const splitActive = splitTotalPanes > 1;
  const botsEnabledEnvironmentIds = useBotsEnabledEnvironmentIds();
  const activeThreadReferenceCopyTarget = useActiveCopyReferenceTarget({
    panelRef: referencePanelRef,
    fallbackEnvironmentId: pathname === "/issues" ? issuesPanelEnvironmentId : null,
    workspaceRoot:
      activeCopyThreadOrDraft?.worktreePath ?? activeCopyProject?.workspaceRoot ?? null,
    thread:
      pathname === "/pull-requests" || pathname === "/issues" || !activeThread
        ? null
        : {
            threadRef: scopeThreadRef(activeThread.environmentId, activeThread.id),
            title: activeThread.title,
            pullRequests: activeThread.pullRequests,
            linkedPullRequestUrl:
              activeThread.linkedPullRequest?.url ?? activeThread.branchPullRequest?.url ?? null,
          },
  });
  const copyActiveThreadReference = async () => {
    if (activeThreadReferenceCopyTarget === null) return;
    await copyActiveReference(activeThreadReferenceCopyTarget, { notifySuccess: true });
  };
  // The thread menu's Copy link, kept findable when the context-sensitive row copies something else.
  const activeThreadLinkCopyTarget = activeThread
    ? resolveActiveReferenceCopyTarget(
        {
          activeSurface: null,
          thread: {
            threadRef: scopeThreadRef(activeThread.environmentId, activeThread.id),
            title: activeThread.title,
          },
          hostedAppUrl: configuredHostedAppUrl(),
        },
        messages,
      )
    : null;
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const activeThreadHasSubagents = useThreadHasSubagents(
    activeThread ? scopeThreadRef(activeThread.environmentId, activeThread.id) : null,
  );
  const { changeThemeItem, changeAppearanceItem, themeEditorItem } = useCommandPaletteThemeItems();
  const portForwardItem = useCommandPalettePortForwardItem({
    activeThread: activeThread ?? null,
    query: deferredQuery,
  });
  const currentView = viewStack.at(-1)?.view ?? null;
  const threadSearchQuery = currentView === null && !isActionsOnly ? deferredQuery : "";
  const [previousThreadSearchQuery, setPreviousThreadSearchQuery] = useState(threadSearchQuery);
  if (previousThreadSearchQuery !== threadSearchQuery) {
    setPreviousThreadSearchQuery(threadSearchQuery);
    if (interactedSearchQuery !== null) {
      setInteractedSearchQuery(null);
    }
  }
  const markSearchInteracted = () => {
    if (threadSearchQuery.length > 0 && interactedSearchQuery !== threadSearchQuery) {
      setInteractedSearchQuery(threadSearchQuery);
    }
  };
  const [browseGeneration, setBrowseGeneration] = useState(0);
  const [browseNavigation] = useState(createBrowseNavigationCoordinator);
  const [pendingBrowseItemValue, setPendingBrowseItemValue] = useState<string | null>(null);
  const [addProjectEnvironmentId, setAddProjectEnvironmentId] = useState<EnvironmentId | null>(
    null,
  );
  const [isPickingProjectFolder, setIsPickingProjectFolder] = useState(false);
  const [addProjectCloneFlow, setAddProjectCloneFlow] = useState<AddProjectCloneFlow | null>(null);
  const [newProjectFlow, setNewProjectFlow] = useState<{
    readonly environmentId: EnvironmentId;
    readonly sourcesEnvironmentId: EnvironmentId | null;
  } | null>(null);
  const [newProjectPublishes, setNewProjectPublishes] = useState(false);
  const [newProjectPublishKind, setNewProjectPublishKind] =
    useState<SourceControlProviderKind | null>(null);
  const [isCreatingNewProject, setIsCreatingNewProject] = useState(false);
  // State lags a render behind, so a repeated Enter could start a second create.
  const newProjectSubmittingRef = useRef(false);
  // "Add project" from a draft's project picker picks the new project for that draft.
  const [addProjectDraftId] = useState(() =>
    props.openIntent?.kind === "add-project" ? (props.openIntent.draftId ?? null) : null,
  );
  const captureProjectOpen = () => {
    const draftId = addProjectDraftId;
    const request = Symbol();
    latestProjectOpen.set(draftId, request);
    let draftProjectChanged = false;
    const assignment =
      draftId === null ? null : useComposerDraftStore.getState().getDraftSession(draftId);
    // A draft can move away and back before this project is ready.
    const unsubscribe =
      draftId === null
        ? undefined
        : useComposerDraftStore.subscribe((state) => {
            const draft = state.getDraftSession(draftId);
            draftProjectChanged ||=
              draft?.environmentId !== assignment?.environmentId ||
              draft?.projectId !== assignment?.projectId;
          });
    return {
      pathname: router.latestLocation.pathname,
      claim: () => {
        latestProjectOpen.set(draftId, request);
      },
      isCurrent: () => !draftProjectChanged && latestProjectOpen.get(draftId) === request,
      [Symbol.dispose]: () => {
        unsubscribe?.();
        if (latestProjectOpen.get(draftId) === request) {
          latestProjectOpen.delete(draftId);
        }
      },
    };
  };
  const moveDraftToAddedProject = async (
    project: EnvironmentProject,
    pathnameAtSubmit: string,
  ): Promise<boolean> => {
    if (addProjectDraftId === null || !moveDraftToProject(addProjectDraftId, project)) {
      return false;
    }
    if (router.latestLocation.pathname === pathnameAtSubmit) {
      await navigate({ to: "/draft/$draftId", params: { draftId: addProjectDraftId } });
    }
    return true;
  };
  const openProjectNewThread = (projectRef: ScopedProjectRef) => {
    const group =
      addProjectDraftId === null
        ? undefined
        : useComposerDraftStore.getState().getDraftSession(addProjectDraftId)?.group;
    return group ? handleNewThread(projectRef, { group }) : handleNewThread(projectRef);
  };
  const openSyncedProject = async (
    projectRef: ScopedProjectRef,
    project: EnvironmentProject | null,
    projectOpen: ReturnType<typeof captureProjectOpen>,
  ): Promise<void> => {
    if (!projectOpen.isCurrent()) return;
    if (project !== null && (await moveDraftToAddedProject(project, projectOpen.pathname))) return;
    if (router.latestLocation.pathname === projectOpen.pathname) {
      await openProjectNewThread(projectRef);
    }
  };
  const openAddedProject = async (
    projectRef: ScopedProjectRef,
    created: Project,
    projectOpen: ReturnType<typeof captureProjectOpen>,
  ): Promise<void> => {
    // Project defaults read the synced record, but a lagging shell must not strand the draft.
    const project =
      addProjectDraftId === null
        ? null
        : ((await waitForProject(projectRef, 3_000).catch(() => null)) ?? {
            ...created,
            environmentId: projectRef.environmentId,
          });
    await openSyncedProject(projectRef, project, projectOpen);
  };
  const createNewProject = useNewProject();
  const cloneLookupGeneration = useRef(0);
  const [isRemoteProjectLookingUp, setIsRemoteProjectLookingUp] = useState(false);
  const [isRemoteProjectCloning, setIsRemoteProjectCloning] = useState(false);
  const { environmentLabelById, projectEnvironmentLocationById } = useEnvironmentLookups();
  const projectGroups = useSortedProjectGroups(environmentLabelById);
  const contextualProjectRef = resolveThreadActionProjectRef({
    activeDraftThread,
    activeThread: activeThread ?? undefined,
    defaultProjectRef,
    handleNewThread,
  });
  const providersByEnvironment = useEnvironmentProviders();
  const connectedEnvironmentIds = new Set(
    environments.flatMap(({ connection, environmentId }) =>
      connection.phase === "connected" ? [environmentId] : [],
    ),
  );
  const projectPickerEntries = buildSidebarProjectPickerEntries({
    groups: pickableProjectGroups(projectGroups),
    preferredProjectRef: contextualProjectRef,
    hasReadyProvider: ({ environmentId, id }) => {
      const providers = providersByEnvironment.get(environmentId);
      return projectHasReadyProvider(
        connectedEnvironmentIds.has(environmentId) &&
          readEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
        providers && { ...serverConfigs.get(environmentId), providers },
        id,
      );
    },
  });
  const pickerProjects = projectPickerEntries.map(({ group, targetProject }) => ({
    ...targetProject,
    displayName: group.displayName,
  }));
  const projectGroupByTargetKey = new Map(
    projectPickerEntries.map(({ group, targetProject }) => [
      `${targetProject.environmentId}:${targetProject.id}`,
      group,
    ]),
  );
  const { canPinProjectGroup, toggleProjectGroupPin } = useProjectPin();
  // A row's target record can change when another machine's copy loads, so the kept
  // order follows the project group instead.
  const rowOrderKey = (prefix: string) => (item: CommandPaletteActionItem) =>
    projectGroupByTargetKey.get(item.value.slice(prefix.length + 1))?.projectKey ?? item.value;
  const projectPin = (project: CommandPaletteProject) => {
    const group = projectGroupByTargetKey.get(`${project.environmentId}:${project.id}`);
    return group && canPinProjectGroup(group)
      ? {
          name: group.displayName,
          pinned: group.pinned,
          toggle: () => toggleProjectGroupPin(group),
        }
      : null;
  };

  const compareAddProjectEnvironmentBaseOrder = (
    left: AddProjectEnvironmentOption,
    right: AddProjectEnvironmentOption,
  ) => {
    if (left.isPrimary !== right.isPrimary) {
      return left.isPrimary ? -1 : 1;
    }
    return (
      left.label.localeCompare(right.label) ||
      String(left.environmentId).localeCompare(String(right.environmentId))
    );
  };
  const addProjectEnvironmentOptions = (() => {
    const options = environments
      .filter((environment) => canCreateProjectInEnvironment(environment.connection.phase))
      .map((environment): AddProjectEnvironmentOption => {
        const isPrimary = environment.entry.target._tag === "PrimaryConnectionTarget";
        return {
          environmentId: environment.environmentId,
          label: resolveEnvironmentOptionLabel(
            {
              isPrimary,
              environmentId: environment.environmentId,
              runtimeLabel: environment.label,
            },
            messages,
          ),
          isPrimary,
          pinned: environment.pinned,
          machine: resolveEnvironmentMachineKind(environment.serverConfig),
          isConnected: canCreateProjectInEnvironment(environment.connection.phase),
          status: connectionStatusText(environment.connection, messages),
        };
      });

    options.sort((left, right) => {
      const leftPinned = left.pinned === true;
      const rightPinned = right.pinned === true;
      if (leftPinned !== rightPinned) {
        return leftPinned ? -1 : 1;
      }
      return compareAddProjectEnvironmentBaseOrder(left, right);
    });

    return options;
  })();
  const defaultAddProjectEnvironmentId =
    addProjectEnvironmentOptions
      .filter((option) => option.isConnected)
      .toSorted(compareAddProjectEnvironmentBaseOrder)[0]?.environmentId ?? null;
  const wslAddProjectEnvironmentOption =
    addProjectEnvironmentOptions
      .filter((option) => {
        if (!option.isConnected) {
          return false;
        }
        const environment = environments.find(
          (candidate) => candidate.environmentId === option.environmentId,
        );
        return environment
          ? desktopLocalBackendId(environment.entry.target)?.startsWith("wsl:") === true
          : false;
      })
      .toSorted(compareAddProjectEnvironmentBaseOrder)[0] ?? null;
  const browseEnvironmentId =
    workspaceFolder?.thread.environmentId ??
    addProjectEnvironmentId ??
    defaultAddProjectEnvironmentId;
  const canCreateProject = useEnvironmentScope(browseEnvironmentId, AuthOrchestrationOperateScope);
  const browseEnvironment =
    environments.find((environment) => environment.environmentId === browseEnvironmentId) ?? null;
  const browseEnvironmentIsDesktopLocal =
    browseEnvironment !== null && isDesktopLocalConnectionTarget(browseEnvironment.entry.target);
  // pickFolder routes desktop-local environments by pool id, not catalog environmentId.
  const browseDesktopInstanceId = (() => {
    if (!browseEnvironmentIsDesktopLocal || browseEnvironment === null) {
      return null;
    }
    const displayUrl = browseEnvironment.displayUrl;
    if (displayUrl === null) {
      return null;
    }
    return (
      desktopLocalBootstraps.find((bootstrap) => bootstrap.httpBaseUrl === displayUrl)?.id ?? null
    );
  })();
  const sourceControlDiscovery = useEnvironmentQuery(
    browseEnvironmentId === null
      ? null
      : sourceControlEnvironment.discovery({
          environmentId: browseEnvironmentId,
          input: {},
        }),
  );
  const browseEnvironmentPlatform = getEnvironmentBrowsePlatform(
    browseEnvironment?.serverConfig?.environment.platform.os,
  );
  const isRemoteProjectCloneFlow = addProjectCloneFlow !== null;
  const isRemoteProjectRepositoryStep = addProjectCloneFlow?.step === "repository";
  const pinnedCloneDirectoryName =
    addProjectCloneFlow?.step === "confirm"
      ? getCloneDirectoryLeafName(
          addProjectCloneFlow.remoteUrl,
          environments.find(
            (candidate) => candidate.environmentId === addProjectCloneFlow.environmentId,
          )?.serverConfig?.settings.ghqCloneLayout === true,
          addProjectCloneFlow.repository?.nameWithOwner ?? addProjectCloneFlow.remoteUrl,
        )
      : "";
  const canBrowsePaths =
    browseEnvironmentId !== null && !isRemoteProjectRepositoryStep && newProjectFlow === null;
  const browsePath = getFilesystemBrowsePath(query, browseEnvironmentPlatform, canBrowsePaths);
  const isBrowsing = browsePath.isBrowsing;
  const browseDirectoryPath = browsePath.directoryPath;
  const paletteMode = getCommandPaletteMode({ currentView, isBrowsing });
  const getAddProjectInitialQueryForEnvironment = (environmentId: EnvironmentId | null): string => {
    const environment = environments.find((candidate) => candidate.environmentId === environmentId);
    return getAddProjectInitialQuery(environment?.serverConfig?.settings.addProjectBaseDirectory);
  };

  const { projectByKey } = useProjectLookups();

  const activeThreadKey = activeThread
    ? scopedThreadKey(scopeThreadRef(activeThread.environmentId, activeThread.id))
    : null;
  const previewPanelThreadRef = activeThread
    ? scopeThreadRef(activeThread.environmentId, activeThread.id)
    : activeDraftThread
      ? scopeThreadRef(activeDraftThread.environmentId, activeDraftThread.threadId)
      : null;
  const activeThreadPreviewOpen = useRightPanelStore(
    (state) => selectActiveRightPanel(state.byThreadKey, previewPanelThreadRef) === "preview",
  );
  const supportsThreadFind =
    environments.find((environment) => environment.environmentId === activeThread?.environmentId)
      ?.serverConfig?.threadFind === true;
  const currentProjectEnvironmentId =
    activeThread?.environmentId ?? activeDraftThread?.environmentId ?? null;
  const currentProjectId = activeThread?.projectId ?? activeDraftThread?.projectId ?? null;
  const scratchTargetEnvironmentId = scratchEnvironmentId(currentProjectEnvironmentId);
  const supportsTriage = (environmentId: EnvironmentId | null) =>
    environments.find((environment) => environment.environmentId === environmentId)?.serverConfig
      ?.environment.capabilities.triage === true;
  const triageEnvironmentId = pickTriageEnvironment({
    onScreen: currentProjectEnvironmentId,
    primary: primaryEnvironmentId,
    connected: environments
      .filter((environment) => environment.connection.phase === "connected")
      .map((environment) => environment.environmentId),
    supportsTriage,
  });
  const canTriage =
    useAtomValue(serverEnvironment.prepareTriage.permissionAtom(triageEnvironmentId)) &&
    supportsTriage(triageEnvironmentId);
  const openDesktopLauncher = useDesktopLauncher();
  const tandemReportEnvironmentId = useTandemReportEnvironmentId();
  const useThreadForTandem = useTandemThread(
    activeThread ? scopeThreadRef(activeThread.environmentId, activeThread.id) : null,
  );
  const currentProject = resolveCommandPaletteProject(
    projectByKey,
    currentProjectEnvironmentId,
    currentProjectId,
  );
  const currentProjectCwd = currentProject?.workspaceRoot ?? null;
  const currentThreadActionItems = useCommandPaletteThreadActions({
    threadRef: activeThread ? scopeThreadRef(activeThread.environmentId, activeThread.id) : null,
  });
  const currentProjectCwdForBrowse =
    workspaceFolder === null &&
    browseEnvironmentId &&
    currentProjectEnvironmentId === browseEnvironmentId
      ? currentProjectCwd
      : null;
  const getBrowseCwdForEnvironment = (environmentId: EnvironmentId | null): string | null =>
    environmentId && currentProjectEnvironmentId === environmentId ? currentProjectCwd : null;
  const relativePathNeedsActiveProject =
    isExplicitRelativeProjectPath(query.trim()) && currentProjectCwdForBrowse === null;
  const browseAccess = useFilesystemReadAccess(browseEnvironmentId, messages);
  const hasBrowseTarget =
    isBrowsing &&
    browsePath.directoryPath.length > 0 &&
    browseEnvironmentId !== null &&
    !relativePathNeedsActiveProject;
  const browseQuery = useEnvironmentQuery(
    browseAccess.canReadFiles && hasBrowseTarget
      ? filesystemEnvironment.browse({
          environmentId: browseEnvironmentId,
          input: {
            partialPath: browsePath.directoryPath,
            ...(currentProjectCwdForBrowse ? { cwd: currentProjectCwdForBrowse } : {}),
          },
        })
      : null,
  );
  const browseResult = browseQuery.data;
  const isBrowsePending = hasBrowseTarget && (browseAccess.isPending || browseQuery.isPending);
  const browseAccessError =
    hasBrowseTarget && !browseAccess.isPending && !browseAccess.canReadFiles
      ? (browseAccess.error ?? gt`This connection cannot browse host folders.`)
      : null;
  const browseEntries = browseResult?.entries ?? EMPTY_BROWSE_ENTRIES;
  const { visibleEntries: visibleBrowseEntries, exactEntry: exactBrowseEntry } =
    pinnedCloneDirectoryName
      ? filterPinnedBrowseEntries({
          browseEntries,
          filterQuery: browsePath.filterQuery,
          pinnedDirectoryName: pinnedCloneDirectoryName,
          caseSensitive: !isWindowsPlatform(browseEnvironmentPlatform),
        })
      : filterFilesystemBrowseEntries(browseEntries, browsePath.filterQuery);

  const prefetchBrowsePath = async (
    partialPath: string,
    environmentId: EnvironmentId | null = browseEnvironmentId,
    cwd: string | null = currentProjectCwdForBrowse,
  ): Promise<void> => {
    if (!environmentId) {
      return;
    }
    const environment = environments.find((candidate) => candidate.environmentId === environmentId);
    if (
      !readEnvironmentScope(environmentId, AuthFilesystemReadScope) ||
      !canPreloadBrowsePath(environment?.connection.phase)
    ) {
      return;
    }

    await loadBrowsePath({
      environmentId,
      input: {
        partialPath,
        ...(cwd ? { cwd } : {}),
      },
    });
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- invalidates the browse navigation coordinator and in-flight clone lookups when the palette session unmounts
  useEffect(
    () => () => {
      browseNavigation.invalidate();
      // A replaced or closed session must not report its in-flight lookup or clone start.
      cloneLookupGeneration.current += 1;
    },
    [browseNavigation],
  );

  const openProjectFromSearch = async (project: (typeof projects)[number]) => {
    const group = projectGroupByTargetKey.get(`${project.environmentId}:${project.id}`);
    const groupedProjectKeys = group
      ? new Set(
          group.memberProjectRefs.map(
            (projectRef) => `${projectRef.environmentId}:${projectRef.projectId}`,
          ),
        )
      : null;
    const now = new Date().toISOString();
    // Exclude subagents, delegated tasks, side chats, workflow steps, bot threads, and departed copies so opening a project lands on a top-level thread.
    const openableThreads = filterSearchableThreads(readVisibleThreadShells()).filter(
      (thread) =>
        !isBotThreadId(thread.id) &&
        thread.settledOverride !== "settled" &&
        !effectiveSnoozed(thread, { now }),
    );
    const latestThread = groupedProjectKeys
      ? (sortThreads(
          openableThreads.filter(
            (thread) =>
              thread.archivedAt === null &&
              groupedProjectKeys.has(`${thread.environmentId}:${thread.projectId}`),
          ),
          clientSettings.sidebarThreadSortOrder,
        )[0] ?? null)
      : getLatestThreadForProject(
          openableThreads.filter((thread) => thread.environmentId === project.environmentId),
          project.id,
          clientSettings.sidebarThreadSortOrder,
        );
    if (latestThread) {
      syncSidebarModeForSection("code");
      await navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(latestThread.environmentId, latestThread.id)),
      });
      return;
    }

    await handleNewThread(scopeProjectRef(project.environmentId, project.id));
  };

  // Pinning from a row keeps rows in place while the palette is open.
  const projectSearchItems = useOrderWhileOpen(
    buildProjectSearchItems(
      {
        projects: pickerProjects,
        projectGroupByTargetKey,
        locationByEnvironmentId: projectEnvironmentLocationById,
        runProject: openProjectFromSearch,
        pin: projectPin,
      },
      messages,
    ),
    rowOrderKey("project"),
    true,
  );

  const currentProjectEntry =
    currentProjectId === null ? undefined : projectPickerEntries.find((entry) => entry.isPreferred);
  const openingOrderThreadItems = useOrderWhileOpen(
    buildNewThreadInProjectItems({
      entries: projectPickerEntries,
      searchScope: "group",
      isScratch: (project) =>
        isScratchProject(project, scratchWorkspaceRootFor(project.environmentId)),
      currentProjectKey: currentProjectEntry
        ? `${currentProjectEntry.targetProject.environmentId}:${currentProjectEntry.targetProject.id}`
        : null,
      projectGroupByTargetKey,
      locationByEnvironmentId: projectEnvironmentLocationById,
      pin: projectPin,
      runProject: async (project) => {
        await handleNewThread(scopeProjectRef(project.environmentId, project.id));
      },
      noProject:
        scratchTargetEnvironmentId === null
          ? null
          : {
              title: gt`No project`,
              shortcutCommand: "chat.newWithoutProject",
              run: () => startScratchThread(scratchTargetEnvironmentId),
            },
    }),
    rowOrderKey("new-thread-in"),
    true,
  );
  // Root search suggestions copy these numbers; the picker renumbers its shown rows below.
  const projectJumpItems = new Map(
    enumerateCommandPaletteItems(
      openingOrderThreadItems.filter((item) => item.value !== NEW_THREAD_NO_PROJECT_VALUE),
    ).map((item) => [item.value, item] as const),
  );
  const projectThreadItems = openingOrderThreadItems.map(
    (item) => projectJumpItems.get(item.value) ?? item,
  );

  const {
    threadItems: allThreadItems,
    threadMessageItems,
    leadingMessageValue,
    now: searchNow,
    isSearchPending: isThreadSearchPending,
    isSearchFailed: isThreadSearchFailed,
  } = useCommandPaletteThreadItems({
    activeThread: activeThread ?? null,
    threadSearchQuery,
    hasInteractedWithResults:
      threadSearchQuery.length > 0 && interactedSearchQuery === threadSearchQuery,
  });
  // Recent means used recently: written in or opened, whichever is later. The
  // open thread would always lead that list, so it is left out.
  const activeThreadValue = activeThread
    ? `thread:${activeThread.environmentId}:${activeThread.id}`
    : null;
  const recentThreadItems = allThreadItems
    .filter((item) => item.value !== activeThreadValue)
    .toSorted(
      (left, right) =>
        (right.threadSearch ? threadRecentUse(right.threadSearch) : 0) -
        (left.threadSearch ? threadRecentUse(left.threadSearch) : 0),
    )
    .slice(0, RECENT_THREAD_LIMIT);

  const pushPaletteView = useStableCallback((view: CommandPaletteView): void => {
    viewGeneration.current += 1;
    browseNavigation.invalidate();
    setPendingBrowseItemValue(null);
    dispatchSearch({ type: "push", view });
    highlightClearedRef.current = true;
    setHighlightedItemValue(null);
  });

  const popView = useStableCallback((): void => {
    viewGeneration.current += 1;
    browseNavigation.invalidate();
    setPendingBrowseItemValue(null);
    cloneLookupGeneration.current += 1;
    setIsRemoteProjectLookingUp(false);
    setAddProjectCloneFlow(null);
    setNewProjectFlow(null);
    if (viewStack.length <= 1) {
      setAddProjectEnvironmentId(null);
    } else if (newProjectFlow?.sourcesEnvironmentId) {
      setAddProjectEnvironmentId(newProjectFlow.sourcesEnvironmentId);
    }
    dispatchSearch({ type: "back" });
    setHighlightedItemValue(null);
  });

  function handleQueryChange(nextQuery: string, source: EventTarget | null): void {
    browseNavigation.invalidate();
    setPendingBrowseItemValue(null);
    clearTypedHighlight();
    if (isRemoteProjectRepositoryStep && nextQuery !== query) {
      cloneLookupGeneration.current += 1;
      setIsRemoteProjectLookingUp(false);
    }
    const resolvedQuery = canBrowsePaths ? resolvePastedPath(query, nextQuery) : nextQuery;
    // A rewritten paste has no matching offsets, so its caret lands at the end.
    if (
      source instanceof HTMLInputElement &&
      resolvedQuery === nextQuery &&
      (canBrowsePaths && isFilesystemBrowseQuery(resolvedQuery, browseEnvironmentPlatform)) !==
        isBrowsing
    ) {
      remountSelectionRef.current = {
        value: resolvedQuery,
        start: source.selectionStart,
        end: source.selectionEnd,
        direction: source.selectionDirection,
      };
    }
    setQuery(resolvedQuery);
    if (nextQuery === "" && currentView?.initialQuery) {
      popView();
    }
  }

  const runBrowseNavigation = async (
    pendingItemValue: string | null,
    load: () => Promise<void>,
    commit: () => void,
  ): Promise<void> => {
    setPendingBrowseItemValue(pendingItemValue);
    await browseNavigation.run(load, () => {
      setPendingBrowseItemValue(null);
      commit();
    });
  };

  const startAddProjectBrowse = async (
    environmentId: EnvironmentId,
    pendingItemValue: string,
  ): Promise<void> => {
    const initialQuery = getAddProjectInitialQueryForEnvironment(environmentId);
    const initialBrowsePath = getBrowseDirectoryPath(initialQuery);
    const browseCwd = getBrowseCwdForEnvironment(environmentId);
    const view: CommandPaletteView = {
      addonIcon: <FolderPlusIcon className={ADDON_ICON_CLASS} />,
      groups: [],
      initialQuery,
    };

    await runBrowseNavigation(
      pendingItemValue,
      () =>
        initialBrowsePath.length > 0
          ? prefetchBrowsePath(initialBrowsePath, environmentId, browseCwd)
          : Promise.resolve(),
      () => {
        setAddProjectEnvironmentId(environmentId);
        setAddProjectCloneFlow(null);
        pushPaletteView(view);
      },
    );
  };

  const startAddProjectClone = (
    environmentId: EnvironmentId,
    source: AddProjectRemoteSource,
  ): void => {
    setAddProjectEnvironmentId(environmentId);
    setAddProjectCloneFlow({ step: "repository", environmentId, source });
    pushPaletteView({
      addonIcon: remoteProjectSourceIcon(source, ADDON_ICON_CLASS),
      groups: [],
      initialQuery: "",
    });
  };

  const newProjectsRootFor = (environmentId: EnvironmentId | null): string | null =>
    environments.find((environment) => environment.environmentId === environmentId)?.serverConfig
      ?.newProjectsRoot ?? null;

  const offeredProvidersFor = (environmentId: EnvironmentId | null) =>
    environments.find((environment) => environment.environmentId === environmentId)?.serverConfig
      ?.settings.offeredSourceControlProviders;

  const startNewProject = (
    environmentId: EnvironmentId,
    sourcesEnvironmentId: EnvironmentId | null,
  ): void => {
    setAddProjectEnvironmentId(environmentId);
    setAddProjectCloneFlow(null);
    setNewProjectFlow({ environmentId, sourcesEnvironmentId });
    setNewProjectPublishes(false);
    setNewProjectPublishKind(null);
    pushPaletteView({
      addonIcon: <FolderGit2Icon className={ADDON_ICON_CLASS} />,
      groups: [],
    });
  };

  const openSourceControlSettings = () => {
    setOpen(false);
    void navigate({ to: "/settings/source-control" });
  };

  const buildAddProjectSourceGroups = (
    environmentId: EnvironmentId,
    readinessBySource: AddProjectRemoteSourceReadiness,
  ): CommandPaletteView["groups"] => {
    const localFolderItemValue = `action:add-project:${environmentId}:local`;
    const sourceItems: Array<CommandPaletteActionItem | CommandPaletteSubmenuItem> = [
      {
        kind: "action",
        value: localFolderItemValue,
        searchTerms: ["local", "folder", "directory", "browse"],
        title: gt`Local folder`,
        description: gt`Browse a folder on disk`,
        icon: <FolderPlusIcon className={ITEM_ICON_CLASS} />,
        keepOpen: true,
        run: async () => {
          await startAddProjectBrowse(environmentId, localFolderItemValue);
        },
      },
    ];

    if (newProjectsRootFor(environmentId) !== null) {
      sourceItems.unshift({
        kind: "action",
        value: `action:add-project:${environmentId}:new`,
        searchTerms: ["new project", "create", "empty", "repository", "git init"],
        title: gt`New project`,
        description: gt`Start a new Git repository from a name`,
        icon: <FolderGit2Icon className={ITEM_ICON_CLASS} />,
        keepOpen: true,
        run: async () => {
          startNewProject(environmentId, environmentId);
        },
      });
    }

    const orderedSources: ReadonlyArray<AddProjectRemoteSource> = [
      "url",
      ...sortAddProjectProviderSources(readinessBySource, offeredProvidersFor(environmentId)),
    ];

    for (const source of orderedSources) {
      const label = addProjectRemoteSourceLabel(source, messages);
      const title = source === "url" ? gt`Git URL` : gt`${{ source: label }} repository`;
      const description =
        source === "url"
          ? gt`Clone from a remote URL`
          : gt`Clone ${{ source: label }} ${{ hint: addProjectRemoteSourcePathHint(source, messages) }}`;
      const readiness = readinessBySource(source);
      const disabledHint = readiness.hint;

      const titleTrailingContent = readiness.ready ? undefined : (
        <span className="ml-auto">
          <SharedTooltipTrigger
            render={
              <Button
                variant="warning-outline"
                size="micro"
                onClick={() => {
                  openSourceControlSettings();
                }}
              >
                <T>Setup Required</T>
              </Button>
            }
            label={
              disabledHint ??
              gt`Open Settings -> Source control & issues to configure this provider.`
            }
            side="left"
            align="end"
          />
        </span>
      );

      if (!readiness.ready) {
        sourceItems.push({
          kind: "action",
          value: `action:add-project:${environmentId}:${source}:not-ready`,
          searchTerms: ["clone", "remote", "repository", "repo", "git", label, "setup required"],
          title,
          description,
          disabled: true,
          icon: remoteProjectSourceIcon(source, ITEM_ICON_CLASS),
          ...(titleTrailingContent ? { titleTrailingContent } : {}),
          run: async () => {},
        });
        continue;
      }

      sourceItems.push({
        kind: "action",
        value: `action:add-project:${environmentId}:${source}`,
        searchTerms: ["clone", "remote", "repository", "repo", "git", label],
        title,
        description,
        icon: remoteProjectSourceIcon(source, ITEM_ICON_CLASS),
        ...(titleTrailingContent ? { titleTrailingContent } : {}),
        keepOpen: true,
        run: async () => {
          startAddProjectClone(environmentId, source);
        },
      });
    }

    return [{ value: `sources:${environmentId}`, label: gt`Sources`, items: sourceItems }];
  };

  const startAddProjectSourceSelection = (environmentId: EnvironmentId): void => {
    const environment = environments.find((candidate) => candidate.environmentId === environmentId);
    if (!canCreateProjectInEnvironment(environment?.connection.phase)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Environment unavailable`,
          description: environment
            ? gt`${{ environment: environment.label }} is not connected.`
            : gt`The selected environment is not connected.`,
        }),
      );
      return;
    }
    setAddProjectEnvironmentId(environmentId);
    setAddProjectCloneFlow(null);
    pushPaletteView({
      addonIcon: <FolderPlusIcon className={ADDON_ICON_CLASS} />,
      groups: buildAddProjectSourceGroups(
        environmentId,
        buildPaletteRemoteSourceReadiness(
          browseEnvironmentId === environmentId ? sourceControlDiscovery.data : null,
          messages,
        ),
      ),
    });
  };

  const buildEnvironmentItem = (
    option: AddProjectEnvironmentOption,
    value: string,
    run: (environmentId: EnvironmentId) => void,
  ): CommandPaletteActionItem => ({
    kind: "action",
    value,
    searchTerms: [option.label, option.environmentId, option.isPrimary ? "this device" : ""],
    title: option.label,
    description: option.isConnected
      ? option.isPrimary
        ? gt`This device`
        : option.environmentId
      : option.status,
    disabled: !option.isConnected,
    icon: <EnvironmentMachineIcon kind={option.machine} className={ITEM_ICON_CLASS} />,
    pin: {
      name: option.label,
      pinned: option.pinned === true,
      toggle: () => setEnvironmentPinned(option.environmentId, !option.pinned),
    },
    keepOpen: true,
    run: async () => {
      run(option.environmentId);
    },
  });
  const orderedAddProjectEnvironmentOptions = useOrderWhileOpen(
    addProjectEnvironmentOptions,
    (option) => option.environmentId,
    true,
  );
  const addProjectEnvironmentItems = orderedAddProjectEnvironmentOptions.map((option) =>
    buildEnvironmentItem(
      option,
      `action:add-project:environment:${option.environmentId}`,
      startAddProjectSourceSelection,
    ),
  );
  const newProjectEnvironmentOptions = orderedAddProjectEnvironmentOptions.filter(
    (option) => option.isConnected && newProjectsRootFor(option.environmentId) !== null,
  );

  const addProjectEnvironmentGroups = [
    {
      value: "environments",
      label: gt`Environments`,
      items: addProjectEnvironmentItems,
    },
  ];

  const openConnectionSettings = () => {
    setOpen(false);
    void navigate({ to: "/settings/connections" });
  };
  const addProjectEntry = resolveAddProjectEntry(
    addProjectEnvironmentOptions,
    defaultAddProjectEnvironmentId,
  );

  const openAddProjectFlow = () => {
    switch (addProjectEntry.kind) {
      case "connect-environment":
        openConnectionSettings();
        return;
      case "choose-environment":
        pushPaletteView({
          addonIcon: <FolderPlusIcon className={ADDON_ICON_CLASS} />,
          groups: addProjectEnvironmentGroups,
        });
        return;
      case "choose-source":
        startAddProjectSourceSelection(addProjectEntry.environmentId);
        return;
    }
  };

  // The view an "Add project" intent opens to follows the environments as they
  // connect, so it resolves here instead of being fixed when the palette opened.
  const addProjectEntryGroups = (): ReadonlyArray<CommandPaletteGroup> => {
    switch (addProjectEntry.kind) {
      case "connect-environment":
        return [
          {
            value: ADD_PROJECT_ENTRY_GROUP,
            label: "",
            items: [
              {
                kind: "action",
                value: "action:add-project:connect-environment",
                searchTerms: ["connect", "environment", "connection", "settings"],
                title: gt`Connect an environment`,
                description: gt`No connected environment can add a project`,
                icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
                keepOpen: true,
                run: async () => {
                  openConnectionSettings();
                },
              },
            ],
          },
        ];
      case "choose-environment":
        return addProjectEnvironmentGroups;
      case "choose-source":
        return buildAddProjectSourceGroups(
          addProjectEntry.environmentId,
          buildPaletteRemoteSourceReadiness(
            browseEnvironmentId === addProjectEntry.environmentId
              ? sourceControlDiscovery.data
              : null,
            messages,
          ),
        );
    }
  };

  const openNewProjectFlow = () => {
    const defaultOption = newProjectEnvironmentOptions.toSorted(
      compareAddProjectEnvironmentBaseOrder,
    )[0];
    if (defaultOption) startNewProject(defaultOption.environmentId, null);
  };

  const isBots = (
    project: Pick<(typeof projects)[number], "environmentId" | "workspaceRoot" | "isBots">,
  ) => isBotsProject(project, serverConfigs.get(project.environmentId)?.botsWorkspaceRoot ?? null);
  const codeProjects = projects.filter((project) => !isBots(project));

  const actionItems: Array<CommandPaletteActionItem | CommandPaletteSubmenuItem> = [];

  if (codeProjects.length > 0) {
    const activeProjectTitle =
      projectPickerEntries.find((entry) => entry.isPreferred)?.group.displayName ??
      (currentProject && !isBots(currentProject) ? currentProject.title : null);

    if (activeProjectTitle) {
      actionItems.push({
        kind: "action",
        value: "action:new-thread",
        searchTerms: ["new thread", "chat", "create", "draft"],
        title: (
          <T>
            New thread in{" "}
            <span className="font-semibold">
              <Var>{activeProjectTitle}</Var>
            </span>
          </T>
        ),
        searchTitle: gt`New thread in ${{ project: activeProjectTitle }}`,
        icon: <SquarePenIcon className={ITEM_ICON_CLASS} />,
        shortcutCommand: "chat.newLocal",
        run: async () => {
          await startNewThreadFromContext({
            activeDraftThread,
            activeThread: activeThread ?? undefined,
            defaultProjectRef,
            handleNewThread: (ref) => handleNewThread(readNewThreadProjectRef(ref)),
          });
        },
      });
    }

    actionItems.push({
      kind: "submenu",
      value: "action:new-thread-in",
      searchTerms: ["new thread", "project", "pick", "choose", "select"],
      title: gt`New thread in...`,
      icon: <SquarePenIcon className={ITEM_ICON_CLASS} />,
      addonIcon: <SquarePenIcon className={ADDON_ICON_CLASS} />,
      groups: [{ value: NEW_THREAD_IN_GROUP, label: gt`Projects`, items: projectThreadItems }],
    });
  }

  if (scratchTargetEnvironmentId !== null) {
    actionItems.push({
      kind: "action",
      value: "action:new-thread-without-project",
      searchTerms: ["new thread", "no project", "without project", "none", "chat"],
      title: gt`New thread without a project`,
      icon: <MessageSquareDashedIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand: "chat.newWithoutProject",
      run: () => startScratchThread(scratchTargetEnvironmentId),
    });
  }

  if (openDesktopLauncher !== null) {
    actionItems.push({
      kind: "action",
      value: "action:desktop-launcher",
      searchTerms: ["tandem", "ask", "desktop", "mac", "computer", "pill", "control", "voice"],
      title: gt`Ask Tandem`,
      description: gt`Opens the pill to type or talk to Tandem, an agent that uses your Mac`,
      icon: <MousePointerClickIcon className={ITEM_ICON_CLASS} />,
      run: async () => openDesktopLauncher(),
    });
  }

  if (useThreadForTandem !== null) {
    actionItems.push({
      kind: "action",
      value: "action:tandem-use-thread",
      searchTerms: ["tandem", "pill", "thread", "move", "switch", "reassign", "voice"],
      title: gt`Use this thread for Tandem`,
      description: gt`Sends what you type or say in the pill to this thread`,
      icon: <MousePointerClickIcon className={ITEM_ICON_CLASS} />,
      run: async () => useThreadForTandem(),
    });
  }

  if (tandemReportEnvironmentId !== null) {
    actionItems.push({
      kind: "action",
      value: "action:report-tandem-problem",
      searchTerms: ["tandem", "report", "problem", "bug", "issue", "broken", "slow", "feedback"],
      title: messages(PROBLEM_REPORT_COPY.tandemReportTitle),
      icon: <BugIcon className={ITEM_ICON_CLASS} />,
      run: async () => openTandemReportDialog(tandemReportEnvironmentId),
    });
  }

  if (triageEnvironmentId !== null && canTriage) {
    actionItems.push({
      kind: "action",
      value: "action:triage",
      searchTerms: ["triage", "bug", "issue", "report", "broken", "debug", "help", "support"],
      title: gt`Triage an issue`,
      description: gt`An agent investigates a T3 Code problem and helps file an issue`,
      icon: <BugIcon className={ITEM_ICON_CLASS} />,
      run: () => startTriage(triageEnvironmentId),
    });
  }

  const desktopBridge = window.desktopBridge;
  if (desktopBridge?.chooseCustomFrontend && desktopBridge.restoreBundledFrontend) {
    const { chooseCustomFrontend, restoreBundledFrontend } = desktopBridge;
    actionItems.push({
      kind: "submenu",
      value: "action:custom-frontend",
      searchTerms: ["custom frontend", "development server", "build folder", "fork", "bundled"],
      title: gt`Custom frontend`,
      icon: <AppWindowIcon className={ITEM_ICON_CLASS} />,
      addonIcon: <AppWindowIcon className={ADDON_ICON_CLASS} />,
      groups: [
        {
          value: "custom-frontend",
          label: gt`Custom frontend`,
          items: [
            {
              kind: "action",
              value: "action:use-custom-frontend",
              searchTerms: ["configure", "use", "choose", "development server", "build folder"],
              title: gt`Configure…`,
              icon: <AppWindowIcon className={ITEM_ICON_CLASS} />,
              run: () => chooseCustomFrontend(),
            },
            {
              kind: "action",
              value: "action:restore-bundled-frontend",
              searchTerms: ["restore", "bundled", "default", "reset"],
              title: gt`Restore bundled frontend`,
              disabled: !isRunningCustomFrontend(),
              icon: <RotateCcwIcon className={ITEM_ICON_CLASS} />,
              run: () => restoreBundledFrontend(),
            },
          ],
        },
      ],
    });
  }

  if (activeThreadKey !== null && supportsThreadFind) {
    actionItems.push({
      kind: "action",
      value: "find-current-thread",
      title: gt`Find in current thread`,
      searchTerms: ["find", "search", "messages", "plans"],
      icon: <TextSearchIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand: "chat.find",
      run: async () => {
        openThreadFind(activeThreadKey);
      },
    });
  }

  if (activeThreadPreviewOpen && previewBridge) {
    actionItems.push({
      kind: "action",
      value: "find-in-browser-page",
      title: gt`Find on page in browser`,
      searchTerms: ["find", "search", "browser", "preview", "page"],
      icon: <TextSearchIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand: "preview.find",
      shortcutContext: { previewFocus: true },
      run: async () => {
        dispatchPreviewAction("find");
      },
    });
  }

  if (portForwardItem) actionItems.push(portForwardItem);
  actionItems.push(...extensionCommandItems);

  const promptLinkTarget = paletteRouteTarget
    ? paletteRouteTarget.kind === "server"
      ? paletteRouteTarget.threadRef
      : paletteRouteTarget.draftId
    : null;
  const promptLinkProjectRef = activeThread ?? activeDraftThread;
  const promptLinkInput =
    promptLinkTarget === null
      ? null
      : {
          target: promptLinkTarget,
          project: projects.find(
            (project) =>
              project.environmentId === promptLinkProjectRef?.environmentId &&
              project.id === promptLinkProjectRef.projectId,
          ),
          threadModelSelection: activeThread?.modelSelection ?? null,
          threadStarted: threadHasStarted(activeThread),
        };
  const plainPromptLink = promptLinkInput
    ? composerPromptLink({ ...promptLinkInput, providers: [], withContext: false })
    : null;
  if (promptLinkInput !== null && plainPromptLink !== null) {
    actionItems.push({
      kind: "action",
      value: "action:copy-prompt-link",
      searchTerms: ["copy", "share", "prompt", "link"],
      title: gt`Copy prompt link`,
      icon: <LinkIcon className={ITEM_ICON_CLASS} />,
      run: () => copyPromptLink(plainPromptLink),
    });
    if (promptLinkRepositoryOf(promptLinkInput.project?.repositoryIdentity) !== null) {
      actionItems.push({
        kind: "action",
        value: "action:copy-prompt-link-with-context",
        searchTerms: ["copy", "share", "prompt", "link", "repository", "model"],
        title: gt`Copy prompt link with repo and model`,
        icon: <LinkIcon className={ITEM_ICON_CLASS} />,
        // Provider statuses change on every push, so the link reads them when picked.
        run: async () => {
          const contextLink = composerPromptLink({
            ...promptLinkInput,
            providers:
              (promptLinkProjectRef
                ? readEnvironmentProviders(promptLinkProjectRef.environmentId)
                : undefined) ?? [],
            withContext: true,
          });
          if (contextLink !== null) await copyPromptLink(contextLink);
        },
      });
    }
  }

  if (activeThreadReferenceCopyTarget !== null) {
    actionItems.push({
      kind: "action",
      value: "action:copy-thread-reference",
      searchTerms: [...activeThreadReferenceCopyTarget.paletteSearchTerms],
      title: activeThreadReferenceCopyTarget.paletteTitle,
      description: activeThreadReferenceCopyTarget.description,
      icon: <LinkIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand: "thread.copyReference",
      run: copyActiveThreadReference,
    });
  }

  if (
    activeThreadLinkCopyTarget !== null &&
    activeThreadLinkCopyTarget.value !== activeThreadReferenceCopyTarget?.value
  ) {
    const target = activeThreadLinkCopyTarget;
    actionItems.push({
      kind: "action",
      value: "action:copy-thread-link",
      searchTerms: [...target.paletteSearchTerms],
      title: target.paletteTitle,
      description: target.description,
      icon: <LinkIcon className={ITEM_ICON_CLASS} />,
      run: () => copyActiveReference(target, { notifySuccess: true }),
    });
  }

  if (
    activeThread !== null &&
    threadPullRequestLinkMode(activeThreadServerConfig?.environment.capabilities) !== "unsupported"
  ) {
    const threadRef = scopeThreadRef(activeThread.environmentId, activeThread.id);
    actionItems.push({
      kind: "action",
      value: "action:link-pull-request",
      searchTerms: ["link", "pull request", "pr", "merge request", "mr", "attach", "stack"],
      title: gt`Link pull request to thread`,
      icon: <PullRequestGlyph.link className={ITEM_ICON_CLASS} />,
      run: async () => {
        openLinkPullRequestDialog(threadRef);
      },
    });
    actionItems.push({
      kind: "action",
      value: "action:open-thread-pull-requests",
      searchTerms: ["pull requests", "merge requests", "issues", "linked", "stack", "prs", "mrs"],
      title: gt`Show linked items`,
      disabled:
        visibleThreadPullRequests(activeThread.pullRequests).length === 0 &&
        !activeThread.issues?.length,
      icon: <PullRequestGlyph.link className={ITEM_ICON_CLASS} />,
      run: async () => {
        useRightPanelStore.getState().open(threadRef, "pull-requests");
      },
    });
  }

  if (activeThread != null) {
    const threadRef = scopeThreadRef(activeThread.environmentId, activeThread.id);
    const hasSubagents =
      activeThread.pendingBackgroundTasks.some((task) => task.kind === "subagent") ||
      (activeThread.runningSubagentCount ?? 0) > 0 ||
      activeThreadHasSubagents;
    actionItems.push({
      kind: "action",
      value: "action:open-thread-subagents",
      searchTerms: ["subagents", "agents", "lineage", "delegated", "children", "panel"],
      title: gt`Show subagents`,
      disabled: !hasSubagents,
      icon: <BotIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        useRightPanelStore.getState().open(threadRef, "subagents");
      },
    });
  }

  if (activeThread != null && activeThreadServerConfig?.settings.studioEnabled === true) {
    const threadRef = scopeThreadRef(activeThread.environmentId, activeThread.id);
    const icon = <PaletteIcon className={ITEM_ICON_CLASS} />;
    actionItems.push({
      kind: "action",
      value: "action:open-studio",
      searchTerms: ["studio", "craft", "design", "image", "vector", "video", "audio", "edit"],
      title: gt`Open Studio`,
      icon,
      shortcutCommand: "studio.open",
      run: async () => openStudioForThread(threadRef),
    });
    for (const app of STUDIO_APPS) {
      actionItems.push({
        kind: "action",
        value: `action:open-studio-${app.id}`,
        searchTerms: ["studio", "craft", app.name, app.summary],
        title: gt`Open ${{ app: app.name }} in Studio`,
        icon,
        run: async () => openStudioForThread(threadRef, app.id),
      });
    }
    const sharing = studioSharePaletteEntries(threadRef);
    const { scope: studioScope } = sharing;
    const runSharing = (entry: StudioSharePaletteEntry) => async () => {
      if (studioScope !== null) runStudioSharePaletteEntry(threadRef, studioScope, entry);
    };
    const shareItems = sharing.entries.flatMap((entry) =>
      entry.kind === "share"
        ? [
            {
              kind: "action" as const,
              value: `action:share-studio-tab:${entry.target.threadId}`,
              searchTerms: ["share", "thread", entry.title],
              title: entry.title,
              icon,
              run: runSharing(entry),
            },
          ]
        : [],
    );
    if (shareItems.length > 0) {
      actionItems.push({
        kind: "submenu",
        value: "action:share-studio-tab",
        searchTerms: ["studio", "share", "thread", "craft"],
        title: gt`Share Studio tab with thread…`,
        icon,
        addonIcon: <PaletteIcon className={ADDON_ICON_CLASS} />,
        groups: [{ value: "share-studio-tab", label: gt`Threads`, items: shareItems }],
      });
    }
    for (const entry of sharing.entries) {
      if (entry.kind === "share") continue;
      actionItems.push({
        kind: "action",
        value:
          entry.kind === "stop"
            ? `action:stop-sharing-studio-tab:${entry.target.threadId}`
            : "action:leave-shared-studio-tab",
        searchTerms: ["studio", "stop sharing", "unshare", "share"],
        title:
          entry.kind === "stop"
            ? gt`Stop sharing Studio tab with ${{ thread: entry.title }}`
            : gt`Stop sharing ${{ thread: entry.ownerTitle }}'s Studio tab with this thread`,
        icon,
        run: runSharing(entry),
      });
    }
  }

  if (activeThread !== null) {
    const thread = activeThread;
    actionItems.push({
      kind: "action",
      value: "action:restart-agent-session",
      searchTerms: ["restart", "reset", "reload", "agent", "session", "skills", "plugins", "mcp"],
      title: gt`Restart agent session`,
      icon: <RotateCcwIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        const { environmentId } = thread;
        if (thread.runtime !== null) {
          const stopped = await stopThreadSession({
            environmentId,
            input: { threadId: thread.id },
          });
          if (stopped._tag === "Failure") throw squashAtomCommandFailure(stopped);
        }
        toastManager.add({
          type: "success",
          title: gt`Agent session will restart`,
          description: gt`Your next message restarts the agent. This conversation is kept.`,
        });
        const project = projectByKey.get(`${environmentId}:${thread.projectId}`);
        if (!project) return;
        const refreshed = await refreshProviders({
          environmentId,
          input: {
            instanceId: thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId,
            cwd: thread.worktreePath ?? project.workspaceRoot,
            fresh: true,
          },
        });
        if (refreshed._tag === "Failure") throw squashAtomCommandFailure(refreshed);
      },
    });
  }

  actionItems.push(...currentThreadActionItems);

  actionItems.push({
    kind: "action",
    value: "action:open-file-picker",
    searchTerms: ["go to file", "open file", "file picker", "find file", "quick open"],
    title: gt`Go to file`,
    icon: <FileSearchIcon className={ITEM_ICON_CLASS} />,
    keepOpen: true,
    shortcutCommand: "filePicker.toggle",
    run: async () => {
      openChildSearch("files", { query, linkedThreadSearch });
    },
  });

  actionItems.push({
    kind: "action",
    value: "action:search-project-contents",
    searchTerms: ["search project", "find in files", "grep", "content search", "text search"],
    title: gt`Search project contents`,
    icon: <TextSearchIcon className={ITEM_ICON_CLASS} />,
    keepOpen: true,
    shortcutCommand: "projectSearch.toggle",
    run: async () => {
      openChildSearch("content", { query, linkedThreadSearch });
    },
  });

  if (newProjectEnvironmentOptions.length > 0) {
    actionItems.push({
      kind: "action",
      value: "action:new-project",
      searchTerms: ["new project", "create project", "empty", "repository", "repo", "git init"],
      title: gt`New project`,
      icon: <FolderGit2Icon className={ITEM_ICON_CLASS} />,
      keepOpen: true,
      run: async () => {
        openNewProjectFlow();
      },
    });
  }

  const addProjectAction: CommandPaletteActionItem = {
    kind: "action",
    value: "action:add-project",
    searchTerms: [
      "add project",
      "folder",
      "directory",
      "browse",
      "clone",
      "remote",
      "repository",
      "repo",
      "git",
      ...sourceControlClients.definitions.flatMap((definition) =>
        definition.pickerLabel
          .toLowerCase()
          .split(/[^a-z0-9]+/u)
          .filter(Boolean),
      ),
      "url",
      "environment",
    ],
    title: gt`Add project`,
    icon: <FolderPlusIcon className={ITEM_ICON_CLASS} />,
    keepOpen: true,
    run: async () => {
      openAddProjectFlow();
    },
  };
  actionItems.push(addProjectAction);

  if (wslAddProjectEnvironmentOption) {
    actionItems.push({
      kind: "action",
      value: "action:add-project:wsl-folder",
      searchTerms: ["add project", "open", "wsl", "linux", "folder", "directory"],
      title: gt`Open WSL folder`,
      description: wslAddProjectEnvironmentOption.label,
      icon: <FolderPlusIcon className={ITEM_ICON_CLASS} />,
      keepOpen: true,
      run: async () => {
        await startAddProjectBrowse(
          wslAddProjectEnvironmentOption.environmentId,
          "action:add-project:wsl-folder",
        );
      },
    });
  }

  actionItems.push(changeThemeItem);
  actionItems.push(changeAppearanceItem);

  actionItems.push(themeEditorItem);

  actionItems.push({
    kind: "action",
    value: "action:toggle-boring-sidebar",
    title: boringSidebarEnabled ? gt`Turn off boring sidebar` : gt`Turn on boring sidebar`,
    searchTerms: [
      "toggle boring sidebar",
      "group by project",
      "project folders",
      gt`Boring sidebar (group by project)`,
    ],
    icon: <FolderIcon className={ITEM_ICON_CLASS} />,
    run: () => updateClientSettings({ boringSidebarEnabled: !boringSidebarEnabled }),
  });

  if (environments.some((environment) => environment.serverConfig !== null)) {
    actionItems.push({
      kind: "action",
      value: "action:pull-requests",
      splitTarget: { kind: "utility", page: "pull-requests" },
      searchTerms: [
        ...new Set(
          sourceControlClients.definitions.flatMap((definition) => {
            const shortLabel = definition.changeRequest.shortLabel.toLowerCase();
            return [
              definition.changeRequest.plural,
              `${shortLabel}s`,
              shortLabel,
              ...definition.label.toLowerCase().split(/[^a-z0-9]+/u),
            ].filter(Boolean);
          }),
        ),
        "review",
        "merge",
        "branch",
      ],
      title: gt`Open pull requests`,
      icon: <PullRequestGlyph.pullRequest className={ITEM_ICON_CLASS} />,
      run: async () => {
        await navigate({ to: "/pull-requests", search: readPullRequestListPreferences() });
      },
    });
  }

  if (
    environments.some(
      (environment) => environment.serverConfig?.environment.capabilities.issues === true,
    )
  ) {
    actionItems.push({
      kind: "action",
      value: "action:issues",
      splitTarget: { kind: "utility", page: "issues" },
      searchTerms: ["issues", "issue", "bugs", "tracker", "github", "triage"],
      title: gt`Open issues`,
      icon: <IssueGlyph.issue className={ITEM_ICON_CLASS} />,
      run: async () => {
        await navigate({ to: "/issues", search: readIssueListPreferences() });
      },
    });
  }

  actionItems.push({
    kind: "action",
    value: "action:use-in-another-app",
    searchTerms: [
      "mcp",
      "connector",
      "another app",
      "poke",
      "claude",
      "chatgpt",
      "grok",
      "muse",
      "instinct",
      "openclaw",
      "hermes",
    ],
    title: gt`Use T3 Code in another app (MCP)`,
    icon: <PlugIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      openUseInAnotherApp(
        currentProjectEnvironmentId ??
          (paletteRouteTarget?.kind === "server"
            ? paletteRouteTarget.threadRef.environmentId
            : null),
      );
    },
  });

  if (workflowsReachable) {
    actionItems.push({
      kind: "action",
      value: "action:workflows",
      splitTarget: { kind: "utility", page: "workflows" },
      searchTerms: ["workflows", "workflow", "runs", "automation", "definitions", "schedule"],
      title: gt`Open workflows`,
      icon: <WorkflowIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await navigate({ to: "/workflows" });
      },
    });
  }

  actionItems.push({
    kind: "action",
    value: "action:all-threads",
    searchTerms: ["all threads", "needs you", "waiting", "working", "failed", "status", "overview"],
    title: gt`All threads`,
    icon: <ListIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      syncSidebarModeForSection("code");
      await navigate({ to: "/all-threads" });
    },
  });
  actionItems.push({
    kind: "action",
    value: "action:open-code",
    searchTerms: [
      "agents",
      "threads",
      "open threads",
      "code",
      "chat",
      "projects",
      "workspace",
      "sidebar",
      "open code",
    ],
    title: gt`Sidebar: Show Threads`,
    icon: <Code2Icon className={ITEM_ICON_CLASS} />,
    shortcutCommand: "code.open",
    run: async () => {
      activateSidebarMode("code", { openSidebar: true });
    },
  });
  // Messaging is always on: without a relay its page says how to connect.
  actionItems.push({
    kind: "action",
    value: "action:team-relay",
    searchTerms: [
      "ping",
      "open ping",
      "messaging",
      "comms",
      "team",
      "relay",
      "chat",
      "channels",
      "messages",
      "dm",
      "shared threads",
      "sidebar",
      "open messaging",
    ],
    title: gt`Sidebar: Show Ping`,
    icon: <MessagesSquareIcon className={ITEM_ICON_CLASS} />,
    shortcutCommand: "teamRelay.open",
    run: async () => {
      activateSidebarMode("messaging", { openSidebar: true });
    },
  });
  const pingConfig = teamRelayEnvId ? serverConfigs.get(teamRelayEnvId) : null;
  const pingShortcutsOn = isPingFeatureOn(pingConfig, "shortcuts");
  if (pingShortcutsOn || isPingFeatureOn(pingConfig, "sidebar")) {
    actionItems.push({
      kind: "action",
      value: "action:ping-unreads",
      searchTerms: ["ping", "jump to unreads", "unread", "messages", "all unreads"],
      title: gt`Ping: Jump to Unreads`,
      icon: <InboxIcon className={ITEM_ICON_CLASS} />,
      ...(pingShortcutsOn ? { shortcutCommand: "messaging.unreads" as const } : {}),
      run: async () => jumpToPing("unread", pingConfig, { navigate }),
    });
  }
  actionItems.push({
    kind: "action",
    value: "action:open-bots",
    searchTerms: ["bots", "bot", "routines", "skills", "agents", "sidebar", "open bots"],
    title: gt`Sidebar: Show Bots`,
    icon: <BotIcon className={ITEM_ICON_CLASS} />,
    shortcutCommand: "bots.open",
    run: async () => {
      activateSidebarMode("bots", { openSidebar: true });
    },
  });
  if (botsEnabledEnvironmentIds.length > 0) {
    actionItems.push({
      kind: "action",
      value: "action:new-bot",
      splitTarget: { kind: "bot-new" },
      searchTerms: ["new bot", "create bot", "bot"],
      title: gt`New bot`,
      icon: <BotIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand: "bots.new",
      run: async () => {
        syncSidebarModeForSection("bots");
        await navigate({ to: "/bots/new" });
      },
    });
  }
  actionItems.push(...pingItems);
  const pingJumps = [
    {
      id: "activity",
      title: gt`Jump to Activity`,
      icon: <BellIcon className={ITEM_ICON_CLASS} />,
    },
    {
      id: "threads",
      title: gt`Jump to Threads`,
      icon: <MessageSquareTextIcon className={ITEM_ICON_CLASS} />,
    },
  ] as const;
  for (const { id, title, icon } of pingJumps) {
    if (!pingShortcutsOn && !isPingFeatureOn(pingConfig, id)) continue;
    actionItems.push({
      kind: "action",
      value: `action:ping-${id}`,
      searchTerms: ["ping", "messaging", id],
      title,
      icon,
      ...(pingShortcutsOn ? { shortcutCommand: `messaging.${id}` as const } : {}),
      run: async () => jumpToPing(PING_JUMP_COMMANDS[`messaging.${id}`], pingConfig, { navigate }),
    });
  }
  for (const view of pingViewsOn(pingConfig).views) {
    const title =
      view.id === "later"
        ? gt`Jump to Later`
        : view.id === "drafts"
          ? gt`Jump to Drafts & sent`
          : view.id === "directory"
            ? messages(view.label)
            : null;
    if (!title) continue;
    actionItems.push({
      kind: "action",
      value: "action:ping-" + view.id,
      searchTerms: ["ping", "messaging", view.id],
      title,
      icon: <view.icon className={ITEM_ICON_CLASS} />,
      run: async () => {
        syncSidebarModeForSection("messaging");
        await navigate({ to: view.to });
      },
    });
  }
  if (commsTabs.includes("bots")) {
    actionItems.push({
      kind: "action",
      value: "action:comms-bots",
      splitTarget: { kind: "bot-org", tab: "bots" },
      searchTerms: ["org", "team", "bots", "bot", "directory", "approve", "approvals", "comms"],
      title: gt`Open org team bots`,
      icon: <BotIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        syncSidebarModeForSection("bots");
        await navigate({ to: "/bots/org" });
      },
    });
  }
  if (commsTabs.includes("people")) {
    actionItems.push({
      kind: "action",
      value: "action:comms-people",
      ...(teamRelayEnvId
        ? {
            splitTarget: {
              kind: "messaging-manage",
              environmentId: teamRelayEnvId,
              tab: "people",
            } as const,
          }
        : {}),
      searchTerms: [
        "ping",
        "messaging",
        "messages",
        "comms",
        "people",
        "roles",
        "invite",
        "groups",
        "members",
        "relay",
      ],
      title: gt`Open Ping people`,
      icon: <UsersIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        syncSidebarModeForSection("messaging");
        await navigate({ to: "/ping/people" });
      },
    });
  }
  if (commsTabs.includes("org")) {
    actionItems.push({
      kind: "action",
      value: "action:comms-org",
      ...(teamRelayEnvId
        ? {
            splitTarget: {
              kind: "messaging-manage",
              environmentId: teamRelayEnvId,
              tab: "org",
            } as const,
          }
        : {}),
      searchTerms: [
        "ping",
        "messaging",
        "messages",
        "comms",
        "org",
        "admin",
        "settings",
        "confidential",
        "full access",
        "retention",
      ],
      title: gt`Open Ping org admin`,
      icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        syncSidebarModeForSection("messaging");
        await navigate({ to: "/ping/org" });
      },
    });
  }
  if (commsTabs.includes("compliance")) {
    actionItems.push({
      kind: "action",
      value: "action:comms-compliance",
      ...(teamRelayEnvId
        ? {
            splitTarget: {
              kind: "messaging-manage",
              environmentId: teamRelayEnvId,
              tab: "compliance",
            } as const,
          }
        : {}),
      searchTerms: [
        "ping",
        "messaging",
        "messages",
        "comms",
        "compliance",
        "legal hold",
        "ediscovery",
        "search",
        "export",
      ],
      title: gt`Open Ping compliance`,
      icon: <ShieldIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        syncSidebarModeForSection("messaging");
        await navigate({ to: "/ping/compliance" });
      },
    });
  }

  actionItems.push({
    kind: "action",
    value: "action:usage",
    splitTarget: { kind: "utility", page: "usage" },
    searchTerms: ["usage", "use", "tokens", "cost", "spend", "limits", "stats", "analytics"],
    title: gt`Open usage`,
    icon: <ChartNoAxesColumnIcon className={ITEM_ICON_CLASS} />,
    shortcutCommand: "usage.open",
    run: async () => {
      await navigate({ to: "/usage" });
    },
  });

  actionItems.push({
    kind: "action",
    value: "action:wrapped",
    searchTerms: ["wrapped", "year", "recap", "review", "2026", "stats", "share"],
    title: gt`Open Wrapped 2026`,
    icon: <GiftIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      await navigate({ to: "/wrapped" });
    },
  });

  for (const direction of [1, -1] as const) {
    const title =
      direction === 1 ? gt`Focus Next Workspace Area` : gt`Focus Previous Workspace Area`;
    actionItems.push({
      kind: "action",
      value: `action:workspace-focus:${direction}`,
      title,
      searchTerms: [title, "accessibility", "navigation", "focus", "F6"],
      icon: <MonitorIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand: direction === 1 ? "workspace.focusNext" : "workspace.focusPrevious",
      run: async () => {
        queueWorkspaceFocusFromPalette(direction);
      },
    });
  }

  actionItems.push({
    kind: "action",
    value: "action:settings",
    splitTarget: { kind: "settings", section: "general" },
    searchTerms: ["settings", "preferences", "configuration", "keybindings"],
    title: gt`Open settings`,
    icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      await navigate({ to: "/settings" });
    },
  });

  // Every group, so an archived project's thread still opens its own settings.
  const currentProjectGroup =
    (contextualProjectRef
      ? projectGroups.find((group) =>
          group.memberProjectRefs.some(
            (ref) =>
              ref.environmentId === contextualProjectRef.environmentId &&
              ref.projectId === contextualProjectRef.projectId,
          ),
        )
      : null) ?? null;
  if (currentProjectGroup && canPinProjectGroup(currentProjectGroup)) {
    actionItems.push({
      kind: "action",
      value: "action:project-pin",
      searchTerms: ["pin", "unpin", "project", "favorite"],
      title: currentProjectGroup.pinned ? gt`Unpin project` : gt`Pin project`,
      description: currentProjectGroup.displayName,
      icon: currentProjectGroup.pinned ? (
        <PinOffIcon className={ITEM_ICON_CLASS} />
      ) : (
        <PinIcon className={ITEM_ICON_CLASS} />
      ),
      run: async () => toggleProjectGroupPin(currentProjectGroup),
    });
  }
  const contextualProjectGroup = currentProjectGroup ?? projectGroups[0] ?? null;
  if (contextualProjectGroup) {
    actionItems.push({
      kind: "action",
      value: "action:project-settings",
      searchTerms: [
        "project",
        "settings",
        "name",
        "icon",
        "scripts",
        "model",
        "workspace",
        "grouping",
        "checkout",
        "remove",
        "t3.json",
      ],
      title: gt`Project settings`,
      description: contextualProjectGroup.displayName,
      icon: <FolderIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await navigate({
          to: "/projects/$projectKey",
          params: { projectKey: contextualProjectGroup.projectKey },
        });
      },
    });
  }

  const splitPickerGroups = (): CommandPaletteGroup[] => {
    const shownKeys = new Set<string>();
    for (const pane of flattenSplitPanes(splitColumns)) {
      const target = paneCurrentTarget(pane);
      if (target !== null) shownKeys.add(paneTargetKey(target));
    }
    const items: CommandPaletteActionItem[] = [];
    const pushTarget = (
      target: PaneTarget,
      title: string,
      description: string,
      terms: string[],
    ) => {
      const key = paneTargetKey(target);
      if (shownKeys.has(key)) return;
      items.push({
        kind: "action",
        value: `split-pick:${key}`,
        splitTarget: target,
        title,
        searchTitle: title,
        description,
        searchTerms: [title, description, ...terms],
        icon: <PaneTargetIcon target={target} />,
        run: async () => {
          openTargetBeside(target, { title });
        },
      });
    };

    for (const thread of filterSearchableThreads(readVisibleThreadShells())
      .filter(
        (candidate) =>
          !isBotThreadId(candidate.id) &&
          candidate.archivedAt === null &&
          candidate.deletedAt == null &&
          isSplitPaneThread(candidate),
      )
      .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 30)) {
      const projectTitle =
        projectByKey.get(`${thread.environmentId}:${thread.projectId}`)?.title ?? gt`Threads`;
      pushTarget(
        { kind: "thread", environmentId: thread.environmentId, threadId: thread.id },
        thread.title,
        projectTitle,
        ["thread", "threads", "code"],
      );
    }
    if (teamRelayEnvId !== null) {
      if (commsTabs.includes("people")) {
        pushTarget(
          { kind: "messaging-manage", environmentId: teamRelayEnvId, tab: "people" },
          gt`People`,
          gt`Manage`,
          ["ping", "messaging", "messages", "people"],
        );
      }
      if (commsTabs.includes("org")) {
        pushTarget(
          { kind: "messaging-manage", environmentId: teamRelayEnvId, tab: "org" },
          gt`Org & migration`,
          gt`Manage`,
          ["ping", "messaging", "messages", "org"],
        );
      }
      if (commsTabs.includes("compliance")) {
        pushTarget(
          { kind: "messaging-manage", environmentId: teamRelayEnvId, tab: "compliance" },
          gt`Compliance`,
          gt`Manage`,
          ["ping", "messaging", "messages", "compliance"],
        );
      }
    }
    if (commsTabs.includes("bots")) {
      pushTarget({ kind: "bot-org", tab: "bots" }, gt`Org team bots`, gt`Bots`, ["bots", "org"]);
    }
    pushTarget({ kind: "settings", section: "general" }, gt`Settings`, gt`App`, ["settings"]);
    pushTarget({ kind: "utility", page: "pull-requests" }, gt`Pull requests`, gt`Utility`, [
      "pull requests",
      "prs",
    ]);
    pushTarget({ kind: "utility", page: "issues" }, gt`Issues`, gt`Utility`, ["issues"]);
    pushTarget({ kind: "utility", page: "usage" }, gt`Usage`, gt`Utility`, ["usage"]);
    return [{ value: SPLIT_PICKER_GROUP, label: gt`Open in split view`, items }];
  };

  if (canOpenTargetInSplit()) {
    actionItems.push({
      kind: "submenu",
      value: "action:split-open-picker",
      searchTerms: ["split", "pane", "beside", "open", "side by side"],
      title: gt`Split: Open item beside…`,
      icon: <Columns2Icon className={ITEM_ICON_CLASS} />,
      addonIcon: <Columns2Icon className={ADDON_ICON_CLASS} />,
      shortcutCommand: "split.openPicker",
      disabled: splitTotalPanes >= MAX_TOTAL_PANES,
      groups: splitPickerGroups(),
    });
  }

  if (splitActive) {
    const allPanes = flattenSplitPanes(splitColumns);
    const primaryPaneId = allPanes[0]?.id ?? null;
    const cyclePaneFocus = (step: 1 | -1) => {
      const panes = flattenSplitPanes(useSplitViewStore.getState().columns);
      if (panes.length <= 1) return;
      const currentIdx = panes.findIndex(
        (pane) => pane.id === useSplitViewStore.getState().focusedPaneId,
      );
      const nextIdx = ((currentIdx === -1 ? 0 : currentIdx) + step + panes.length) % panes.length;
      const target = panes[nextIdx];
      if (target) useSplitViewStore.getState().focusPane(target.id, { announce: true });
    };

    actionItems.push(
      {
        kind: "action",
        value: "action:split-focus-next",
        searchTerms: ["split", "pane", "focus", "next"],
        title: gt`Split: Focus next pane`,
        icon: <ArrowRightIcon className={ITEM_ICON_CLASS} />,
        run: async () => cyclePaneFocus(1),
      },
      {
        kind: "action",
        value: "action:split-focus-previous",
        searchTerms: ["split", "pane", "focus", "previous", "prev"],
        title: gt`Split: Focus previous pane`,
        icon: <ArrowLeftIcon className={ITEM_ICON_CLASS} />,
        run: async () => cyclePaneFocus(-1),
      },
      {
        kind: "action",
        value: "action:split-focus-left",
        searchTerms: ["split", "pane", "focus", "left"],
        title: gt`Split: Focus pane left`,
        icon: <ArrowLeftIcon className={ITEM_ICON_CLASS} />,
        shortcutCommand: "split.focusLeft",
        run: async () => {
          useSplitViewStore.getState().focusDirection("left");
        },
      },
      {
        kind: "action",
        value: "action:split-focus-right",
        searchTerms: ["split", "pane", "focus", "right"],
        title: gt`Split: Focus pane right`,
        icon: <ArrowRightIcon className={ITEM_ICON_CLASS} />,
        shortcutCommand: "split.focusRight",
        run: async () => {
          useSplitViewStore.getState().focusDirection("right");
        },
      },
      {
        kind: "action",
        value: "action:split-focus-up",
        searchTerms: ["split", "pane", "focus", "up", "above"],
        title: gt`Split: Focus pane above`,
        icon: <ArrowUpIcon className={ITEM_ICON_CLASS} />,
        shortcutCommand: "split.focusUp",
        run: async () => {
          useSplitViewStore.getState().focusDirection("up");
        },
      },
      {
        kind: "action",
        value: "action:split-focus-down",
        searchTerms: ["split", "pane", "focus", "down", "below"],
        title: gt`Split: Focus pane below`,
        icon: <ArrowDownIcon className={ITEM_ICON_CLASS} />,
        shortcutCommand: "split.focusDown",
        run: async () => {
          useSplitViewStore.getState().focusDirection("down");
        },
      },
      {
        kind: "action",
        value: "action:split-move-left",
        searchTerms: ["split", "pane", "move", "swap", "left"],
        title: gt`Split: Move pane left`,
        icon: <ArrowLeftIcon className={ITEM_ICON_CLASS} />,
        shortcutCommand: "split.moveLeft",
        run: async () => {
          useSplitViewStore.getState().shiftFocusedPane("left");
        },
      },
      {
        kind: "action",
        value: "action:split-move-right",
        searchTerms: ["split", "pane", "move", "swap", "right"],
        title: gt`Split: Move pane right`,
        icon: <ArrowRightIcon className={ITEM_ICON_CLASS} />,
        shortcutCommand: "split.moveRight",
        run: async () => {
          useSplitViewStore.getState().shiftFocusedPane("right");
        },
      },
      {
        kind: "action",
        value: "action:split-swap-primary",
        searchTerms: ["split", "pane", "swap", "primary", "main"],
        title: gt`Split: Swap with primary`,
        icon: <ArrowLeftRightIcon className={ITEM_ICON_CLASS} />,
        disabled: primaryPaneId === null || splitFocusedPaneId === primaryPaneId,
        run: async () => {
          const state = useSplitViewStore.getState();
          state.swapWithPrimary(state.focusedPaneId);
        },
      },
      {
        kind: "action",
        value: "action:split-toggle-maximize",
        searchTerms: ["split", "pane", "maximize", "restore", "zoom", "expand"],
        title: gt`Split: Toggle maximize`,
        icon: <Maximize2Icon className={ITEM_ICON_CLASS} />,
        shortcutCommand: "split.toggleMaximize",
        run: async () => {
          useSplitViewStore.getState().toggleMaximize();
        },
      },
      {
        kind: "action",
        value: "action:split-balance",
        searchTerms: ["split", "pane", "balance", "reset", "equal", "sizes"],
        title: gt`Split: Balance pane sizes`,
        icon: <SlidersHorizontalIcon className={ITEM_ICON_CLASS} />,
        shortcutCommand: "split.balance",
        run: async () => {
          useSplitViewStore.getState().balanceAll();
        },
      },
      {
        kind: "action",
        value: "action:split-close-focused",
        searchTerms: ["split", "pane", "close", "focused"],
        title: gt`Split: Close focused pane`,
        icon: <XIcon className={ITEM_ICON_CLASS} />,
        shortcutCommand: "split.closePane",
        run: async () => {
          const state = useSplitViewStore.getState();
          state.closePane(state.focusedPaneId);
        },
      },
      {
        kind: "action",
        value: "action:split-close-others",
        searchTerms: ["split", "pane", "close", "other", "panes", "single"],
        title: gt`Split: Close other panes`,
        icon: <XIcon className={ITEM_ICON_CLASS} />,
        run: async () => {
          const state = useSplitViewStore.getState();
          state.closeOtherPanes(state.focusedPaneId);
        },
      },
    );
  }

  const rootGroups = buildRootGroups({ actionItems, recentThreadItems }, messages);
  const sourceSelectionViewValue =
    addProjectEnvironmentId === null ? null : `sources:${addProjectEnvironmentId}`;
  const activeGroups =
    addProjectEnvironmentId !== null &&
    currentView !== null &&
    currentView.groups[0]?.value === sourceSelectionViewValue
      ? buildAddProjectSourceGroups(
          addProjectEnvironmentId,
          buildPaletteRemoteSourceReadiness(sourceControlDiscovery.data, messages),
        )
      : currentView?.groups[0]?.value === ADD_PROJECT_ENTRY_GROUP
        ? addProjectEntryGroups()
        : currentView?.groups[0]?.value === "environments"
          ? addProjectEnvironmentGroups
          : currentView?.groups[0]?.value === NEW_THREAD_IN_GROUP
            ? [
                {
                  value: NEW_THREAD_IN_GROUP,
                  label: gt`Projects`,
                  // Every project archived and no "No project" home leaves only adding one.
                  items: projectThreadItems.length > 0 ? projectThreadItems : [addProjectAction],
                },
              ]
            : currentView?.groups[0]?.value.startsWith(PORT_FORWARD_GROUP_PREFIX) && portForwardItem
              ? portForwardItem.groups
              : currentView?.groups[0]?.value === "themes"
                ? changeThemeItem.groups
                : currentView?.groups[0]?.value === "appearance"
                  ? changeAppearanceItem.groups
                  : currentView?.groups[0]?.value === SPLIT_PICKER_GROUP
                    ? splitPickerGroups()
                    : (currentView?.groups ?? rootGroups);

  const isLinkedThreadSearch =
    linkedThreadSearch?.linkedThreads !== undefined && deferredQuery === linkedThreadSearch.query;
  const searchedGroups = filterCommandPaletteGroups(
    {
      activeGroups,
      query: deferredQuery,
      isInSubmenu: currentView !== null,
      ...(deferredQuery.trim().length > 0
        ? {
            allOptions: {
              rootGroups,
              nestedItems: buildNestedSearchItems(actionItems, deferredQuery),
            },
          }
        : {}),
      projectSearchItems: projectSearchItems,
      settingsSearchItems,
      threadSearchItems:
        isLinkedThreadSearch && linkedThreadSearch?.linkedThreads
          ? buildLinkedThreadActionItems(
              {
                ...linkedThreadSearch.linkedThreads,
                threads: visibleLinkedThreads(
                  linkedThreadSearch.linkedThreads.threads,
                  linkedThreadSearch.linkedThreads.environmentId,
                  linkedThreadRefs,
                  hiddenKeys,
                  hidingAnywhere,
                ),
                query: linkedThreadSearch.query,
                icon: <MessageSquareIcon className={ITEM_ICON_CLASS} />,
                runThread: async (thread) => {
                  syncSidebarModeForSection("code");
                  await navigate({
                    to: "/$environmentId/$threadId",
                    params: buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.id)),
                  });
                },
              },
              messages,
            )
          : allThreadItems,
      threadMessageItems: isLinkedThreadSearch ? [] : threadMessageItems,
      leadingMessageValue,
      now: searchNow,
    },
    messages,
  );
  // Jump shortcuts number the project rows as shown, so a pin cannot move a number to another row.
  const filteredGroups = searchedGroups.map((group) => {
    if (group.value !== NEW_THREAD_IN_GROUP) return group;
    const jumpItems = new Map(
      enumerateCommandPaletteItems(
        group.items.filter(
          (item): item is CommandPaletteActionItem =>
            item.kind === "action" &&
            item.value !== NEW_THREAD_NO_PROJECT_VALUE &&
            item.value !== addProjectAction.value,
        ),
      ).map((item) => [item.value, item] as const),
    );
    return { ...group, items: group.items.map((item) => jumpItems.get(item.value) ?? item) };
  });

  function captureProjectViewCurrent(): () => boolean {
    const palette = useCommandPaletteStore.getState();
    const view = viewGeneration.current;
    return () => useCommandPaletteStore.getState() === palette && viewGeneration.current === view;
  }

  function captureProjectViewClose(): () => void {
    const isCurrent = captureProjectViewCurrent();
    return () => {
      if (isCurrent()) setOpen(false);
    };
  }

  type AddProjectInput = {
    readonly environmentId: EnvironmentId;
    readonly rawCwd: string;
    readonly platform: string;
    readonly currentProjectCwd: string | null;
  };
  type AddProjectSubmission = {
    readonly isCurrentView: () => boolean;
    claimOpen: () => void;
  };
  // Submitting a folder whose add is still pending reuses that add; a second create
  // would fail on the claimed folder and supersede the add that succeeds.
  const addProjectSubmission = useRef<AddProjectSubmission | null>(null);
  const pendingAddProjects = useRef(new Map<string, AddProjectSubmission>());
  const handleAddProjectForEnvironment = async (
    input: AddProjectInput,
    closeProjectView = captureProjectViewClose(),
  ) => {
    // The trimmed path would name the folder's sibling and open or create the wrong project.
    if (
      hasUnrepresentableProjectPathWhitespace(input.rawCwd, input.platform, input.currentProjectCwd)
    ) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Failed to add project`,
          description: messages(projectPathWhitespaceMessage),
        }),
      );
      return;
    }

    const key = `${input.environmentId}\0${resolveProjectPathForDispatch(
      input.rawCwd,
      input.currentProjectCwd,
      input.platform,
    )}`;
    const pending = pendingAddProjects.current.get(key);
    if (pending?.isCurrentView()) {
      addProjectSubmission.current = pending;
      pending.claimOpen();
      return;
    }
    const submission: AddProjectSubmission = {
      isCurrentView: captureProjectViewCurrent(),
      claimOpen: () => {},
    };
    pendingAddProjects.current.set(key, submission);
    addProjectSubmission.current = submission;
    const isLatest = () => addProjectSubmission.current === submission;
    try {
      await addProjectForEnvironment(
        input,
        () => {
          if (isLatest()) closeProjectView();
        },
        (claimOpen) => {
          submission.claimOpen = claimOpen;
        },
      );
    } finally {
      if (pendingAddProjects.current.get(key) === submission) {
        pendingAddProjects.current.delete(key);
      }
      if (isLatest()) addProjectSubmission.current = null;
    }
  };
  const addProjectForEnvironment = async (
    input: AddProjectInput,
    closeProjectView: () => void,
    onProjectOpen: (claim: () => void) => void,
  ) => {
    const environment = environments.find(
      (candidate) => candidate.environmentId === input.environmentId,
    );
    if (!canCreateProjectInEnvironment(environment?.connection.phase)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Environment unavailable`,
          description: environment
            ? gt`${{ environment: environment.label }} is not connected.`
            : gt`The selected environment is not connected.`,
        }),
      );
      return;
    }
    const rawCwd = input.rawCwd;

    if (isUnsupportedWindowsProjectPath(rawCwd.trim(), input.platform)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Failed to add project`,
          description: gt`Windows-style paths are only supported on Windows.`,
        }),
      );
      return;
    }

    if (isExplicitRelativeProjectPath(rawCwd.trim()) && !input.currentProjectCwd) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Failed to add project`,
          description: gt`Relative paths require an active project.`,
        }),
      );
      return;
    }

    const cwd = resolveProjectPathForDispatch(rawCwd, input.currentProjectCwd, input.platform);
    if (cwd.length === 0) return;

    const existing = findProjectByPath(
      projects.filter((project) => project.environmentId === input.environmentId),
      cwd,
    );
    if (existing) {
      // Adding an archived project's folder again brings the project back.
      if (existing.archivedAt != null) {
        void updateProject({
          environmentId: existing.environmentId,
          input: { projectId: existing.id, archived: false },
        }).then((result) =>
          reportProjectFailure(gt`Failed to unarchive project`, result, messages),
        );
      }
      if (await moveDraftToAddedProject(existing, router.latestLocation.pathname)) {
        closeProjectView();
        return;
      }
      const latestThread = getLatestThreadForProject(
        filterSearchableThreads(readVisibleThreadShells()).filter(
          (thread) => !isBotThreadId(thread.id) && thread.environmentId === existing.environmentId,
        ),
        existing.id,
        clientSettings.sidebarThreadSortOrder,
      );
      if (latestThread && latestThread.settledOverride !== "settled") {
        await navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(
            scopeThreadRef(latestThread.environmentId, latestThread.id),
          ),
        });
      } else {
        const navigationResult = await settlePromise(() =>
          openProjectNewThread(scopeProjectRef(existing.environmentId, existing.id)),
        );
        if (navigationResult._tag === "Failure") {
          const error = squashAtomCommandFailure(navigationResult);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt`Failed to open project`,
              description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
            }),
          );
          return;
        }
      }
      closeProjectView();
      return;
    }

    if (!readEnvironmentScope(input.environmentId, AuthOrchestrationOperateScope)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Cannot add project`,
          description: gt`This connection cannot add projects.`,
        }),
      );
      return;
    }
    using projectOpen = captureProjectOpen();
    onProjectOpen(projectOpen.claim);
    const projectId = newProjectId();
    const createResult = await createProject({
      environmentId: input.environmentId,
      input: {
        projectId,
        title: inferProjectTitleFromPath(cwd),
        workspaceRoot: cwd,
        createWorkspaceRootIfMissing: true,
        defaultModelSelection: null,
      },
    });
    if (createResult._tag === "Failure") {
      if (!isAtomCommandInterrupted(createResult)) {
        const error = squashAtomCommandFailure(createResult);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Failed to add project`,
            description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
          }),
        );
      }
      return;
    }

    const navigationResult = await settlePromise(() =>
      openAddedProject(
        scopeProjectRef(input.environmentId, projectId),
        createResult.value,
        projectOpen,
      ),
    );
    if (navigationResult._tag === "Failure") {
      const error = squashAtomCommandFailure(navigationResult);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Failed to add project`,
          description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
        }),
      );
      return;
    }
    closeProjectView();
  };

  const submitBrowseFolder = async (rawCwd: string, closeProjectView?: () => void) => {
    if (!browseEnvironmentId) return;
    if (workspaceFolder !== null) {
      if (workspaceFolderSubmitting.current || !rawCwd.trim()) return;
      const path = resolveProjectPathForDispatch(
        rawCwd,
        currentProjectCwdForBrowse,
        browseEnvironmentPlatform,
      );
      if (path.length === 0) return;
      if (
        hasUnrepresentableProjectPathWhitespace(
          rawCwd,
          browseEnvironmentPlatform,
          currentProjectCwdForBrowse,
        )
      ) {
        setWorkspaceFolderError(messages(projectPathWhitespaceMessage));
        return;
      }
      const close = closeProjectView ?? captureProjectViewClose();
      const isCurrent = captureProjectViewCurrent();
      workspaceFolderSubmitting.current = true;
      setWorkspaceFolderPending(true);
      setWorkspaceFolderError(null);
      const result = await moveWorkspace({
        environmentId: workspaceFolder.thread.environmentId,
        input: {
          threadId: workspaceFolder.thread.threadId,
          target: { type: workspaceFolder.mode, path },
        },
      });
      workspaceFolderSubmitting.current = false;
      setWorkspaceFolderPending(false);
      if (result._tag === "Failure") {
        const message =
          thrownErrorMessage(squashAtomCommandFailure(result), messages) ??
          gt`Could not change the workspace.`;
        if (isCurrent()) {
          setWorkspaceFolderError(message);
        } else {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt`Could not change the workspace.`,
              description: message,
            }),
          );
        }
        return;
      }
      toastManager.add({
        type: "success",
        title:
          workspaceFolder.mode === "project-directory"
            ? gt`Project folder updated`
            : gt`Thread workspace updated`,
      });
      close();
      return;
    }
    await handleAddProjectForEnvironment(
      {
        environmentId: browseEnvironmentId,
        rawCwd,
        platform: browseEnvironmentPlatform,
        currentProjectCwd: currentProjectCwdForBrowse,
      },
      closeProjectView,
    );
  };

  const newProjectPublishTargets =
    newProjectFlow === null
      ? []
      : getNewProjectPublishTargets(
          sourceControlDiscovery.data ?? null,
          offeredProvidersFor(newProjectFlow.environmentId),
        );
  const newProjectPublishTarget = getNewProjectPublishTarget(
    newProjectPublishTargets,
    newProjectPublishKind,
  );
  const newProjectName = query.trim();
  const canSubmitNewProject =
    newProjectFlow !== null &&
    newProjectName.length > 0 &&
    !isCreatingNewProject &&
    canCreateProjectInEnvironment(browseEnvironment?.connection.phase);

  async function submitNewProject(): Promise<void> {
    if (newProjectFlow === null || !canSubmitNewProject || newProjectSubmittingRef.current) {
      return;
    }
    const closeProjectView = captureProjectViewClose();
    using projectOpen = captureProjectOpen();
    newProjectSubmittingRef.current = true;
    setIsCreatingNewProject(true);
    const created = await settlePromise(() =>
      createNewProject(
        {
          environmentId: newProjectFlow.environmentId,
          name: newProjectName,
          publishTo: newProjectPublishes ? newProjectPublishTarget : null,
        },
        (projectRef, project) => openSyncedProject(projectRef, project, projectOpen),
      ),
    );
    newProjectSubmittingRef.current = false;
    setIsCreatingNewProject(false);
    if (created._tag === "Failure") throw squashAtomCommandFailure(created);
    if (created.value) closeProjectView();
  }

  function getDefaultCloneDestination(
    environmentId: EnvironmentId,
    remoteUrl: string,
    repository?: string,
  ): string {
    const environment = environments.find((candidate) => candidate.environmentId === environmentId);
    return getCloneDestinationPath(
      getAddProjectInitialQueryForEnvironment(environmentId),
      getCloneDirectoryPath(
        remoteUrl,
        environment?.serverConfig?.settings.ghqCloneLayout === true,
        repository,
      ),
    );
  }

  async function submitAddProjectCloneFlow(destinationPathInput?: string): Promise<void> {
    if (!addProjectCloneFlow) {
      return;
    }
    if (!canCreateProjectInEnvironment(browseEnvironment?.connection.phase)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Environment unavailable`,
          description: browseEnvironment
            ? gt`${{ environment: browseEnvironment.label }} is not connected.`
            : gt`The selected environment is not connected.`,
        }),
      );
      return;
    }

    if (addProjectCloneFlow.step === "repository") {
      const rawRepository = query.trim();
      if (rawRepository.length === 0 || isRemoteProjectLookingUp) {
        return;
      }

      const incompleteOwnerMessage = githubIncompleteOwnerRepositoryMessage(
        addProjectCloneFlow.source,
        rawRepository,
        messages,
      );
      if (incompleteOwnerMessage) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Repository name incomplete`,
            description: incompleteOwnerMessage,
          }),
        );
        return;
      }

      const provider = addProjectRemoteSourceProvider(addProjectCloneFlow.source);
      if (!provider) {
        const remoteUrl = normalizePastedCloneUrl(rawRepository, {
          discovery: sourceControlDiscovery.data,
          settings: browseEnvironment?.serverConfig?.settings,
          projects,
        });
        const destinationPath = getDefaultCloneDestination(
          addProjectCloneFlow.environmentId,
          remoteUrl,
        );
        setAddProjectCloneFlow({
          step: "confirm",
          environmentId: addProjectCloneFlow.environmentId,
          source: addProjectCloneFlow.source,
          repositoryInput: rawRepository,
          repository: null,
          remoteUrl,
        });
        setHighlightedItemValue(null);
        setQuery(destinationPath);
        setBrowseGeneration((generation) => generation + 1);
        return;
      }

      setIsRemoteProjectLookingUp(true);
      const lookupGeneration = ++cloneLookupGeneration.current;
      const lookupResult = await lookupRepository({
        environmentId: addProjectCloneFlow.environmentId,
        input: {
          provider,
          repository: rawRepository,
        },
      });
      if (lookupGeneration !== cloneLookupGeneration.current) return;
      setIsRemoteProjectLookingUp(false);
      if (lookupResult._tag === "Failure") {
        if (!isAtomCommandInterrupted(lookupResult)) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt`Repository lookup failed`,
              description: errorMessage(squashAtomCommandFailure(lookupResult), messages),
            }),
          );
        }
        return;
      }
      const repository = lookupResult.value;
      const remoteUrl = getDefaultCloneUrl(repository);
      const destinationPath = getDefaultCloneDestination(
        addProjectCloneFlow.environmentId,
        remoteUrl,
        repository.nameWithOwner,
      );
      setAddProjectCloneFlow({
        step: "confirm",
        environmentId: addProjectCloneFlow.environmentId,
        source: addProjectCloneFlow.source,
        repositoryInput: rawRepository,
        repository,
        remoteUrl,
      });
      setHighlightedItemValue(null);
      setQuery(destinationPath);
      setBrowseGeneration((generation) => generation + 1);
      return;
    }

    const destinationInput = destinationPathInput ?? query;
    const rawDestination = destinationInput.trim();
    if (
      !readEnvironmentScope(addProjectCloneFlow.environmentId, AuthSourceControlWriteScope) ||
      !readEnvironmentScope(addProjectCloneFlow.environmentId, AuthOrchestrationOperateScope)
    ) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Clone unavailable`,
          description: gt`This connection needs permission to write source control and add projects.`,
        }),
      );
      return;
    }
    if (rawDestination.length === 0 || isRemoteProjectCloning) return;

    if (isUnsupportedWindowsProjectPath(rawDestination, browseEnvironmentPlatform)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Clone failed`,
          description: gt`Windows-style paths are only supported on Windows.`,
        }),
      );
      return;
    }

    if (isExplicitRelativeProjectPath(rawDestination) && !currentProjectCwdForBrowse) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Clone failed`,
          description: gt`Relative paths require an active project.`,
        }),
      );
      return;
    }

    if (
      hasUnrepresentableProjectPathWhitespace(
        destinationInput,
        browseEnvironmentPlatform,
        currentProjectCwdForBrowse,
      )
    ) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Clone failed`,
          description: messages(projectPathWhitespaceMessage),
        }),
      );
      return;
    }

    const destinationPath = resolveProjectPathForDispatch(
      rawDestination,
      currentProjectCwdForBrowse,
      browseEnvironmentPlatform,
    );
    if (destinationPath.length === 0) {
      return;
    }

    const paletteAtStart = useCommandPaletteStore.getState();
    const flowGeneration = cloneLookupGeneration.current;
    using projectOpen = captureProjectOpen();
    setIsRemoteProjectCloning(true);
    const startResult = await startProjectClone({
      environmentId: addProjectCloneFlow.environmentId,
      input: {
        projectId: newProjectId(),
        title: inferProjectTitleFromPath(destinationPath),
        createdAt: new Date().toISOString(),
        remoteUrl: addProjectCloneFlow.remoteUrl,
        destinationPath,
      },
    });
    setIsRemoteProjectCloning(false);
    if (startResult._tag === "Failure") {
      if (!isAtomCommandInterrupted(startResult)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Clone failed`,
            description: errorMessage(squashAtomCommandFailure(startResult), messages),
          }),
        );
      }
      return;
    }
    void suggestAppAccessForRemote(
      addProjectCloneFlow.environmentId,
      addProjectCloneFlow.remoteUrl,
    );
    const palette = useCommandPaletteStore.getState();
    if (
      palette.session !== paletteAtStart.session ||
      (palette.open &&
        (palette !== paletteAtStart || cloneLookupGeneration.current !== flowGeneration))
    ) {
      return;
    }
    if (palette.open) setOpen(false);
    const projectRef = scopeProjectRef(
      addProjectCloneFlow.environmentId,
      startResult.value.projectId,
    );
    const project = await waitForProject(
      projectRef,
      addProjectDraftId === null ? 3_000 : 6_000,
    ).catch(() => null);
    const paletteAfterSync = useCommandPaletteStore.getState();
    if (paletteAfterSync.open || paletteAfterSync.session !== paletteAtStart.session) return;
    const navigationResult = await settlePromise(() =>
      openSyncedProject(projectRef, project, projectOpen),
    );
    if (navigationResult._tag === "Failure") {
      const error = squashAtomCommandFailure(navigationResult);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Failed to open project`,
          description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
        }),
      );
    }
  }

  const browseTo = async (name: string): Promise<void> => {
    const nextQuery = pinnedCloneDirectoryName
      ? getCloneDestinationBrowsePath({
          browseDirectoryPath: browsePath.directoryPath,
          selectedDirectoryName: name,
          cloneDirectoryName: pinnedCloneDirectoryName,
          caseSensitive: !isWindowsPlatform(browseEnvironmentPlatform),
        })
      : appendBrowsePathSegment(browsePath.directoryPath, name);
    const entry = visibleBrowseEntries.find((candidate) => candidate.name === name);
    await runBrowseNavigation(
      entry ? `browse:${entry.fullPath}` : null,
      () => prefetchBrowsePath(getBrowseDirectoryPath(nextQuery)),
      () => {
        setHighlightedItemValue(null);
        setQuery(nextQuery);
        setBrowseGeneration((generation) => generation + 1);
      },
    );
  };

  const browseUp = async (): Promise<void> => {
    const parentPath = browsePath.parentPath;
    if (parentPath === null) {
      return;
    }

    const nextQuery = getCloneDestinationPath(parentPath, pinnedCloneDirectoryName);
    await runBrowseNavigation(
      "browse:up",
      () => prefetchBrowsePath(parentPath),
      () => {
        setHighlightedItemValue(null);
        setQuery(nextQuery);
        setBrowseGeneration((generation) => generation + 1);
      },
    );
  };

  const resolvedAddProjectPath = hasTrailingPathSeparator(query)
    ? (browseResult?.parentPath ?? query.trim())
    : (exactBrowseEntry?.fullPath ?? query.trim());

  const canBrowseUp = !relativePathNeedsActiveProject && browsePath.canBrowseUp;

  const browseGroups = buildBrowseGroups(
    {
      browseEntries: visibleBrowseEntries,
      browseQuery: query,
      canBrowseUp,
      upIcon: <CornerLeftUpIcon className={ITEM_ICON_CLASS} />,
      directoryIcon: <FolderIcon className={ITEM_ICON_CLASS} />,
      browseUp,
      browseTo,
    },
    messages,
  );
  const cloneDestinationBrowseGroups = browseGroups.map((group) =>
    group.value === "directories" ? { ...group, label: gt`Select where to clone` } : group,
  );

  const newProjectsRoot = newProjectFlow ? newProjectsRootFor(newProjectFlow.environmentId) : null;
  const newProjectPathPreview =
    newProjectsRoot === null ? null : getNewProjectPathPreview(newProjectsRoot, newProjectName);
  const newProjectPublishToggleValue = "new-project:publish";
  const showExistingProjectSources = (environmentId: EnvironmentId) => {
    const sourcesEnvironmentId = newProjectFlow?.sourcesEnvironmentId ?? null;
    if (sourcesEnvironmentId === environmentId) {
      popView();
      return;
    }
    if (sourcesEnvironmentId !== null) {
      dispatchSearch({ type: "back" });
    }
    popView();
    startAddProjectSourceSelection(environmentId);
  };
  const switchNewProjectEnvironment = (environmentId: EnvironmentId) => {
    setNewProjectFlow((flow) => (flow === null ? flow : { ...flow, environmentId }));
    setAddProjectEnvironmentId(environmentId);
  };
  const selectedNewProjectEnvironment =
    newProjectFlow === null
      ? undefined
      : newProjectEnvironmentOptions.find(
          (option) => option.environmentId === newProjectFlow.environmentId,
        );
  const showNewProjectMachines =
    newProjectFlow !== null &&
    (newProjectEnvironmentOptions.length > 1 ||
      (selectedNewProjectEnvironment === undefined && newProjectEnvironmentOptions.length > 0));
  const newProjectEnvironmentLabel = showNewProjectMachines
    ? (selectedNewProjectEnvironment?.label ??
      environmentLabelById.get(newProjectFlow.environmentId) ??
      null)
    : null;
  const newProjectMachineGroup: CommandPaletteView["groups"][number] | null =
    !showNewProjectMachines || newProjectFlow === null
      ? null
      : {
          value: "new-project-machines",
          label: gt`Environments`,
          items: newProjectEnvironmentOptions.map((option) => ({
            ...buildEnvironmentItem(
              option,
              `new-project:environment:${option.environmentId}`,
              switchNewProjectEnvironment,
            ),
            ...(isCreatingNewProject ? { disabled: true } : {}),
            ...(option.environmentId === newProjectFlow.environmentId
              ? {
                  titleTrailingContent: (
                    <CheckIcon className="ms-auto size-4 shrink-0 text-muted-foreground/70" />
                  ),
                }
              : {}),
          })),
        };
  const newProjectExistingGroup: CommandPaletteView["groups"][number] | null =
    newProjectFlow === null
      ? null
      : {
          value: "new-project-existing",
          label: "",
          items: [
            {
              kind: "action",
              value: "new-project:existing",
              searchTerms: [],
              title: gt`Add existing project`,
              description: gt`Open a folder or clone a repository`,
              icon: <FolderPlusIcon className={ITEM_ICON_CLASS} />,
              titleTrailingContent: (
                <ChevronRightIcon className="-me-0.5 ms-auto size-4 shrink-0 text-muted-foreground/70" />
              ),
              keepOpen: true,
              run: async () => {
                showExistingProjectSources(newProjectFlow.environmentId);
              },
            },
          ],
        };
  const newProjectOptionGroups: CommandPaletteView["groups"] =
    newProjectPublishTarget === null || newProjectPathPreview === null
      ? []
      : [
          {
            value: "new-project-options",
            label: gt`Options`,
            items: [
              {
                kind: "action",
                value: newProjectPublishToggleValue,
                searchTerms: [],
                title:
                  newProjectPublishTargets.length > 1
                    ? gt`Create private repository`
                    : gt`Create private repository on ${{ host: sourceControlProviderName(newProjectPublishTarget.definition.kind) }}`,
                description:
                  newProjectName.length > 0
                    ? getNewProjectRepository(newProjectPublishTarget, newProjectPathPreview)
                    : (newProjectPublishTarget.owner ??
                      gt`Your ${{ host: sourceControlProviderName(newProjectPublishTarget.definition.kind) }} account`),
                icon: sourceControlHostIcon(newProjectPublishTarget.definition, ITEM_ICON_CLASS),
                titleTrailingContent: (
                  <span className="ms-auto flex items-center gap-2">
                    {newProjectPublishTargets.length > 1 ? (
                      <NewProjectPublishHostPicker
                        disabled={isCreatingNewProject}
                        targets={newProjectPublishTargets}
                        value={newProjectPublishTarget.definition.kind}
                        onValueChange={setNewProjectPublishKind}
                      />
                    ) : null}
                    <span className="pointer-events-none flex">
                      <Checkbox checked={newProjectPublishes} tabIndex={-1} aria-hidden />
                    </span>
                  </span>
                ),
                ...(isCreatingNewProject ? { disabled: true } : {}),
                keepOpen: true,
                checked: newProjectPublishes,
                run: async () => {
                  setNewProjectPublishes((publishes) => !publishes);
                },
              },
            ],
          },
        ];

  let displayedGroups: CommandPaletteView["groups"] = filteredGroups;
  if (newProjectFlow !== null) {
    displayedGroups = [
      ...(newProjectMachineGroup ? [newProjectMachineGroup] : []),
      ...newProjectOptionGroups,
      ...(newProjectExistingGroup ? [newProjectExistingGroup] : []),
    ];
  } else if (addProjectCloneFlow?.step === "repository") {
    displayedGroups = [];
  } else if (addProjectCloneFlow?.step === "confirm") {
    displayedGroups = relativePathNeedsActiveProject ? [] : cloneDestinationBrowseGroups;
  } else if (isBrowsing || workspaceFolder !== null) {
    displayedGroups = isBrowsing && !relativePathNeedsActiveProject ? browseGroups : [];
  }
  const resultRows = buildCommandPaletteRows(displayedGroups);
  const autoHighlightsFirstRow =
    !isBrowsing && !isRemoteProjectCloneFlow && newProjectFlow === null;
  // TruCode shows the first row highlighted until the user moves the highlight.
  const autoHighlightValue = autoHighlightsFirstRow ? (resultRows.itemValues[0] ?? null) : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts a chunk import for the row TruCode shows highlighted first; Base UI never reports that row, and hovering it reports nothing
  useEffect(() => {
    if (autoHighlightValue === "action:open-thread-pull-requests") {
      preloadThreadPullRequestsPanel();
    }
  }, [autoHighlightValue]);
  // Stable, so Enter and numbered shortcuts read the new rows after their flushSync.
  const findActiveItem = useStableCallback((highlightedItemValue: string | null) =>
    findHighlightedCommandPaletteItem(
      displayedGroups,
      highlightedItemValue ?? (autoHighlightsFirstRow ? (resultRows.itemValues[0] ?? null) : null),
    ),
  );

  const findShortcutItem = useStableCallback((command: string | null | undefined) =>
    displayedGroups
      // A setting row only shows its keybinding; pressing those keys never opens the setting.
      .flatMap((group) => (group.value === "settings-search" ? [] : group.items))
      .find((item) => item.shortcutCommand === command),
  );

  const inputPlaceholder =
    workspaceFolder !== null
      ? gt`Choose a workspace folder`
      : newProjectFlow !== null
        ? gt`Project name`
        : (remoteProjectInputPlaceholder(addProjectCloneFlow, messages) ??
          getCommandPaletteInputPlaceholder(paletteMode, messages));
  const isSubmenu = paletteMode === "submenu" || paletteMode === "submenu-browse";
  const handleSubmenuEscape = useStableCallback((): boolean => {
    if (!isSubmenu) return false;
    popView();
    return true;
  });
  useImperativeHandle(props.submenuEscapeRef, () => handleSubmenuEscape, [handleSubmenuEscape]);
  // Subscribe only to what the input and footer show, so an ordinary move renders just its rows.
  const hasHighlightedBrowseItem = useStore(
    highlight,
    ({ value }) => value?.startsWith("browse:") ?? false,
  );
  const canWriteSourceControl = useEnvironmentScope(
    addProjectCloneFlow?.environmentId ?? null,
    AuthSourceControlWriteScope,
  );
  const canCreateClonedProject = useEnvironmentScope(
    addProjectCloneFlow?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const canCloneProject = canWriteSourceControl && canCreateClonedProject;
  const isCloneDestinationStep = addProjectCloneFlow?.step === "confirm";
  const canSubmitBrowsePath =
    isBrowsing &&
    !relativePathNeedsActiveProject &&
    canCreateProject &&
    (workspaceFolder === null || (!workspaceFolderPending && query.trim().length > 0)) &&
    (!isCloneDestinationStep || canCloneProject) &&
    canCreateProjectInEnvironment(browseEnvironment?.connection.phase);
  const willCreateProjectPath =
    workspaceFolder === null &&
    canSubmitBrowsePath &&
    !isBrowsePending &&
    browseAccessError === null &&
    query.trim().length > 0 &&
    !hasHighlightedBrowseItem &&
    (hasTrailingPathSeparator(query) ? !browseResult : exactBrowseEntry === null);
  const useMetaForMod = isMacPlatform(navigator.platform);
  const submitModifierLabel = useMetaForMod ? "\u2318" : "Ctrl";
  const submitActionLabel =
    workspaceFolder !== null
      ? gt`Use folder`
      : isCloneDestinationStep
        ? willCreateProjectPath
          ? gt`Create & Clone`
          : gt`Clone`
        : willCreateProjectPath
          ? gt`Create & Add`
          : gt`Add`;
  const addShortcutLabel = hasHighlightedBrowseItem ? `${submitModifierLabel} Enter` : "Enter";
  const hasHighlightedNewProjectItem = useStore(
    highlight,
    ({ value }) => newProjectFlow !== null && value !== null,
  );
  const isPublishToggleHighlighted = useStore(
    highlight,
    ({ value }) => newProjectFlow !== null && value === newProjectPublishToggleValue,
  );
  const createShortcutLabel = hasHighlightedNewProjectItem
    ? `${submitModifierLabel} Enter`
    : "Enter";
  const remoteProjectButtonLabel = addProjectCloneFlow
    ? addProjectCloneFlow.source === "url"
      ? gt`Continue`
      : gt`Lookup`
    : null;
  const isRemoteProjectPending = isRemoteProjectLookingUp || isRemoteProjectCloning;
  const canSubmitRemoteProjectFlow =
    addProjectCloneFlow?.step === "repository" &&
    query.trim().length > 0 &&
    canCreateProjectInEnvironment(browseEnvironment?.connection.phase) &&
    !isRemoteProjectPending;
  const fileManagerName = getLocalFileManagerName(navigator.platform, messages);
  // The native WSL picker can strip the distro name when it converts a UNC path.
  const workspaceCanUseFileManager =
    browseEnvironmentIsDesktopLocal &&
    !(isWindowsPlatform(navigator.platform) && browseEnvironmentPlatform === "Linux") &&
    (browseEnvironmentId === primaryEnvironmentId || browseDesktopInstanceId !== null);
  const canOpenProjectFromFileManager =
    isBrowsing &&
    browseEnvironmentId !== null &&
    (workspaceFolder === null
      ? browseEnvironmentId === primaryEnvironmentId ||
        (browseEnvironmentIsDesktopLocal && browseDesktopInstanceId !== null)
      : workspaceCanUseFileManager) &&
    typeof window !== "undefined" &&
    window.desktopBridge !== undefined;
  const fileManagerInitialPath = (() => {
    if (!canOpenProjectFromFileManager) {
      return undefined;
    }

    const trimmedQuery = query.trim();
    if (trimmedQuery.length === 0) {
      return undefined;
    }

    const initialPath = hasTrailingPathSeparator(query)
      ? (browseResult?.parentPath ?? trimmedQuery)
      : browseDirectoryPath || trimmedQuery;

    const resolvedPath = resolveProjectPathForDispatch(
      initialPath,
      currentProjectCwdForBrowse,
      browseEnvironmentPlatform,
    );
    return resolvedPath.length > 0 ? resolvedPath : undefined;
  })();

  function isPrimaryModifierPressed(event: KeyboardEvent<HTMLInputElement>): boolean {
    return useMetaForMod ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    const highlightedItemValue = highlight.getState().value;
    const composing = event.nativeEvent.isComposing || event.keyCode === 229;
    if (event.key === "Enter" && (event.repeat || composing)) {
      // Confirming an IME candidate must not submit a path or select a row, and a held Enter must
      // not accept the next step, such as the proposed clone destination.
      if (!composing) event.preventDefault();
      (event as typeof event & { preventBaseUIHandler?: () => void }).preventBaseUIHandler?.();
      return;
    }

    const command = resolveShortcutCommand(event, keybindings, {
      platform: navigator.platform,
      context: { modelPickerOpen: false, editableFocus: true },
    });
    if (command === "thread.pin") {
      const highlightedItem = findActiveItem(highlightedItemValue);
      if (highlightedItem?.kind === "action" && highlightedItem.pin) {
        event.preventDefault();
        event.stopPropagation();
        highlightedItem.pin.toggle();
        return;
      }
    }
    // Global new-thread handlers ignore shortcuts while the palette is open.
    const isJump = threadJumpIndexFromCommand(command ?? "") !== null;
    const isNewThread =
      !event.nativeEvent.isComposing &&
      event.keyCode !== 229 &&
      (command === "chat.new" ||
        command === "chat.newLocal" ||
        command === "chat.newWithoutProject");
    if (isJump && deferredQuery !== query) flushSync(() => setEnteredSearch(searchState));
    const matchingItem = isJump || isNewThread ? findShortcutItem(command) : undefined;
    if (isJump || matchingItem) {
      (event as typeof event & { preventBaseUIHandler?: () => void }).preventBaseUIHandler?.();
      event.preventDefault();
      event.stopPropagation();
      if (matchingItem) {
        executeItem(matchingItem);
      }
      return;
    }
    if (command === "thread.copyReference") {
      event.preventDefault();
      event.stopPropagation();
      if (activeThreadReferenceCopyTarget === null) return;
      setOpen(false);
      void copyActiveThreadReference();
      return;
    }
    // ChatView ignores shortcuts while the palette is open, so intercept find here.
    if (command === "chat.find" && activeThreadKey !== null && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      if (supportsThreadFind) openThreadFind(activeThreadKey);
      else
        toastManager.add({
          id: "thread-find-unavailable",
          title: gt`Thread search is unavailable on this server.`,
          description: gt`Update the server to enable it.`,
        });
      return;
    }

    if (addProjectCloneFlow?.step === "repository" && event.key === "Enter") {
      event.preventDefault();
      void submitAddProjectCloneFlow();
      return;
    }

    if (
      newProjectFlow !== null &&
      event.key === "Enter" &&
      (!hasHighlightedNewProjectItem || isPrimaryModifierPressed(event)) &&
      // Enter that confirms an IME composition is part of typing the name.
      !event.nativeEvent.isComposing &&
      event.keyCode !== 229
    ) {
      // Base UI would otherwise also click the highlighted row.
      (event as typeof event & { preventBaseUIHandler?: () => void }).preventBaseUIHandler?.();
      event.preventDefault();
      void submitNewProject();
      return;
    }

    const shouldSubmitBrowsePath =
      canSubmitBrowsePath &&
      event.key === "Enter" &&
      (!hasHighlightedBrowseItem || isPrimaryModifierPressed(event));

    if (shouldSubmitBrowsePath) {
      event.preventDefault();
      if (isCloneDestinationStep) {
        void submitAddProjectCloneFlow(resolvedAddProjectPath);
      } else {
        void submitBrowseFolder(resolvedAddProjectPath);
      }
      return;
    }

    if (
      event.key === "Enter" &&
      event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.nativeEvent.isComposing &&
      event.keyCode !== 229
    ) {
      const firstSplitItemValue = autoHighlightsFirstRow ? resultRows.itemValues[0] : undefined;
      const highlightedItem = findHighlightedCommandPaletteItem(
        displayedGroups,
        highlightedItemValue ?? firstSplitItemValue ?? null,
      );
      if (
        highlightedItem?.kind === "action" &&
        highlightedItem.splitTarget !== undefined &&
        !highlightedItem.disabled &&
        canOpenTargetInSplit()
      ) {
        (event as typeof event & { preventBaseUIHandler?: () => void }).preventBaseUIHandler?.();
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        const splitTitle =
          highlightedItem.searchTitle ??
          (typeof highlightedItem.title === "string" ? highlightedItem.title : undefined);
        openTargetBeside(highlightedItem.splitTarget, {
          position: event.shiftKey ? "bottom" : "right",
          ...(splitTitle ? { title: splitTitle } : {}),
        });
        return;
      }
    }

    if (event.ctrlKey || event.shiftKey || event.altKey || event.metaKey) return;

    if (
      event.key === "Backspace" &&
      query === "" &&
      isSubmenu &&
      !event.repeat &&
      !event.nativeEvent.isComposing &&
      event.keyCode !== 229
    ) {
      event.preventDefault();
      popView();
      return;
    }

    if (event.key === "Tab" && isBrowsing && !relativePathNeedsActiveProject) {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      const claimTab = () => {
        (event as typeof event & { preventBaseUIHandler?: () => void }).preventBaseUIHandler?.();
        event.preventDefault();
      };
      if (highlightedItemValue === "browse:up") {
        claimTab();
        void browseUp();
        return;
      }
      const highlightedEntry = visibleBrowseEntries.find(
        (entry) => `browse:${entry.fullPath}` === highlightedItemValue,
      );
      const completion = highlightedEntry
        ? { name: highlightedEntry.name, isComplete: true }
        : getFilesystemBrowseTabCompletion(visibleBrowseEntries, browsePath.filterQuery);
      if (completion?.isComplete) {
        claimTab();
        void browseTo(completion.name);
      } else if (completion && !pinnedCloneDirectoryName) {
        claimTab();
        setHighlightedItemValue(null);
        setQuery(`${browsePath.directoryPath}${completion.name}`);
      } else if (isBrowsePending) {
        // Nothing to complete yet; keep Tab so a fast typist is not thrown out while entries load.
        claimTab();
      }
      return;
    }

    // Virtualization may unmount the highlighted row; handle Enter directly instead of Base UI's click.
    if (event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
      const rowsAreStale = deferredQuery !== query;
      if (rowsAreStale) flushSync(() => setEnteredSearch(searchState));
      // The new rows move the highlight to whatever took its position, so look up the row chosen before.
      const highlightedItem =
        findActiveItem(highlightedItemValue) ?? (rowsAreStale ? findActiveItem(null) : null);
      if (highlightedItem || rowsAreStale) {
        (event as typeof event & { preventBaseUIHandler?: () => void }).preventBaseUIHandler?.();
        event.preventDefault();
        event.stopPropagation();
      }
      if (highlightedItem) executeItem(highlightedItem);
    }
  }

  function executeItem(
    item: CommandPaletteActionItem | CommandPaletteSubmenuItem,
    event?: ReactMouseEvent<HTMLElement>,
  ): void {
    if (item.disabled) {
      return;
    }

    if (
      event?.altKey &&
      item.kind === "action" &&
      item.splitTarget !== undefined &&
      canOpenTargetInSplit()
    ) {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      const splitTitle =
        item.searchTitle ?? (typeof item.title === "string" ? item.title : undefined);
      openTargetBeside(item.splitTarget, {
        position: event.shiftKey ? "bottom" : "right",
        ...(splitTitle ? { title: splitTitle } : {}),
      });
      return;
    }

    if (item.kind === "submenu") {
      pushPaletteView(item);
      return;
    }

    if (!item.keepOpen) {
      setOpen(false);
    }

    void item.run().catch((error: unknown) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Unable to run command`,
          description: thrownErrorMessage(error, messages) ?? gt`An unexpected error occurred.`,
        }),
      );
    });
  }

  const handleOpenProjectFromFileManager = async () => {
    if (!canOpenProjectFromFileManager || isPickingProjectFolder) {
      return;
    }
    const api = readLocalApi();
    if (!api) {
      return;
    }

    const closeProjectView = captureProjectViewClose();
    const paletteAtPick = useCommandPaletteStore.getState();
    const flowGeneration = cloneLookupGeneration.current;
    const folderSelectionIsStale = () =>
      (addProjectCloneFlow?.step === "confirm" || workspaceFolder !== null) &&
      (useCommandPaletteStore.getState() !== paletteAtPick ||
        cloneLookupGeneration.current !== flowGeneration);

    setIsPickingProjectFolder(true);
    let pickedPath: string | null = null;
    let desktopWslState: DesktopWslState | null = null;
    try {
      desktopWslState =
        browseEnvironmentId === primaryEnvironmentId && browseEnvironmentPlatform === "Linux"
          ? ((await window.desktopBridge?.getWslState().catch(() => null)) ?? null)
          : null;
      // WSL-only primaries need their pool id from desktop settings; the native picker converts WSL UNC
      // paths.
      const pickerTargetEnvironmentId = resolveProjectPickerTarget({
        browseEnvironmentId,
        primaryEnvironmentId,
        desktopInstanceId: browseDesktopInstanceId,
        wslConfiguration: desktopWslState,
      });
      const pickerOptions = {
        ...(fileManagerInitialPath ? { initialPath: fileManagerInitialPath } : {}),
        ...(pickerTargetEnvironmentId ? { targetEnvironmentId: pickerTargetEnvironmentId } : {}),
      };
      if (!folderSelectionIsStale()) {
        pickedPath = await api.dialogs.pickFolder(
          Object.keys(pickerOptions).length > 0 ? pickerOptions : undefined,
        );
      }
    } catch {
      setIsPickingProjectFolder(false);
      return;
    }
    setIsPickingProjectFolder(false);
    if (!pickedPath || folderSelectionIsStale()) {
      return;
    }
    if (parseWslUncPath(pickedPath)) {
      if (desktopWslState === null) {
        desktopWslState = (await window.desktopBridge?.getWslState().catch(() => null)) ?? null;
        if (folderSelectionIsStale()) return;
      }
      let primaryRunningDistro: string | null = null;
      try {
        primaryRunningDistro =
          window.desktopBridge
            ?.getLocalEnvironmentBootstraps()
            .find((bootstrap) => bootstrap.id === PRIMARY_LOCAL_ENVIRONMENT_ID)?.runningDistro ??
          null;
      } catch {}
      const selection = resolveWslProjectSelection(
        pickedPath,
        applyWslEnvironmentConfiguration(
          environments.flatMap((environment) => {
            const backendId = desktopLocalBackendId(environment.entry.target);
            if (!backendId) {
              return [];
            }

            const bootstrap = desktopLocalBootstraps.find(
              (candidate) => candidate.httpBaseUrl === environment.displayUrl,
            );
            const runningDistro = bootstrap?.runningDistro ?? null;
            return [{ environmentId: environment.environmentId, backendId, runningDistro }];
          }),
          primaryEnvironmentId,
          desktopWslState ?? null,
          primaryRunningDistro,
        ),
      );
      if (!selection) {
        if (workspaceFolder !== null) {
          setWorkspaceFolderError(gt`Choose a folder on the thread's machine.`);
          return;
        }
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not add WSL project`,
            description: gt`Start the matching WSL backend, then choose the folder again.`,
          }),
        );
        return;
      }
      if (workspaceFolder !== null) {
        if (selection.environmentId !== workspaceFolder.thread.environmentId) {
          setWorkspaceFolderError(gt`Choose a folder on the thread's machine.`);
        } else {
          await submitBrowseFolder(selection.linuxPath, closeProjectView);
        }
        return;
      }
      if (addProjectCloneFlow?.step === "confirm") {
        if (selection.environmentId !== addProjectCloneFlow.environmentId) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt`Clone failed`,
              description: gt`Choose a folder in the environment the repository is cloned into.`,
            }),
          );
          return;
        }
        await submitAddProjectCloneFlow(
          getCloneDestinationForPickedFolder({
            pickedPath: selection.linuxPath,
            cloneDirectoryName: pinnedCloneDirectoryName,
            caseSensitive: true,
          }),
        );
        return;
      }
      await handleAddProjectForEnvironment(
        {
          environmentId: selection.environmentId,
          rawCwd: selection.linuxPath,
          platform: "Linux",
          currentProjectCwd: null,
        },
        closeProjectView,
      );
      return;
    }
    if (addProjectCloneFlow?.step === "confirm") {
      await submitAddProjectCloneFlow(
        getCloneDestinationForPickedFolder({
          pickedPath,
          cloneDirectoryName: pinnedCloneDirectoryName,
          caseSensitive: !isWindowsPlatform(browseEnvironmentPlatform),
        }),
      );
      return;
    }
    await submitBrowseFolder(pickedPath, closeProjectView);
  };

  const submitButtonId = useId();
  const browseSubmitLabel =
    isCloneDestinationStep && !canCloneProject
      ? gt`This connection needs permission to write source control and add projects.`
      : canCreateProject
        ? `${submitActionLabel} (${addShortcutLabel})`
        : workspaceFolder !== null
          ? gt`This connection cannot change threads.`
          : gt`This connection cannot add projects.`;
  const inputAccessory =
    newProjectFlow !== null ? (
      <CommandPaletteSubmitButton
        id={submitButtonId}
        label={isCreatingNewProject ? gt`Creating` : gt`Create`}
        shortcutLabel={createShortcutLabel}
        ariaLabel={gt`Create (${{ shortcut: createShortcutLabel }})`}
        tooltip={gt`Create (${{ shortcut: createShortcutLabel }})`}
        disabled={!canSubmitNewProject}
        onSubmit={() => {
          void submitNewProject();
        }}
      />
    ) : addProjectCloneFlow?.step === "repository" ? (
      <CommandPaletteSubmitButton
        id={submitButtonId}
        label={isRemoteProjectPending ? gt`Working` : remoteProjectButtonLabel}
        shortcutLabel="Enter"
        ariaLabel={gt`${{ action: remoteProjectButtonLabel ?? gt`Continue` }} (Enter)`}
        tooltip={gt`${{ action: remoteProjectButtonLabel ?? gt`Continue` }} (Enter)`}
        disabled={!canSubmitRemoteProjectFlow}
        onSubmit={() => {
          void submitAddProjectCloneFlow();
        }}
      />
    ) : isBrowsing ? (
      <CommandPaletteSubmitButton
        id={submitButtonId}
        label={
          workspaceFolderPending
            ? gt`Saving…`
            : isCloneDestinationStep && isRemoteProjectPending
              ? gt`Cloning`
              : submitActionLabel
        }
        shortcutLabel={addShortcutLabel}
        ariaLabel={browseSubmitLabel}
        tooltip={browseSubmitLabel}
        disabled={
          !canCreateProject ||
          !canCreateProjectInEnvironment(browseEnvironment?.connection.phase) ||
          relativePathNeedsActiveProject ||
          (isCloneDestinationStep && (!canCloneProject || isRemoteProjectPending)) ||
          (workspaceFolder !== null && !canSubmitBrowsePath)
        }
        onSubmit={() => {
          if (relativePathNeedsActiveProject) {
            return;
          }
          if (isCloneDestinationStep) {
            void submitAddProjectCloneFlow(resolvedAddProjectPath);
          } else {
            void submitBrowseFolder(resolvedAddProjectPath);
          }
        }}
      />
    ) : null;

  const footerActionLabel =
    newProjectFlow !== null
      ? !hasHighlightedNewProjectItem
        ? gt`Create`
        : isPublishToggleHighlighted
          ? gt`Toggle`
          : gt`Select`
      : addProjectCloneFlow?.step === "repository"
        ? (remoteProjectButtonLabel ?? gt`Continue`)
        : !canSubmitBrowsePath || hasHighlightedBrowseItem
          ? gt`Select`
          : undefined;

  const footerTrailing = canOpenProjectFromFileManager ? (
    <CommandFooterAction
      disabled={isPickingProjectFolder || workspaceFolderPending}
      onClick={() => {
        void handleOpenProjectFromFileManager();
      }}
    >
      {gt`Open in ${{ app: fileManagerName }}`}
    </CommandFooterAction>
  ) : isThreadSearchPending &&
    !isLinkedThreadSearch &&
    !isBrowsing &&
    resultRows.rows.length > 0 ? (
    // In the footer, so the list keeps its height while message results may
    // still arrive below it.
    <span className="text-muted-foreground text-xs">
      <T>Searching messages…</T>
    </span>
  ) : null;

  return (
    <CommandPaletteContent
      key={`${viewStack.length}-${browseGeneration}-${isBrowsing}-${newProjectFlow ? "new-project" : (addProjectCloneFlow?.step ?? "none")}`}
      aria-label={gt`Command palette`}
      autoHighlight={autoHighlightsFirstRow ? "always" : false}
      footerActionLabel={footerActionLabel}
      footerTrailing={footerTrailing}
      inputAccessory={inputAccessory}
      inputProps={{
        className:
          hasHighlightedNewProjectItem || workspaceFolder !== null
            ? "*:data-[slot=autocomplete-input]:pr-38!"
            : addProjectCloneFlow?.step === "repository" || newProjectFlow !== null
              ? "*:data-[slot=autocomplete-input]:pr-32!"
              : isBrowsing
                ? browseInputEndPaddingClass({
                    willCreateProjectPath,
                    hasHighlightedBrowseItem,
                  })
                : undefined,
        placeholder: inputPlaceholder,
        "aria-describedby": inputAccessory ? submitButtonId : undefined,
        ...(isBrowsing ? { dir: "ltr" } : {}),
        ...(isSubmenu
          ? {
              startAddon: (
                <button
                  type="button"
                  className="flex cursor-pointer items-center"
                  aria-label={gt`Back`}
                  onClick={popView}
                >
                  <ArrowLeftIcon />
                </button>
              ),
            }
          : isBrowsing
            ? { startAddon: workspaceFolder === null ? <FolderPlusIcon /> : <FolderIcon /> }
            : {}),
        onKeyDown: handleKeyDown,
      }}
      mode="none"
      items={resultRows.itemValues}
      virtualized
      onItemHighlighted={(value, eventDetails) => {
        if (eventDetails.reason === "none" && highlightClearedRef.current) return;
        highlightClearedRef.current = false;
        highlightItem(typeof value === "string" ? value : null);
        if (eventDetails.reason === "keyboard" || eventDetails.reason === "pointer") {
          markSearchInteracted();
        }
        const rowIndex = resultRows.rowIndexByItemIndex[eventDetails.index];
        if (eventDetails.reason === "keyboard" && rowIndex !== undefined) {
          scrollCommandPaletteRowIntoView(
            resultListRef.current,
            rowIndex,
            eventDetails.index === 0,
          );
        }
      }}
      onValueChange={(nextQuery, { event }) => handleQueryChange(nextQuery, event.target)}
      pendingSelectionRef={remountSelectionRef}
      escapeLabel={isSubmenu ? gt`Back` : undefined}
      showBackHint={isSubmenu}
      value={query}
    >
      {newProjectPathPreview !== null ? (
        <NewProjectSummary
          name={newProjectName}
          pathPreview={newProjectPathPreview}
          projectsRoot={newProjectsRoot}
          environmentLabel={newProjectEnvironmentLabel}
        />
      ) : null}
      {addProjectCloneFlow?.step === "confirm" ? (
        <RemoteRepositorySummary
          source={addProjectCloneFlow.source}
          title={
            addProjectCloneFlow.repository?.nameWithOwner ?? addProjectCloneFlow.repositoryInput
          }
          description={addProjectCloneFlow.repository?.url ?? addProjectCloneFlow.remoteUrl}
        />
      ) : null}
      {workspaceFolderError ? (
        <div role="alert" className="px-4 py-3 text-sm text-destructive">
          {workspaceFolderError}
        </div>
      ) : null}
      {browseAccessError ? (
        <div role="alert" className="px-4 py-3 text-sm text-muted-foreground">
          {browseAccessError}
        </div>
      ) : isBrowsePending && browseResult === null ? (
        <div role="status" className="px-4 py-3 text-sm text-muted-foreground">
          <T>Loading folders...</T>
        </div>
      ) : null}
      <CommandPaletteThreadQueryContext value={threadSearchQuery}>
        <CommandPaletteVirtualizedResults
          rows={resultRows.rows}
          listRef={resultListRef}
          highlight={highlight}
          highlightsFirstRow={autoHighlightsFirstRow}
          pendingItemValue={pendingBrowseItemValue}
          isActionsOnly={isActionsOnly}
          keybindings={keybindings}
          onExecuteItem={executeItem}
          onHoverItem={(value) => {
            if (!highlightClearedRef.current) return;
            highlightClearedRef.current = false;
            highlightItem(value);
            markSearchInteracted();
          }}
          {...(addProjectCloneFlow?.step === "repository"
            ? {
                emptyStateMessage:
                  addProjectCloneFlow.source === "url"
                    ? gt`Enter a Git clone URL and press Enter to continue.`
                    : gt`Enter a repository path and press Enter to look it up.`,
              }
            : addProjectCloneFlow?.step === "confirm"
              ? { emptyStateMessage: gt`Choose a destination path and press Enter to clone.` }
              : relativePathNeedsActiveProject
                ? { emptyStateMessage: gt`Relative paths require an active project.` }
                : willCreateProjectPath
                  ? {
                      emptyStateMessage: gt`Press Enter to create this folder and add it as a project.`,
                    }
                  : isThreadSearchPending
                    ? { emptyStateMessage: gt`Searching thread messages…` }
                    : isThreadSearchFailed
                      ? { emptyStateMessage: gt`Couldn't search thread messages.` }
                      : {})}
        />
      </CommandPaletteThreadQueryContext>
    </CommandPaletteContent>
  );
}
