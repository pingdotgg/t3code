import { RegistryContext, useAtom, useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  applyIssueContinuations,
  groupIssues,
  holdIssuePages,
  issueCursorsForHost,
  issueMoreFailureForHost,
  issueFilterScopes,
  issueTrackerKey,
  createIssuePageRereader,
  type EnvironmentIssueEntry,
  type HeldIssuePage,
} from "@t3tools/client-runtime/issue-list";
import { issueTrackerDetailText } from "@t3tools/client-runtime/state/issue-trackers";
import { issueEntryKey } from "@t3tools/client-runtime/state/issues";
import type {
  EnvironmentId,
  IssueInvolvement,
  IssueListCursors,
  IssueListInput,
  IssueListSort,
  IssueListState,
  IssueTrackerKind,
  IssueTrackerSummary,
  ProjectId,
} from "@t3tools/contracts";
import {
  addIssueBlocker,
  buildIssueDependencyGraph,
  formatBlockerRef,
  issueNeedsClarification,
  labelsForWorkflowStage,
  removeIssueBlocker,
  type IssueWorkflowStage,
  type OpenIssueWorkflowStage,
} from "@t3tools/shared/issuePlanning";
import { useNavigate, useSearch } from "@tanstack/react-router";
import {
  ArrowDownUpIcon,
  AtSignIcon,
  CalendarArrowDownIcon,
  CircleCheckIcon,
  CircleDotIcon,
  CircleHelpIcon,
  ClockIcon,
  KanbanIcon,
  LayersIcon,
  ListIcon,
  LockIcon,
  NetworkIcon,
  PenLineIcon,
  Plug2Icon,
  PlusIcon,
  UserCheckIcon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import { Atom } from "effect/reactivity";
import { msg, T, useGT, useMessages, Var, plural, part } from "gt-react";
import {
  Fragment,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { RefreshIcon } from "~/components/ui/refresh-icon";
import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";
import { toastManager } from "~/components/ui/toast";
import { IssueBoardView, boardEntryId } from "~/components/issue/IssueBoardView";
import { IssueCreateDialog, type WritableIssueScope } from "~/components/issue/IssueCreateDialog";
import { IssueDetailPanel } from "~/components/issue/IssueDetailPanel";
import { IssueGraphView } from "~/components/issue/IssueGraphView";
import { IssueRow, type IssueRowTarget } from "~/components/issue/IssueRow";
import {
  issuePanelReference,
  useIssueIntentPrefetch,
} from "~/components/issue/useIssueIntentPrefetch";
import {
  issueListPreferences,
  writeIssueListPreferences,
  type IssueClarityFilter,
  type IssueListPreferences,
  type IssuePageView,
} from "~/components/issue/issueListPreferences";
import { IssueGlyph, issueTrackerPresentation } from "~/components/issue/issuePresentation";
import { PullRequestDetailPanel } from "~/components/pullRequest/PullRequestDetailPanel";
import { readableFailure } from "~/components/pullRequest/pullRequestDetail.logic";
import { PullRequestMarkdownPanelContext } from "~/components/pullRequest/PullRequestMarkdown";
import { PullRequestListGhost } from "~/components/pullRequest/PullRequestGhosts";
import {
  PullRequestFilterOptionIcon,
  pullRequestProjectKey,
  PullRequestSearchInput,
  type PullRequestFilterOption,
} from "~/components/pullRequest/PullRequestListFilters";
import { m, type MessageResolver, type Unresolved } from "~/i18n/messages";
import { resolveFilterOptions } from "../pullRequest/pullRequestListOptions";
import { IssueFiltersMenu } from "./IssueListFilterPickers";
import { issueFilterProjects, issueListTargets, issueProjectKeys } from "./issuesSearch.logic";
import { ISSUE_SAVED_VIEWS } from "./issueSavedViews";
import { SavedViewsMenu } from "~/components/SavedViewsMenu";
import { PullRequestCompactFilterMenu } from "../pullRequest/PullRequestCompactFilterMenu";
import { PullRequestsUnavailableState } from "~/components/pullRequest/PullRequestsUnavailableState";
import { RightPanelTabs, type RightPanelTabsHandle } from "~/components/RightPanelTabs";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "~/components/WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "~/components/WorkspacePageContainer";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { PanelLayoutControls } from "~/components/chat/PanelLayoutControls";
import { Button } from "~/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "~/components/ui/empty";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "~/components/ui/menu";
import { SidebarInset } from "~/components/ui/sidebar";
import { isCommandPaletteOpen } from "~/commandPaletteBus";
import { isElectron } from "~/env";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import { cn } from "~/lib/utils";
import { resolveShortcutCommand, shortcutLabelForCommand } from "~/keybindings";
import { isRightPanelShortcutBlockedByContextMenu } from "~/shortcuts/rightPanelShortcuts";
import { isTerminalFocused } from "~/lib/terminalFocus";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { usePanelAnimationSettings, usePanelPresence } from "~/panelAnimations";
import {
  ISSUES_PANEL_REF,
  selectActiveRightPanelSurface,
  selectSelectedRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
  type PullRequestSurface,
  type RightPanelSurface,
} from "~/rightPanelStore";
import { useAtomCommand } from "~/state/use-atom-command";
import { executeAtomQuery, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useProjects } from "~/state/entities";
import { useEnvironments, useIssuesSupported } from "~/state/environments";
import { issueEnvironment, refreshIssueLists, useIssueList } from "~/state/issues";
import { useDebouncedValue } from "~/state/queries";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR } from "~/components/chat/composerFocusRedirect";

export interface IssuesSearch extends IssueListPreferences {
  readonly selectedEnvironmentId?: EnvironmentId | undefined;
  readonly selectedProjectId?: ProjectId | undefined;
  /** Part of the panel tab's identity, so a link reopens the tab a row press opened. */
  readonly selectedHost?: string | undefined;
  readonly tracker?: string | undefined;
  readonly scope?: string | undefined;
  readonly key?: string | undefined;
}

const STATE_TABS = [
  { value: "open", label: msg({ context: "issue state" })`Open`, Icon: IssueGlyph.issue },
  { value: "closed", label: msg({ context: "issue state" })`Closed`, Icon: CircleCheckIcon },
  { value: "all", label: msg({ context: "issue filter" })`All`, Icon: LayersIcon },
] as const satisfies ReadonlyArray<Unresolved<PullRequestFilterOption<IssueListState>>>;

const INVOLVEMENT_TABS = [
  { value: "all", label: msg({ context: "issue filter" })`Everyone`, Icon: UsersIcon },
  { value: "assigned", label: msg("Assigned to me"), Icon: UserCheckIcon },
  { value: "authored", label: msg("Opened by me"), Icon: PenLineIcon },
  { value: "mentioned", label: msg("Mentioning me"), Icon: AtSignIcon },
] as const satisfies ReadonlyArray<Unresolved<PullRequestFilterOption<IssueInvolvement>>>;

const SORT_OPTIONS = [
  { value: "updated", label: msg("Recently updated"), Icon: ClockIcon },
  {
    value: "created",
    label: msg({ context: "sort order" })`Newest`,
    Icon: CalendarArrowDownIcon,
  },
] as const satisfies ReadonlyArray<Unresolved<PullRequestFilterOption<IssueListSort>>>;

const PAGE_SIZE = 50;
const EMPTY_SET: ReadonlySet<string> = new Set();
const EMPTY_RECORD = {} as const;
const EMPTY_MAP = new Map<string, string>();

function getShortcutContext() {
  return {
    terminalFocus: isTerminalFocused(),
    terminalOpen: false,
    previewFocus: false,
    previewOpen: false,
    modelPickerOpen: false,
    isWeb: !isElectron,
    isDesktop: isElectron,
  };
}

function hostOptionsFor(
  trackers: ReadonlyArray<IssueTrackerSummary>,
  chosen: string | undefined,
  resolve: MessageResolver,
) {
  const hosts = new Map<string, IssueTrackerSummary>();
  const ordered = [...trackers].sort((a, b) =>
    issueTrackerKey(a).localeCompare(issueTrackerKey(b)),
  );
  for (const tracker of ordered) {
    const existing = hosts.get(tracker.host);
    if (existing === undefined || (!existing.configured && tracker.configured))
      hosts.set(tracker.host, tracker);
  }
  return [
    { value: "", label: resolve(msg({ context: "issue filter" })`All`), Icon: Plug2Icon },
    // A remembered host no project is on any more stays listed, so the filter can be taken off.
    ...(chosen !== undefined && !hosts.has(chosen)
      ? [{ value: chosen, label: chosen, Icon: Plug2Icon }]
      : []),
    ...[...hosts.values()].map((tracker) => ({
      value: tracker.host,
      label:
        hosts.size > 1 && issueTrackerPresentation(tracker.tracker).providerName === tracker.host
          ? tracker.host
          : `${issueTrackerPresentation(tracker.tracker).providerName} (${tracker.host})`,
      Icon: issueTrackerPresentation(tracker.tracker).Icon,
      ...(tracker.configured
        ? {}
        : {
            unavailable:
              tracker.detail === null
                ? resolve(msg("Unavailable"))
                : issueTrackerDetailText(tracker.detail, resolve),
          }),
    })),
  ];
}

export function IssuesPage() {
  const gt = useGT();
  const resolve = useMessages();
  const registry = useContext(RegistryContext);
  const navigate = useNavigate({ from: "/issues" });
  const handleNewThread = useNewThreadHandler();
  const search = useSearch({ from: "/_chat/issues" });
  const { environments } = useEnvironments();
  const projects = useProjects();
  const issuesSupported = useIssuesSupported();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const updateIssue = useAtomCommand(issueEnvironment.update, { reportFailure: false });
  const setIssueState = useAtomCommand(issueEnvironment.setState, { reportFailure: false });
  const [optimisticStages, setOptimisticStages] = useState<ReadonlyMap<string, IssueWorkflowStage>>(
    () => new Map(),
  );
  const [createDialog, setCreateDialog] = useState<{
    readonly open: boolean;
    readonly stage: OpenIssueWorkflowStage;
  }>({ open: false, stage: "idea" });
  const [busyDependency, setBusyDependency] = useState(false);

  const capableEnvironments = environments.filter(
    (environment) => environment.serverConfig?.environment.capabilities.issues === true,
  );
  const environmentLabels = new Map(environments.map((e) => [e.environmentId, e.label] as const));
  const filterProjects = issueFilterProjects(
    projects.filter((project) =>
      capableEnvironments.some((e) => e.environmentId === project.environmentId),
    ),
    environmentLabels,
  );
  const hiddenProjects = issueProjectKeys(search.hideProjects);

  const debouncedQuery = useDebouncedValue(search.q ?? "", 300);
  const listInput: IssueListInput = {
    state: search.status,
    involvement: search.who,
    limit: PAGE_SIZE,
    ...(search.host ? { host: search.host } : {}),
    ...(debouncedQuery ? { query: debouncedQuery } : {}),
    ...(search.label?.length ? { labels: search.label } : {}),
    ...(search.assignee ? { assignee: search.assignee } : {}),
    ...(search.order ? { sort: search.order } : {}),
  };
  const everyProjectHidden =
    filterProjects.length > 0 &&
    filterProjects.every((project) => hiddenProjects.has(pullRequestProjectKey(project)));
  const targets = everyProjectHidden
    ? []
    : issueListTargets(
        capableEnvironments.map((e) => e.environmentId),
        filterProjects,
        search.hideProjects,
        listInput,
      );
  const list = useIssueList(targets);
  // Refreshing a list still loading would cancel it and start over, losing the scopes already read.
  useLiveRefresh(
    () => {
      if (!list.isPending) list.reload();
    },
    { key: JSON.stringify(targets) },
  );

  const [pagesAtom] = useState(() =>
    Atom.make<ReadonlyMap<EnvironmentId, HeldIssuePage>>(new Map()),
  );
  const [pages, setPages] = useAtom(pagesAtom);
  const listKey = JSON.stringify(targets);
  const held = holdIssuePages(list.answers, pages, listKey);
  const activeListKey = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Tracks which listing is mounted when a continuation settles.
  useLayoutEffect(() => {
    activeListKey.current = listKey;
    return () => {
      activeListKey.current = null;
    };
  }, [listKey]);
  const loadPage = useAtomCommand(issueEnvironment.listPage, { reportFailure: false });
  const readPage = async (environmentId: EnvironmentId, cursors: IssueListCursors) => {
    const input = targets.find((target) => target.environmentId === environmentId)?.input;
    if (!input) return { failure: m(msg("The next page failed.")) };
    const result = await loadPage({ environmentId, input: { ...input, cursors } });
    if (result._tag !== "Failure") return result.value;
    const failure = squashAtomCommandFailure(result);
    return {
      failure: failure instanceof Error ? failure.message : m(msg("The next page failed.")),
    };
  };
  const [rereadPages] = useState(createIssuePageRereader);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A refreshed first page reads the pages "Load more" had reached again from the server, so they show what changed.
  useEffect(() => {
    rereadPages(held, readPage, (environmentId, next) =>
      setPages((current) => new Map(current).set(environmentId, next)),
    );
  });
  const [loadingMore, setLoadingMore] = useState<string | null>(null);
  // One tracker group's button carries on that tracker's scopes only.
  const loadMore = async (environmentId: EnvironmentId, host: string) => {
    const page = held.get(environmentId);
    const cursors = page ? issueCursorsForHost(page.nextCursors, host) : {};
    if (!page || page.rereading || Object.keys(cursors).length === 0 || loadingMore !== null)
      return;
    setLoadingMore(`${environmentId} ${host}`);
    const result = await readPage(environmentId, cursors);
    setLoadingMore(null);
    if (activeListKey.current !== listKey) return;
    setPages((current) =>
      applyIssueContinuations(current, list.readAnswers(), listKey, [
        { environmentId, page, result, cursors },
      ]),
    );
  };

  // Rows grouped per tracker account, so a tracker that cannot be read says so where its rows
  // would be, and each tracker's rows carry on from their own cursors.
  // The server names every tracker so the menu can switch hosts, but reads only the chosen one.
  const chosenHost = search.host?.toLowerCase();
  // A server older than `excludeProjectIds` still answers for hidden projects.
  const shown =
    chosenHost || hiddenProjects.size > 0
      ? new Map(
          [...held].map(([environmentId, page]) => [
            environmentId,
            {
              ...page,
              entries: page.entries.filter(
                (entry) =>
                  !hiddenProjects.has(
                    pullRequestProjectKey({ environmentId, id: entry.projectId }),
                  ),
              ),
              errors: page.errors.filter(
                (error) =>
                  !hiddenProjects.has(
                    pullRequestProjectKey({ environmentId, id: error.projectId }),
                  ),
              ),
              answer: {
                ...page.answer,
                scopes: page.answer.scopes?.filter(
                  (scope) =>
                    !hiddenProjects.has(
                      pullRequestProjectKey({ environmentId, id: scope.projectId }),
                    ),
                ),
                trackers: chosenHost
                  ? page.answer.trackers.filter(
                      (tracker) => tracker.host.toLowerCase() === chosenHost,
                    )
                  : page.answer.trackers,
              },
            },
          ]),
        )
      : held;
  const groups = groupIssues(shown, debouncedQuery, projects, search.order ?? "updated");
  const filterScopes = issueFilterScopes(
    shown,
    projects.filter((project) => !hiddenProjects.has(pullRequestProjectKey(project))),
  );

  const hostOptions = hostOptionsFor(
    [...held.values()].flatMap((page) => page.answer.trackers),
    search.host,
    resolve,
  );

  const updateSearch = (patch: { [Key in keyof IssuesSearch]?: IssuesSearch[Key] | undefined }) => {
    const merged = { ...search, ...patch };
    const next: IssuesSearch = {
      who: merged.who ?? search.who,
      status: merged.status ?? search.status,
      ...(merged.hideProjects?.length ? { hideProjects: merged.hideProjects } : {}),
      ...(merged.host ? { host: merged.host } : {}),
      q: merged.q || undefined,
      ...(merged.label?.length ? { label: merged.label } : {}),
      ...(merged.assignee ? { assignee: merged.assignee } : {}),
      ...(merged.order ? { order: merged.order } : {}),
      ...(merged.view ? { view: merged.view } : {}),
      ...(merged.clarity ? { clarity: merged.clarity } : {}),
      ...(merged.selectedEnvironmentId
        ? { selectedEnvironmentId: merged.selectedEnvironmentId }
        : {}),
      ...(merged.selectedProjectId ? { selectedProjectId: merged.selectedProjectId } : {}),
      ...(merged.selectedHost ? { selectedHost: merged.selectedHost } : {}),
      ...(merged.tracker ? { tracker: merged.tracker } : {}),
      ...(merged.scope ? { scope: merged.scope } : {}),
      ...(merged.key ? { key: merged.key } : {}),
    };
    writeIssueListPreferences(issueListPreferences(next));
    void navigate({ search: next });
  };
  const clearedSelection = {
    selectedEnvironmentId: undefined,
    selectedProjectId: undefined,
    selectedHost: undefined,
    tracker: undefined,
    scope: undefined,
    key: undefined,
  } as const;

  // One shared panel for the page, with a fixed sentinel ref, as the pull-request page does.
  const rightPanelRef = capableEnvironments.length === 0 ? null : ISSUES_PANEL_REF;
  const rightPanelState = useRightPanelStore((state) =>
    selectThreadRightPanelState(state.byThreadKey, rightPanelRef),
  );
  const selectedSurface = useRightPanelStore((state) =>
    selectSelectedRightPanelSurface(state.byThreadKey, rightPanelRef),
  );
  const panelSurface =
    selectedSurface?.kind === "issue" || selectedSurface?.kind === "pull-request"
      ? selectedSurface
      : null;
  const { active: panelAnimationsActive, durationMs } = usePanelAnimationSettings();
  const presenceValue = { activeSurface: panelSurface, surfaces: rightPanelState.surfaces };
  const presence = usePanelPresence(
    rightPanelState.isOpen && panelSurface !== null,
    presenceValue,
    panelAnimationsActive,
    rightPanelRef?.threadId ?? null,
    durationMs,
  );
  const renderedSurface = presence.value?.activeSurface ?? null;
  const panelEnvironmentId =
    (renderedSurface?.environmentId as EnvironmentId | undefined) ??
    capableEnvironments[0]?.environmentId ??
    null;

  const panelListEntry =
    renderedSurface?.kind === "issue"
      ? (groups
          .flatMap((group) => group.rows)
          .find(
            (row) =>
              row.environmentId === panelEnvironmentId &&
              issueEntryKey(row) ===
                issueEntryKey({
                  ...renderedSurface,
                  host: renderedSurface.host ?? row.host,
                  projectId: renderedSurface.projectId as ProjectId,
                }),
          ) ?? null)
      : null;

  const selectSurfaceInUrl = (surface: RightPanelSurface | null) =>
    updateSearch(
      surface?.kind === "issue"
        ? {
            selectedEnvironmentId: surface.environmentId as EnvironmentId | undefined,
            selectedProjectId: surface.projectId as ProjectId,
            selectedHost: surface.host,
            tracker: surface.tracker,
            scope: surface.scope,
            key: surface.key,
          }
        : clearedSelection,
    );

  const prefetchEntry = useIssueIntentPrefetch((target) =>
    groups.some((group) =>
      group.rows.some(
        (row) =>
          row.environmentId === target.environmentId &&
          issueEntryKey(row) === issueEntryKey(target),
      ),
    ),
  );
  const selectEntry = (entry: Omit<IssueRowTarget, "host"> & { readonly host?: string }) => {
    if (rightPanelRef === null) return;
    useRightPanelStore.getState().openIssue(rightPanelRef, entry);
    updateSearch({
      selectedEnvironmentId: entry.environmentId,
      selectedProjectId: entry.projectId,
      selectedHost: entry.host,
      tracker: entry.tracker,
      scope: entry.scope,
      key: entry.key,
    });
  };

  // A link into the page names an issue before any row was pressed.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the URL-linked issue in the right panel store
  useEffect(() => {
    if (
      rightPanelRef === null ||
      !search.tracker ||
      !search.scope ||
      !search.key ||
      !search.selectedProjectId
    )
      return;
    useRightPanelStore.getState().openIssue(rightPanelRef, {
      ...(search.selectedEnvironmentId === undefined
        ? {}
        : { environmentId: search.selectedEnvironmentId }),
      projectId: search.selectedProjectId,
      ...(search.selectedHost === undefined ? {} : { host: search.selectedHost }),
      tracker: search.tracker,
      scope: search.scope,
      key: search.key,
    });
  }, [
    rightPanelRef,
    search.tracker,
    search.scope,
    search.key,
    search.selectedProjectId,
    search.selectedHost,
    search.selectedEnvironmentId,
  ]);

  const closeSurfaces = (surfaces: readonly RightPanelSurface[]) => {
    if (rightPanelRef === null) return;
    useRightPanelStore.getState().closeSurfaces(
      rightPanelRef,
      surfaces.map((surface) => surface.id),
    );
    selectSurfaceInUrl(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, rightPanelRef),
    );
  };
  const toggleRightPanel = () => {
    if (rightPanelRef === null) return;
    if (rightPanelState.isOpen) {
      useRightPanelStore.getState().close(rightPanelRef);
      updateSearch(clearedSelection);
      return;
    }
    if (panelSurface === null) return;
    useRightPanelStore.getState().show(rightPanelRef);
    selectSurfaceInUrl(panelSurface);
  };

  const rightPanelTabsRef = useRef<RightPanelTabsHandle>(null);
  const onRightPanelKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || isCommandPaletteOpen() || panelSurface === null) return;
    const command = resolveShortcutCommand(event, keybindings, {
      context: { ...getShortcutContext(), rightPanelOpen: rightPanelState.isOpen },
    });
    if (command === "rightPanel.close" && !rightPanelState.isOpen) return;
    if (command !== "rightPanel.toggle" && command !== "rightPanel.close") return;
    if (isRightPanelShortcutBlockedByContextMenu(command)) return;
    if (document.querySelector(TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR) !== null) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    if (command === "rightPanel.close") {
      if (!rightPanelTabsRef.current?.closeSelectedTabs()) closeSurfaces([panelSurface]);
    } else toggleRightPanel();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the document right panel shortcut
  useEffect(() => {
    document.addEventListener("keydown", onRightPanelKeyDown);
    return () => document.removeEventListener("keydown", onRightPanelKeyDown);
  }, []);

  // Every writable scope the workspace has, for the composer.
  const projectTitles = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project.title] as const),
  );
  const writableScopes: Array<WritableIssueScope> = [];
  const seenWritableScopes = new Set<string>();
  for (const [environmentId, page] of shown) {
    const trackerCapable = new Set(
      page.answer.trackers
        .filter((tracker) => tracker.configured && tracker.capabilities?.create === true)
        .map((tracker) => `${tracker.tracker}:${tracker.host.toLowerCase()}`),
    );
    for (const scope of page.answer.scopes ?? []) {
      const host = scope.host ?? "";
      if (host && !trackerCapable.has(`${scope.tracker}:${host.toLowerCase()}`)) continue;
      const dedupeKey = `${environmentId}:${scope.projectId}:${scope.tracker}:${host.toLowerCase()}:${scope.scope.toLowerCase()}`;
      if (seenWritableScopes.has(dedupeKey)) continue;
      seenWritableScopes.add(dedupeKey);
      writableScopes.push({
        ...scope,
        environmentId,
        projectTitle: projectTitles.get(`${environmentId}:${scope.projectId}`) ?? scope.scope,
      });
    }
  }

  const allEntries = groups.flatMap((group) => group.rows);
  const dependencyGraph = buildIssueDependencyGraph(
    allEntries.map((entry) => ({
      id: boardEntryId(entry),
      scope: entry.scope,
      key: entry.key,
      displayKey: entry.displayKey,
      state: entry.state,
      labels: entry.labels,
      plan: entry.plan,
    })),
  );

  const matchesClarity = (
    entry: EnvironmentIssueEntry,
    clarity: IssueClarityFilter | undefined,
  ) => {
    if (clarity === undefined) return true;
    const node = dependencyGraph.nodeById.get(boardEntryId(entry));
    if (clarity === "needs-clarification") return issueNeedsClarification(entry);
    if (clarity === "blocked") return (node?.openBlockerIds.length ?? 0) > 0;
    return !issueNeedsClarification(entry) && node?.readiness === "ready";
  };

  const needsClarificationCount = allEntries.filter((entry) =>
    issueNeedsClarification(entry),
  ).length;
  const blockedCount = allEntries.filter(
    (entry) => (dependencyGraph.nodeById.get(boardEntryId(entry))?.openBlockerIds.length ?? 0) > 0,
  ).length;
  const readyCount = allEntries.filter(
    (entry) =>
      !issueNeedsClarification(entry) &&
      dependencyGraph.nodeById.get(boardEntryId(entry))?.readiness === "ready",
  ).length;

  const activeView: IssuePageView = search.view ?? "list";
  const visibleEntries = allEntries.filter((entry) => matchesClarity(entry, search.clarity));
  const visibleGroups =
    search.clarity === undefined
      ? groups
      : groups.map((group) => ({
          ...group,
          rows: group.rows.filter((entry) => matchesClarity(entry, search.clarity)),
        }));
  const multiScope = new Set(allEntries.map((row) => row.scope.toLowerCase())).size > 1;
  const selectedBoardId = panelListEntry ? boardEntryId(panelListEntry) : null;

  const setOptimisticStage = (id: string, stage: IssueWorkflowStage | null) => {
    setOptimisticStages((current) => {
      const next = new Map(current);
      if (stage === null) next.delete(id);
      else next.set(id, stage);
      return next;
    });
  };

  const handleMoveStage = async (entry: EnvironmentIssueEntry, nextStage: IssueWorkflowStage) => {
    const id = boardEntryId(entry);
    const ref = {
      projectId: entry.projectId,
      tracker: entry.tracker,
      host: entry.host,
      scope: entry.scope,
      key: entry.key,
    };
    setOptimisticStage(id, nextStage);

    const readDetailStates = async () => {
      const detailAtom = issueEnvironment.detail({
        environmentId: entry.environmentId,
        input: ref,
      });
      const detailResult = await executeAtomQuery(registry, detailAtom, { reportFailure: false });
      return detailResult._tag === "Success" ? detailResult.value.states : [];
    };

    if (nextStage === "done") {
      const states = await readDetailStates();
      const closeState =
        states.find((s) => s.category === "closed" && s.closeReason === "completed")?.name ??
        states.find((s) => s.category === "closed")?.name ??
        (entry.tracker === "gitlab" ? "Closed" : "Completed");
      const result = await setIssueState({
        environmentId: entry.environmentId,
        input: { ...ref, state: closeState },
      });
      if (result._tag === "Failure") {
        setOptimisticStage(id, null);
        toastManager.add({
          type: "error",
          title: m(msg("Could not move issue")),
          description: readableFailure(
            squashAtomCommandFailure(result),
            m(msg("The tracker refused it.")),
          ),
        });
        return;
      }
      refreshIssueLists(entry.environmentId);
      setOptimisticStage(id, null);
      return;
    }

    if (entry.state.category === "closed") {
      const states = await readDetailStates();
      const openState = states.find((s) => s.category === "open")?.name ?? "Open";
      const reopened = await setIssueState({
        environmentId: entry.environmentId,
        input: { ...ref, state: openState },
      });
      if (reopened._tag === "Failure") {
        setOptimisticStage(id, null);
        toastManager.add({
          type: "error",
          title: m(msg("Could not reopen issue")),
          description: readableFailure(
            squashAtomCommandFailure(reopened),
            m(msg("The tracker refused it.")),
          ),
        });
        return;
      }
    }

    const nextLabels = labelsForWorkflowStage(
      entry.labels.map((label) => label.name),
      nextStage,
    );
    const updated = await updateIssue({
      environmentId: entry.environmentId,
      input: { ...ref, labels: nextLabels },
    });
    if (updated._tag === "Failure") {
      setOptimisticStage(id, null);
      toastManager.add({
        type: "error",
        title: m(msg("Could not move issue")),
        description: readableFailure(
          squashAtomCommandFailure(updated),
          m(msg("The tracker refused it.")),
        ),
      });
      return;
    }
    refreshIssueLists(entry.environmentId);
    setOptimisticStage(id, null);
  };

  const changeDependency = async (
    blocker: EnvironmentIssueEntry,
    blocked: EnvironmentIssueEntry,
    mode: "add" | "remove",
  ) => {
    if (busyDependency) return;
    setBusyDependency(true);
    const ref = {
      projectId: blocked.projectId,
      tracker: blocked.tracker,
      host: blocked.host,
      scope: blocked.scope,
      key: blocked.key,
    };
    const detailAtom = issueEnvironment.detail({
      environmentId: blocked.environmentId,
      input: ref,
    });
    const detailResult = await executeAtomQuery(registry, detailAtom, {
      refresh: true,
      reportFailure: false,
    });
    if (detailResult._tag !== "Success") {
      setBusyDependency(false);
      toastManager.add({
        type: "error",
        title:
          mode === "add"
            ? m(msg("Could not add dependency"))
            : m(msg("Could not remove dependency")),
        description: m(msg("Could not load the latest issue body.")),
      });
      return;
    }
    const detail = detailResult.value;
    const blockerRef = formatBlockerRef(blocker, blocked.scope);
    const nextBody =
      mode === "add"
        ? addIssueBlocker(detail.body, blockerRef, { issueScope: blocked.scope })
        : removeIssueBlocker(detail.body, blockerRef, blocked.scope);
    if (nextBody === detail.body) {
      setBusyDependency(false);
      return;
    }
    const result = await updateIssue({
      environmentId: blocked.environmentId,
      input: { ...ref, body: nextBody },
    });
    setBusyDependency(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title:
          mode === "add"
            ? m(msg("Could not add dependency"))
            : m(msg("Could not remove dependency")),
        description: readableFailure(
          squashAtomCommandFailure(result),
          m(msg("The tracker refused it.")),
        ),
      });
      return;
    }
    refreshIssueLists(blocked.environmentId);
  };

  const showTracker = groups.length > 1;
  const noneAnswered = list.answers.length === 0;

  const listBody: ReactNode = !issuesSupported ? (
    <PullRequestsUnavailableState
      title={gt`Issues unavailable`}
      error={gt`Update this environment's T3 Code server to browse issues.`}
    />
  ) : noneAnswered && list.isPending ? (
    <PullRequestListGhost />
  ) : noneAnswered && list.error ? (
    <PullRequestsUnavailableState
      error={list.error}
      onRetry={list.retry}
      refreshing={list.isPending}
    />
  ) : everyProjectHidden ? (
    <Empty>
      <EmptyMedia variant="icon">
        <IssueGlyph.issue />
      </EmptyMedia>
      <EmptyHeader>
        <EmptyTitle>
          <T>Every project is hidden</T>
        </EmptyTitle>
      </EmptyHeader>
      <EmptyContent>
        <Button variant="outline" onClick={() => updateSearch({ hideProjects: undefined })}>
          <T>Show all projects</T>
        </Button>
      </EmptyContent>
    </Empty>
  ) : groups.length === 0 ? (
    <Empty>
      <EmptyMedia variant="icon">
        <IssueGlyph.issue />
      </EmptyMedia>
      <EmptyHeader>
        <EmptyTitle>
          <T>No trackers to read</T>
        </EmptyTitle>
        <EmptyDescription>
          <T>Add a project whose remote is on a supported tracker.</T>
        </EmptyDescription>
      </EmptyHeader>
    </Empty>
  ) : activeView === "board" ? (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      {list.error ? (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-warning/30 bg-warning-surface px-3 py-2 text-xs">
          <span>
            <T>
              <Var>{list.error}</Var> Showing the issues that loaded.
            </T>
          </span>
          <Button size="xs" variant="outline" onClick={list.retry}>
            <T>Retry</T>
          </Button>
        </div>
      ) : null}
      <IssueBoardView
        entries={visibleEntries}
        allEntries={allEntries}
        graph={dependencyGraph}
        optimisticStages={optimisticStages}
        selectedId={selectedBoardId}
        statusFilter={search.status}
        showScope={multiScope}
        canCreate={writableScopes.length > 0}
        onSelect={selectEntry}
        onIntent={prefetchEntry}
        onMoveStage={(entry, nextStage) => void handleMoveStage(entry, nextStage)}
        onQuickCreate={(stage) => setCreateDialog({ open: true, stage })}
        onShowClosed={() => updateSearch({ status: "all" })}
      />
    </div>
  ) : activeView === "graph" ? (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      {list.error ? (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-warning/30 bg-warning-surface px-3 py-2 text-xs">
          <span>
            <T>
              <Var>{list.error}</Var> Showing the issues that loaded.
            </T>
          </span>
          <Button size="xs" variant="outline" onClick={list.retry}>
            <T>Retry</T>
          </Button>
        </div>
      ) : null}
      {visibleEntries.length === 0 ? (
        <Empty>
          <EmptyMedia variant="icon">
            <NetworkIcon />
          </EmptyMedia>
          <EmptyHeader>
            <EmptyTitle>
              <T>No issues under these filters</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>Adjust your filters or create a new idea to build out the dependency graph.</T>
            </EmptyDescription>
          </EmptyHeader>
          {search.clarity ? (
            <EmptyContent>
              <Button variant="outline" onClick={() => updateSearch({ clarity: undefined })}>
                <T>Clear filter</T>
              </Button>
            </EmptyContent>
          ) : null}
        </Empty>
      ) : (
        <IssueGraphView
          entries={visibleEntries}
          graph={
            search.clarity === undefined
              ? dependencyGraph
              : buildIssueDependencyGraph(
                  visibleEntries.map((entry) => ({
                    id: boardEntryId(entry),
                    scope: entry.scope,
                    key: entry.key,
                    displayKey: entry.displayKey,
                    state: entry.state,
                    labels: entry.labels,
                    plan: entry.plan,
                  })),
                )
          }
          selectedId={selectedBoardId}
          showScope={multiScope}
          busyDependency={busyDependency}
          onSelect={selectEntry}
          onIntent={prefetchEntry}
          onAddDependency={(blocker, blocked) => void changeDependency(blocker, blocked, "add")}
          onRemoveDependency={(blocker, blocked) =>
            void changeDependency(blocker, blocked, "remove")
          }
        />
      )}
    </div>
  ) : (
    <div className="flex flex-col gap-6">
      {list.error ? (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-warning/30 bg-warning-surface px-3 py-2 text-xs">
          <span>
            <T>
              <Var>{list.error}</Var> Showing the issues that loaded.
            </T>
          </span>
          <Button size="xs" variant="outline" onClick={list.retry}>
            <T>Retry</T>
          </Button>
        </div>
      ) : null}
      {visibleGroups.map((group) => {
        const presentation = issueTrackerPresentation(group.tracker.tracker);
        const showScope = new Set(group.rows.map((row) => row.scope.toLowerCase())).size > 1;
        return (
          <section key={issueTrackerKey(group.tracker)} className="flex flex-col gap-1">
            <h2 className="flex min-w-0 items-center gap-1.5 whitespace-nowrap px-3 text-xs font-medium text-muted-foreground">
              <presentation.Icon aria-hidden className="size-3.5 shrink-0" />
              <span className="shrink-0">{presentation.providerName}</span>
              <span className="min-w-0 truncate font-normal">
                {presentation.providerName.toLowerCase() !== group.tracker.host
                  ? `· ${group.tracker.host} `
                  : null}
                ·{" "}
                {gt`${plural(
                  { count: group.tracker.projectCount },
                  {
                    one: part`${{ count: group.tracker.projectCount }} project`,
                    other: part`${{ count: group.tracker.projectCount }} projects`,
                  },
                )}`}
              </span>
            </h2>
            {!group.tracker.configured ? (
              <p className="px-3 text-sm text-muted-foreground">
                {group.tracker.detail === null
                  ? gt`This tracker cannot be read right now.`
                  : issueTrackerDetailText(group.tracker.detail, resolve)}
              </p>
            ) : null}
            {group.errors.map((error) => (
              <p
                key={`${error.environmentId}:${error.projectTitle}`}
                className="px-3 text-xs text-destructive"
              >
                {error.projectTitle}: {error.message}
              </p>
            ))}
            {group.tracker.configured && group.rows.length === 0 && group.errors.length === 0 ? (
              <p className="px-3 text-sm text-muted-foreground">
                {debouncedQuery ? (
                  <T>Nothing matches that.</T>
                ) : (
                  <T>No issues under these filters.</T>
                )}
              </p>
            ) : null}
            {group.rows.map((row) => {
              return (
                <IssueRow
                  key={`${row.environmentId}:${issueEntryKey(row)}`}
                  entry={row}
                  selected={row === panelListEntry}
                  showScope={showScope}
                  showTracker={showTracker}
                  {...(capableEnvironments.length > 1 && environmentLabels.has(row.environmentId)
                    ? { environmentLabel: environmentLabels.get(row.environmentId) }
                    : {})}
                  onSelect={selectEntry}
                  onIntent={prefetchEntry}
                />
              );
            })}
            {group.more.map((environmentId) => {
              const page = held.get(environmentId);
              const moreFailure = page ? issueMoreFailureForHost(page, group.tracker.host) : null;
              return (
                <Fragment key={environmentId}>
                  {moreFailure === null ? null : (
                    <p className="px-3 text-xs text-destructive">{moreFailure}</p>
                  )}
                  <Button
                    size="sm"
                    variant="ghost-muted"
                    className="self-start"
                    disabled={loadingMore !== null}
                    onClick={() => void loadMore(environmentId, group.tracker.host)}
                  >
                    {loadingMore === `${environmentId} ${group.tracker.host}` ? (
                      <T>Loading…</T>
                    ) : moreFailure === null ? (
                      <T>Load more</T>
                    ) : (
                      <T>Retry</T>
                    )}
                  </Button>
                </Fragment>
              );
            })}
          </section>
        );
      })}
    </div>
  );

  return (
    <SidebarInset
      {...workspaceAreaProps("issues", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="relative flex min-h-0 flex-1">
        <div className="@container/issue-list flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background">
          <WorkspacePageHeader
            electron={isElectron}
            reserveNativeControls={!rightPanelState.isOpen}
            className="relative bg-background"
          >
            <WorkspaceBreadcrumb ariaLabel={gt`Issues breadcrumb`}>
              <WorkspaceBreadcrumbItem current>
                <h1 className="truncate">
                  <T context="page title, list of issues">Issues</T>
                </h1>
              </WorkspaceBreadcrumbItem>
            </WorkspaceBreadcrumb>
            <div className="min-w-0 flex-1" />
            <div
              className="flex items-center gap-1 [-webkit-app-region:no-drag]"
              data-workspace-titlebar-controls
            >
              <PanelLayoutControls
                showTerminalControl={false}
                showThreadPanelControl={false}
                terminalAvailable={false}
                terminalOpen={false}
                terminalShortcutLabel={null}
                threadPanelOpen={false}
                threadPanelPresentation="inline"
                threadPanelShortcutLabel={null}
                onToggleThreadPanel={() => undefined}
                rightPanelAvailable={panelSurface !== null}
                rightPanelOpen={rightPanelState.isOpen}
                rightPanelShortcutLabel={shortcutLabelForCommand(keybindings, "rightPanel.toggle")}
                rightPanelUnavailableLabel={gt`Select an issue first`}
                onToggleTerminal={() => undefined}
                onToggleRightPanel={toggleRightPanel}
              />
            </div>
          </WorkspacePageHeader>

          <div
            className={cn(
              "min-h-0 flex-1",
              activeView === "list"
                ? "topbar-scroll-fade scrollbar-gutter-both overflow-y-auto"
                : "flex flex-col overflow-hidden",
            )}
          >
            <WorkspacePageContainer
              width="expanded"
              className={cn(
                activeView === "list"
                  ? "min-h-full gap-4"
                  : "h-full min-h-0 max-w-none gap-3 overflow-hidden pb-4",
              )}
            >
              <div className="flex flex-wrap items-center gap-2">
                <ToggleGroup
                  value={[activeView]}
                  onValueChange={(next) => {
                    const picked = next[0] as IssuePageView | undefined;
                    if (!picked) return;
                    updateSearch({ view: picked === "list" ? undefined : picked });
                  }}
                >
                  <ToggleGroupItem value="list" aria-label={gt`List view`}>
                    <ListIcon aria-hidden className="size-3.5" />
                    <T context="issue view mode">List</T>
                  </ToggleGroupItem>
                  <ToggleGroupItem value="board" aria-label={gt`Board view`}>
                    <KanbanIcon aria-hidden className="size-3.5" />
                    <T context="issue view mode">Board</T>
                  </ToggleGroupItem>
                  <ToggleGroupItem value="graph" aria-label={gt`Dependency graph view`}>
                    <NetworkIcon aria-hidden className="size-3.5" />
                    <T context="issue view mode">Graph</T>
                  </ToggleGroupItem>
                </ToggleGroup>
                <div className="min-w-0 basis-full @lg/issue-list:min-w-48 @lg/issue-list:basis-0 @lg/issue-list:flex-1">
                  <PullRequestSearchInput
                    value={search.q ?? ""}
                    label={gt`Search issues`}
                    placeholder={gt`Search issues`}
                    busy={
                      (search.q ?? "") !== debouncedQuery ||
                      (debouncedQuery.length > 0 && list.isPending)
                    }
                    onChange={(q) => updateSearch({ q: q || undefined })}
                    onSubmit={(q) => updateSearch({ q: q || undefined })}
                  />
                </div>
                <PullRequestCompactFilterMenu
                  label={gt`Sort issues`}
                  triggerIcon={<ArrowDownUpIcon aria-hidden className="size-4" />}
                  triggerLabel={gt({ context: "verb, button that sorts a list" })`Sort`}
                  outlined
                  value={search.order ?? "updated"}
                  options={resolveFilterOptions(SORT_OPTIONS, resolve)}
                  onChange={(order) =>
                    updateSearch({ order: order === "created" ? "created" : undefined })
                  }
                />
                <IssueFiltersMenu
                  state={search.status}
                  stateOptions={resolveFilterOptions(STATE_TABS, resolve)}
                  onState={(status) => updateSearch({ status })}
                  involvement={search.who}
                  involvementOptions={resolveFilterOptions(INVOLVEMENT_TABS, resolve)}
                  onInvolvement={(who) => updateSearch({ who })}
                  scopes={filterScopes}
                  labels={search.label ?? []}
                  onLabels={(label) => updateSearch({ label })}
                  assignee={search.assignee}
                  onAssignee={(assignee) => updateSearch({ assignee })}
                  projects={filterProjects}
                  hiddenProjects={hiddenProjects}
                  onHiddenProjects={(hideProjects) => updateSearch({ hideProjects })}
                />
                <SavedViewsMenu
                  kind={ISSUE_SAVED_VIEWS}
                  preferences={search}
                  onApply={(view) =>
                    // Explicit clears replace the old list scope; the selected issue stays open.
                    updateSearch({
                      who: view.who,
                      status: view.status,
                      hideProjects: view.hideProjects,
                      host: view.host,
                      q: view.q,
                      label: view.label,
                      assignee: view.assignee,
                      order: view.order,
                      view: view.view,
                      clarity: view.clarity,
                    })
                  }
                />
                {hostOptions.length > 1 ? (
                  <FilterMenu
                    label={gt`Filter by tracker`}
                    value={search.host ?? ""}
                    options={hostOptions}
                    onChange={(host) => updateSearch({ host: host || undefined })}
                  />
                ) : null}
                {writableScopes.length > 0 ? (
                  <Button
                    variant="default"
                    onClick={() => setCreateDialog({ open: true, stage: "idea" })}
                  >
                    <PlusIcon aria-hidden className="size-3.5" />
                    <T>New idea</T>
                  </Button>
                ) : null}
                <Button
                  size="icon"
                  variant="outline"
                  aria-label={gt`Refresh issues`}
                  onClick={list.refresh}
                  disabled={list.isPending}
                >
                  <RefreshIcon size="md" refreshing={list.isPending} />
                </Button>
              </div>
              {allEntries.length > 0 ? (
                <div
                  className="flex flex-wrap items-center gap-1.5"
                  aria-label={gt`Planning readiness summary`}
                >
                  <button
                    type="button"
                    aria-pressed={search.clarity === "needs-clarification"}
                    onClick={() =>
                      updateSearch({
                        clarity:
                          search.clarity === "needs-clarification"
                            ? undefined
                            : "needs-clarification",
                      })
                    }
                    className={cn(
                      "inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors",
                      search.clarity === "needs-clarification"
                        ? "border-warning/60 bg-warning-surface text-foreground"
                        : "border-border/70 bg-background text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                    )}
                  >
                    <CircleHelpIcon aria-hidden className="size-3.5 text-warning" />
                    <T>Needs discussion</T>
                    <span className="tabular-nums opacity-80">{needsClarificationCount}</span>
                  </button>
                  <button
                    type="button"
                    aria-pressed={search.clarity === "ready"}
                    onClick={() =>
                      updateSearch({
                        clarity: search.clarity === "ready" ? undefined : "ready",
                      })
                    }
                    className={cn(
                      "inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors",
                      search.clarity === "ready"
                        ? "border-success/60 bg-success/10 text-foreground"
                        : "border-border/70 bg-background text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                    )}
                  >
                    <CircleDotIcon aria-hidden className="size-3.5 text-success" />
                    <T>Ready to build</T>
                    <span className="tabular-nums opacity-80">{readyCount}</span>
                  </button>
                  <button
                    type="button"
                    aria-pressed={search.clarity === "blocked"}
                    onClick={() =>
                      updateSearch({
                        clarity: search.clarity === "blocked" ? undefined : "blocked",
                      })
                    }
                    className={cn(
                      "inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors",
                      search.clarity === "blocked"
                        ? "border-destructive/60 bg-destructive/10 text-foreground"
                        : "border-border/70 bg-background text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                    )}
                  >
                    <LockIcon aria-hidden className="size-3.5 text-destructive" />
                    <T>Blocked</T>
                    <span className="tabular-nums opacity-80">{blockedCount}</span>
                  </button>
                  {search.clarity ? (
                    <Button
                      size="xs"
                      variant="ghost-muted"
                      onClick={() => updateSearch({ clarity: undefined })}
                    >
                      <XIcon aria-hidden className="size-3" />
                      <T>Clear</T>
                    </Button>
                  ) : null}
                </div>
              ) : null}
              {listBody}
            </WorkspacePageContainer>
          </div>
          {createDialog.open ? (
            <IssueCreateDialog
              open={createDialog.open}
              onOpenChange={(open) => setCreateDialog((prev) => ({ ...prev, open }))}
              scopes={writableScopes}
              entries={allEntries}
              initialStage={createDialog.stage}
              onCreated={(created) => selectEntry(created)}
            />
          ) : null}
        </div>

        {presence.present &&
        renderedSurface &&
        panelEnvironmentId !== null &&
        rightPanelRef !== null ? (
          <RightPanelTabs
            ref={rightPanelTabsRef}
            mode="inline"
            open={rightPanelState.isOpen}
            keybindings={keybindings}
            getShortcutContext={getShortcutContext}
            widthStorageKey="t3code:issue-panel-width"
            defaultWidth={typeof window === "undefined" ? 640 : Math.floor(window.innerWidth / 2)}
            surfaces={presence.value?.surfaces ?? []}
            environmentId={panelEnvironmentId}
            activeSurfaceId={renderedSurface.id}
            pendingSurfaceIds={EMPTY_SET}
            previewSessions={EMPTY_RECORD}
            desktopByTabId={EMPTY_RECORD}
            terminalLabelsById={EMPTY_MAP}
            onActivate={(surface) => {
              useRightPanelStore.getState().activateSurface(rightPanelRef, surface.id);
              selectSurfaceInUrl(surface);
            }}
            onCloseSurface={(surface) => closeSurfaces([surface])}
            onCloseSelectedSurfaces={closeSurfaces}
            onCloseOtherSurfaces={(surface) => {
              useRightPanelStore.getState().closeOtherSurfaces(rightPanelRef, surface.id);
              selectSurfaceInUrl(surface);
            }}
            onCloseSurfacesToRight={(surface) => {
              useRightPanelStore.getState().closeSurfacesToRight(rightPanelRef, surface.id);
              selectSurfaceInUrl(
                selectActiveRightPanelSurface(
                  useRightPanelStore.getState().byThreadKey,
                  rightPanelRef,
                ),
              );
            }}
            onCloseAllSurfaces={() => {
              useRightPanelStore.getState().closeAllSurfaces(rightPanelRef);
              selectSurfaceInUrl(null);
            }}
            onMoveSurfaces={(surfaceIds, targetId) =>
              useRightPanelStore.getState().moveSurfaces(rightPanelRef, surfaceIds, targetId)
            }
            onCopyFilePath={() => undefined}
            onAddBrowser={() => undefined}
            onAddBrowserInProfile={() => undefined}
            onAddTerminal={() => undefined}
            onAddDiff={() => undefined}
            onAddFiles={() => undefined}
            onAddPullRequest={() => undefined}
            onAddPullRequests={() => undefined}
            onAddDevice={() => undefined}
            browserAvailable={false}
            terminalAvailable={false}
            diffAvailable={false}
            filesAvailable={false}
            pullRequestAvailable={false}
            pullRequestsAvailable={false}
            deviceAvailable={false}
          >
            <PullRequestMarkdownPanelContext value={rightPanelRef}>
              {renderedSurface.kind === "issue" ? (
                <IssueDetailPanel
                  key={`${panelEnvironmentId}:${renderedSurface.id}`}
                  environmentId={panelEnvironmentId}
                  listEntry={panelListEntry}
                  boardEntries={allEntries}
                  reference={issuePanelReference({
                    projectId: renderedSurface.projectId as ProjectId,
                    tracker: renderedSurface.tracker as IssueTrackerKind,
                    host: renderedSurface.host,
                    scope: renderedSurface.scope,
                    key: renderedSurface.key,
                  })}
                  onStartThread={(prompt) => {
                    void handleNewThread(
                      scopeProjectRef(panelEnvironmentId, renderedSurface.projectId as ProjectId),
                      { prompt },
                    );
                  }}
                  onSelectPullRequest={(reference) => {
                    useRightPanelStore.getState().openPullRequest(rightPanelRef, {
                      projectId: reference.projectId,
                      repository: reference.repository,
                      number: reference.number,
                      ...(reference.host === undefined ? {} : { host: reference.host }),
                      environmentId: panelEnvironmentId,
                    });
                  }}
                  onSelectIssue={({ host, ...reference }) =>
                    selectEntry({
                      ...reference,
                      ...(host === undefined ? {} : { host }),
                      environmentId: panelEnvironmentId,
                    })
                  }
                />
              ) : (
                <PullRequestDetailPanel
                  key={renderedSurface.id}
                  getShortcutContext={getShortcutContext}
                  shortcutsEnabled={panelSurface?.id === renderedSurface.id}
                  environmentId={panelEnvironmentId}
                  reference={{
                    projectId: (renderedSurface as PullRequestSurface).projectId as ProjectId,
                    repository: (renderedSurface as PullRequestSurface).repository,
                    number: (renderedSurface as PullRequestSurface).number,
                    ...((renderedSurface as PullRequestSurface).host
                      ? { host: (renderedSurface as PullRequestSurface).host }
                      : {}),
                  }}
                />
              )}
            </PullRequestMarkdownPanelContext>
          </RightPanelTabs>
        ) : null}
      </div>
    </SidebarInset>
  );
}

function FilterMenu<Value extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: Value;
  options: ReadonlyArray<PullRequestFilterOption<Value>>;
  onChange: (value: Value) => void;
}) {
  const current = options.find((option) => option.value === value) ?? options[0];
  if (!current) return null;
  return (
    <Menu>
      <MenuTrigger aria-label={`${label}: ${current.label}`} render={<Button variant="outline" />}>
        <PullRequestFilterOptionIcon option={current} />
        <span className="truncate">{current.label}</span>
      </MenuTrigger>
      <MenuPopup align="start">
        <MenuRadioGroup value={value} onValueChange={(next) => onChange(next as Value)}>
          {options.map((option) => (
            <MenuRadioItem
              key={option.value}
              value={option.value}
              disabled={option.unavailable !== undefined}
            >
              <span className="flex min-w-0 items-center gap-2">
                <PullRequestFilterOptionIcon option={option} />
                <span className="min-w-0 flex-1 truncate">{option.label}</span>
              </span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}
