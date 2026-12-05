import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  groupIssueRows,
  applyIssueContinuations,
  groupIssues,
  holdIssuePages,
  issueCursorsForHost,
  issueMoreFailureForHost,
  issueFilterScopes,
  issueTrackerKey,
  createIssuePageRereader,
  standaloneScopeTrackers,
  type HeldIssuePage,
  type IssueListGroupBy,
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
  IssueTrackerAccountId,
  IssueTrackerKind,
  IssueTrackerSummary,
  ProjectId,
} from "@t3tools/contracts";
import {
  issueScopeSelected,
  issueScopeSelection,
  issueScopeWorkspaceSelected,
} from "@t3tools/contracts";
import { useNavigate, useSearch } from "@tanstack/react-router";
import {
  ArrowDownUpIcon,
  AtSignIcon,
  CalendarArrowDownIcon,
  ChevronDownIcon,
  CircleCheckIcon,
  CircleDotIcon,
  ClockIcon,
  FolderGit2Icon,
  LayersIcon,
  PenLineIcon,
  Plug2Icon,
  UserCheckIcon,
  UserIcon,
  UsersIcon,
} from "lucide-react";
import { Atom } from "effect/reactivity";
import { msg, T, useGT, useMessages, Var, plural, part } from "gt-react";
import {
  Fragment,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { RefreshIcon } from "~/components/ui/refresh-icon";
import { IssueDetailPanel } from "~/components/issue/IssueDetailPanel";
import { IssueRow, type IssueRowTarget } from "~/components/issue/IssueRow";
import {
  issuePanelReference,
  useIssueIntentPrefetch,
} from "~/components/issue/useIssueIntentPrefetch";
import {
  issueListPreferences,
  writeIssueListPreferences,
  type IssueListPreferences,
} from "~/components/issue/issueListPreferences";
import {
  IssueGlyph,
  IssueStateGlyph,
  issueTrackerPresentation,
} from "~/components/issue/issuePresentation";
import { PullRequestDetailPanel } from "~/components/pullRequest/PullRequestDetailPanel";
import { PullRequestMarkdownPanelContext } from "~/components/pullRequest/PullRequestMarkdown";
import { PullRequestListGhost } from "~/components/pullRequest/PullRequestGhosts";
import {
  PullRequestFilterOptionIcon,
  pullRequestProjectKey,
  PullRequestSearchInput,
  type PullRequestFilterOption,
} from "~/components/pullRequest/PullRequestListFilters";
import { PullRequestActorAvatar } from "~/components/pullRequest/pullRequestPresentation";
import { m, type MessageResolver, type Unresolved } from "~/i18n/messages";
import { resolveFilterOptions } from "../pullRequest/pullRequestListOptions";
import { IssueFiltersMenu } from "./IssueListFilterPickers";
import {
  issueAccountFromUrl,
  issueAccountToUrl,
  issueFilterProjects,
  issueListTargets,
  issueProjectKeys,
} from "./issuesSearch.logic";
import { ISSUE_SAVED_VIEWS } from "./issueSavedViews";
import { SavedViewsMenu } from "~/components/SavedViewsMenu";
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
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemDetail,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSearchInput,
  MenuSeparator,
  MenuTrigger,
} from "~/components/ui/menu";
import { SidebarInset } from "~/components/ui/sidebar";
import { isCommandPaletteOpen } from "~/commandPaletteBus";
import { isElectron } from "~/env";
import { useLiveRefresh } from "~/hooks/useLiveRefresh";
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
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useProjects } from "~/state/entities";
import { useEnvironments, useIssuesSupported } from "~/state/environments";
import { issueEnvironment, useIssueList } from "~/state/issues";
import { useDebouncedValue } from "~/state/queries";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR } from "~/components/chat/composerFocusRedirect";

export interface IssuesSearch extends IssueListPreferences {
  readonly selectedEnvironmentId?: EnvironmentId | undefined;
  readonly selectedProjectId?: ProjectId | undefined;
  /** Part of the panel tab's identity, so a link reopens the tab a row press opened. */
  readonly selectedHost?: string | undefined;
  /**
   * The issue's account, so a link opens the same workspace's issue: absent when the project's
   * binding decides, `_` for a tracker's first account, otherwise the account id.
   */
  readonly selectedAccountId?: string | undefined;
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
  const navigate = useNavigate({ from: "/issues" });
  const search = useSearch({ from: "/_chat/issues" });
  const { environments } = useEnvironments();
  const projects = useProjects();
  const issuesSupported = useIssuesSupported();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);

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
    ...(search.scopes?.length ? { scopes: search.scopes } : {}),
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
  const groupBy: IssueListGroupBy = search.groupBy ?? "tracker";
  const rowGroups =
    groupBy === "tracker" ? [] : groupIssueRows(groups, groupBy, search.order ?? "updated");
  const filterScopes = issueFilterScopes(
    shown,
    projects.filter((project) => !hiddenProjects.has(pullRequestProjectKey(project))),
  );

  const currentScopeTrackers = standaloneScopeTrackers(held);
  const currentTrackers = [...held.values()].flatMap((page) => page.answer.trackers);
  const [cachedTrackers, setCachedTrackers] = useState<{
    readonly trackers: ReadonlyArray<IssueTrackerSummary>;
    readonly scopeTrackers: ReadonlyArray<IssueTrackerSummary>;
  }>({ trackers: [], scopeTrackers: [] });

  const visibleTrackers =
    currentTrackers.length > 0 ? currentTrackers : list.isPending ? cachedTrackers.trackers : [];
  const scopeTrackers =
    currentScopeTrackers.length > 0
      ? currentScopeTrackers
      : list.isPending
        ? cachedTrackers.scopeTrackers
        : [];
  const standaloneFallbackTrackers = visibleTrackers.filter(
    (tracker) => tracker.scopeNoun !== undefined,
  );
  const activeScopeTracker = (() => {
    if (chosenHost) {
      return (
        scopeTrackers.find((tracker) => tracker.host.toLowerCase() === chosenHost) ??
        ((search.scopes?.length ?? 0) > 0
          ? (standaloneFallbackTrackers.find(
              (tracker) => tracker.host.toLowerCase() === chosenHost,
            ) ?? null)
          : null)
      );
    }
    // Remembered picks keep their picker, so they can be seen and cleared once another tracker
    // also offers projects or the selected project is gone.
    if (search.scopes !== undefined && search.scopes.length > 0) {
      const picked = search.scopes;
      const owners = new Map<string, IssueTrackerSummary>();
      for (const tracker of [...standaloneFallbackTrackers, ...scopeTrackers]) {
        if (
          issueScopeWorkspaceSelected(picked, tracker.workspace) ||
          tracker.availableScopes?.some(
            (scope) =>
              issueScopeWorkspaceSelected(picked, scope.workspace) ||
              issueScopeSelected(picked, scope.key, scope.workspace),
          )
        ) {
          owners.set(issueTrackerKey(tracker), tracker);
        }
      }
      if (owners.size === 1) return owners.values().next().value ?? null;
    }
    if (scopeTrackers.length === 1) return scopeTrackers[0] ?? null;
    if ((search.scopes?.length ?? 0) > 0 && standaloneFallbackTrackers.length === 1) {
      return standaloneFallbackTrackers[0] ?? null;
    }
    return null;
  })();

  const hostOptions = hostOptionsFor(visibleTrackers, search.host, resolve);

  const updateSearch = (patch: { [Key in keyof IssuesSearch]?: IssuesSearch[Key] | undefined }) => {
    if (currentTrackers.length > 0) {
      setCachedTrackers({ trackers: currentTrackers, scopeTrackers: currentScopeTrackers });
    }
    const merged = { ...search, ...patch };
    const next: IssuesSearch = {
      who: merged.who ?? search.who,
      status: merged.status ?? search.status,
      ...(merged.hideProjects?.length ? { hideProjects: merged.hideProjects } : {}),
      ...(merged.host ? { host: merged.host } : {}),
      ...(merged.scopes?.length ? { scopes: merged.scopes } : {}),
      q: merged.q || undefined,
      ...(merged.label?.length ? { label: merged.label } : {}),
      ...(merged.assignee ? { assignee: merged.assignee } : {}),
      ...(merged.order ? { order: merged.order } : {}),
      ...(merged.groupBy ? { groupBy: merged.groupBy } : {}),
      ...(merged.selectedEnvironmentId
        ? { selectedEnvironmentId: merged.selectedEnvironmentId }
        : {}),
      ...(merged.selectedProjectId ? { selectedProjectId: merged.selectedProjectId } : {}),
      ...(merged.selectedHost ? { selectedHost: merged.selectedHost } : {}),
      ...(merged.selectedAccountId ? { selectedAccountId: merged.selectedAccountId } : {}),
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
    selectedAccountId: undefined,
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
            selectedAccountId: issueAccountToUrl(surface.accountId),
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
      selectedAccountId: issueAccountToUrl(entry.accountId),
      tracker: entry.tracker,
      scope: entry.scope,
      key: entry.key,
    });
  };

  // A link into the page names an issue before any row was pressed.
  const urlNamedIssueRef = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the URL-linked issue into the right panel store, hiding it when history clears the selection
  useEffect(() => {
    const wasNamed = urlNamedIssueRef.current;
    urlNamedIssueRef.current = false;
    if (rightPanelRef === null) return;
    if (!search.tracker || !search.scope || !search.key || !search.selectedProjectId) {
      // Back past the first selection: hide the issue, keeping its tab and any open pull request.
      const store = useRightPanelStore.getState();
      const active = selectActiveRightPanelSurface(store.byThreadKey, rightPanelRef);
      if (wasNamed && active?.kind === "issue") store.close(rightPanelRef);
      return;
    }
    urlNamedIssueRef.current = true;
    useRightPanelStore.getState().openIssue(rightPanelRef, {
      ...(search.selectedEnvironmentId === undefined
        ? {}
        : { environmentId: search.selectedEnvironmentId }),
      projectId: search.selectedProjectId,
      ...(search.selectedHost === undefined ? {} : { host: search.selectedHost }),
      ...(search.selectedAccountId === undefined
        ? {}
        : { accountId: issueAccountFromUrl(search.selectedAccountId) }),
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
    search.selectedAccountId,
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

  const showTracker = groups.length > 1;
  const noneAnswered = list.answers.length === 0;

  const renderRow = (row: (typeof groups)[number]["rows"][number], showScope: boolean) => {
    const key = issueEntryKey(row);
    return (
      <IssueRow
        key={`${row.environmentId}:${key}`}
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
  };

  const renderMore = (host: string, environmentIds: ReadonlyArray<EnvironmentId>) =>
    environmentIds.map((environmentId) => {
      const page = held.get(environmentId);
      const moreFailure = page ? issueMoreFailureForHost(page, host) : null;
      return (
        <Fragment key={`${host}:${environmentId}`}>
          {moreFailure === null ? null : (
            <p className="px-3 text-xs text-destructive">{moreFailure}</p>
          )}
          <Button
            size="sm"
            variant="ghost-muted"
            className="self-start"
            disabled={loadingMore !== null}
            onClick={() => void loadMore(environmentId, host)}
          >
            {loadingMore === `${environmentId} ${host}` ? (
              <T>Loading…</T>
            ) : moreFailure === null ? (
              <T>Load more</T>
            ) : (
              <T>Retry</T>
            )}
          </Button>
        </Fragment>
      );
    });

  const projectGroupLabel = (() => {
    if (activeScopeTracker !== null && (chosenHost || groups.length <= 1)) {
      const provider = issueTrackerPresentation(activeScopeTracker.tracker).providerName;
      return activeScopeTracker.scopeNoun === "team"
        ? gt`${{ provider }} team`
        : gt`${{ provider }} project`;
    }
    return gt({ context: "issue grouping option" })`Project`;
  })();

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
      {groupBy === "tracker" ? (
        groups.map((group) => {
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
                  {group.tracker.scopeNoun === "team"
                    ? gt`${plural(
                        { count: group.tracker.projectCount },
                        {
                          one: part`${{ count: group.tracker.projectCount }} team`,
                          other: part`${{ count: group.tracker.projectCount }} teams`,
                        },
                      )}`
                    : gt`${plural(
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
              {group.rows.map((row) => renderRow(row, showScope))}
              {renderMore(group.tracker.host, group.more)}
            </section>
          );
        })
      ) : (
        <>
          {groups.map((group) => (
            <Fragment key={`notices:${issueTrackerKey(group.tracker)}`}>
              {!group.tracker.configured ? (
                <p className="px-3 text-sm text-muted-foreground">
                  {issueTrackerPresentation(group.tracker.tracker).providerName}:{" "}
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
            </Fragment>
          ))}
          {rowGroups.length === 0 &&
          groups.some((group) => group.tracker.configured) &&
          groups.every((group) => group.errors.length === 0) ? (
            <p className="px-3 text-sm text-muted-foreground">
              {debouncedQuery ? (
                <T>Nothing matches that.</T>
              ) : (
                <T>No issues under these filters.</T>
              )}
            </p>
          ) : null}
          {rowGroups.map((rowGroup) => {
            const presentation =
              rowGroup.tracker !== undefined ? issueTrackerPresentation(rowGroup.tracker) : null;
            const showScope =
              groupBy !== "project" &&
              new Set(rowGroup.rows.map((row) => row.scope.toLowerCase())).size > 1;
            return (
              <section key={rowGroup.key} className="flex flex-col gap-1">
                <h2 className="flex min-w-0 items-center gap-1.5 whitespace-nowrap px-3 text-xs font-medium text-muted-foreground">
                  {rowGroup.kind === "project" && presentation !== null ? (
                    <presentation.Icon aria-hidden className="size-3.5 shrink-0" />
                  ) : rowGroup.kind === "status" && rowGroup.state !== undefined ? (
                    <IssueStateGlyph state={rowGroup.state} className="size-3.5" />
                  ) : rowGroup.kind === "assignee" ? (
                    rowGroup.assignee ? (
                      <PullRequestActorAvatar actor={rowGroup.assignee} />
                    ) : (
                      <UserIcon aria-hidden className="size-3.5 shrink-0" />
                    )
                  ) : null}
                  <span className="truncate">
                    {rowGroup.kind === "assignee" && rowGroup.assignee === null ? (
                      <T>Unassigned</T>
                    ) : (
                      rowGroup.label
                    )}
                  </span>
                  <span className="shrink-0 font-normal">
                    {rowGroup.sublabel ? `· ${rowGroup.sublabel} ` : null}· {rowGroup.rows.length}
                  </span>
                </h2>
                {rowGroup.rows.map((row) => renderRow(row, showScope))}
              </section>
            );
          })}
          {groups.map((group) =>
            group.more.length > 0 ? (
              <div key={`more:${issueTrackerKey(group.tracker)}`} className="flex flex-col gap-1">
                {renderMore(group.tracker.host, group.more)}
              </div>
            ) : null,
          )}
        </>
      )}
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

          <div className="topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
            <WorkspacePageContainer width="expanded" className="min-h-full gap-4">
              <div className="flex flex-wrap items-center gap-2">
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
                <SortAndGroupMenu
                  sort={search.order ?? "updated"}
                  sortOptions={resolveFilterOptions(SORT_OPTIONS, resolve)}
                  onSort={(order) =>
                    updateSearch({ order: order === "created" ? "created" : undefined })
                  }
                  groupBy={groupBy}
                  projectGroupLabel={projectGroupLabel}
                  onGroupBy={(next) =>
                    updateSearch({ groupBy: next === "tracker" ? undefined : next })
                  }
                />
                <IssueFiltersMenu
                  state={search.status}
                  stateOptions={resolveFilterOptions(STATE_TABS, resolve)}
                  onState={(status) => updateSearch({ status })}
                  involvement={search.who}
                  involvementOptions={resolveFilterOptions(INVOLVEMENT_TABS, resolve)}
                  onInvolvement={(who) =>
                    updateSearch(who === "assigned" ? { who, assignee: undefined } : { who })
                  }
                  scopes={filterScopes}
                  labels={search.label ?? []}
                  onLabels={(label) => updateSearch({ label })}
                  assignee={search.assignee}
                  onAssignee={(assignee) =>
                    updateSearch(
                      assignee !== undefined && search.who === "assigned"
                        ? { assignee, who: "all" }
                        : { assignee },
                    )
                  }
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
                      scopes: view.scopes,
                      q: view.q,
                      label: view.label,
                      assignee: view.assignee,
                      order: view.order,
                      groupBy: view.groupBy,
                    })
                  }
                />
                {hostOptions.length > 1 ? (
                  <FilterMenu
                    label={gt`Filter by tracker`}
                    value={search.host ?? ""}
                    options={hostOptions}
                    onChange={(host) =>
                      updateSearch({ host: host || undefined, scopes: undefined })
                    }
                  />
                ) : null}
                {activeScopeTracker !== null ? (
                  <ScopeFilterMenu
                    tracker={activeScopeTracker}
                    selected={search.scopes ?? []}
                    onChange={(scopes) => updateSearch({ scopes })}
                  />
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
              {listBody}
            </WorkspacePageContainer>
          </div>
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
                  reference={issuePanelReference({
                    projectId: renderedSurface.projectId as ProjectId,
                    tracker: renderedSurface.tracker as IssueTrackerKind,
                    host: renderedSurface.host,
                    ...(renderedSurface.accountId !== undefined
                      ? { accountId: renderedSurface.accountId as IssueTrackerAccountId | null }
                      : {}),
                    scope: renderedSurface.scope,
                    key: renderedSurface.key,
                  })}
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

function SortAndGroupMenu({
  sort,
  sortOptions,
  onSort,
  groupBy,
  projectGroupLabel,
  onGroupBy,
}: {
  sort: IssueListSort;
  sortOptions: ReadonlyArray<PullRequestFilterOption<IssueListSort>>;
  onSort: (sort: IssueListSort) => void;
  groupBy: IssueListGroupBy;
  projectGroupLabel: string;
  onGroupBy: (groupBy: IssueListGroupBy) => void;
}) {
  const gt = useGT();
  const currentSort = sortOptions.find((option) => option.value === sort) ?? sortOptions[0];
  const groupOptions: ReadonlyArray<PullRequestFilterOption<IssueListGroupBy>> = [
    { value: "tracker", label: gt`Tracker`, Icon: Plug2Icon },
    { value: "project", label: projectGroupLabel, Icon: FolderGit2Icon },
    {
      value: "status",
      label: gt({ context: "issue grouping option" })`Status`,
      Icon: CircleDotIcon,
    },
    {
      value: "assignee",
      label: gt({ context: "issue grouping option" })`Assignee`,
      Icon: UserIcon,
    },
  ];
  return (
    <Menu>
      <MenuTrigger
        aria-label={
          currentSort ? gt`Sort issues: ${{ value: currentSort.label }}` : gt`Sort issues`
        }
        render={<Button variant="outline" />}
      >
        <ArrowDownUpIcon aria-hidden className="size-4" />
        <span>{gt({ context: "verb, button that sorts a list" })`Sort`}</span>
      </MenuTrigger>
      <MenuPopup align="start" side="bottom">
        <MenuGroup>
          <MenuGroupLabel>{gt({ context: "noun, sort menu section" })`Sort`}</MenuGroupLabel>
          <MenuRadioGroup value={sort} onValueChange={(next) => onSort(next as IssueListSort)}>
            {sortOptions.map((option) => (
              <MenuRadioItem key={option.value} value={option.value}>
                <span className="flex min-w-0 items-center gap-2">
                  <PullRequestFilterOptionIcon option={option} />
                  {option.label}
                </span>
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuGroup>
        <MenuSeparator />
        <MenuGroup>
          <MenuGroupLabel>{gt`Group by`}</MenuGroupLabel>
          <MenuRadioGroup
            value={groupBy}
            onValueChange={(next) => onGroupBy(next as IssueListGroupBy)}
          >
            {groupOptions.map((option) => (
              <MenuRadioItem key={option.value} value={option.value}>
                <span className="flex min-w-0 items-center gap-2">
                  <PullRequestFilterOptionIcon option={option} />
                  {option.label}
                </span>
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}

interface ScopeOption {
  /** What the list request names: `KEY@workspace`, or a remembered bare `KEY`. */
  readonly value: string;
  readonly key: string;
  readonly name: string;
  readonly workspace?: string | undefined;
}

function ScopeFilterMenu({
  tracker,
  selected,
  onChange,
}: {
  tracker: IssueTrackerSummary;
  selected: ReadonlyArray<string>;
  onChange: (scopes: ReadonlyArray<string> | undefined) => void;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const presentation = issueTrackerPresentation(tracker.tracker);
  const isTeam = tracker.scopeNoun === "team";
  // One choice per workspace's scope: two Jira sites' `ENG` projects are different projects.
  const available: ScopeOption[] = [];
  const knownValues = new Set<string>();
  const workspacesByKey = new Map<string, Set<string>>();
  for (const scope of tracker.availableScopes ?? []) {
    const value = issueScopeSelection(scope.key, scope.workspace);
    if (knownValues.has(value.toLowerCase())) continue;
    knownValues.add(value.toLowerCase());
    available.push({ value, key: scope.key, name: scope.name, workspace: scope.workspace });
    const workspaces = workspacesByKey.get(scope.key.toLowerCase()) ?? new Set<string>();
    workspaces.add((scope.workspace ?? "").toLowerCase());
    workspacesByKey.set(scope.key.toLowerCase(), workspaces);
  }
  const isChecked = (option: ScopeOption) =>
    issueScopeSelected(selected, option.key, option.workspace);
  // A remembered pick that matches no listed scope stays visible so it can be unchecked.
  const unmatched: ScopeOption[] = selected
    .filter(
      (value) =>
        !available.some((option) => issueScopeSelected([value], option.key, option.workspace)),
    )
    .map((value) => ({ value, key: value, name: value }));
  const allOptions = [...available, ...unmatched];
  const checkedOptions = [...available.filter(isChecked), ...unmatched];
  const orderedSelected = checkedOptions.map((option) => option.key);
  const ambiguous = (option: ScopeOption) =>
    option.workspace !== undefined &&
    (workspacesByKey.get(option.key.toLowerCase())?.size ?? 0) > 1;
  const needle = query.trim().toLowerCase();
  const visible = needle
    ? allOptions.filter(
        (scope) =>
          scope.name.toLowerCase().includes(needle) ||
          scope.key.toLowerCase().includes(needle) ||
          (scope.workspace?.toLowerCase().includes(needle) ?? false),
      )
    : allOptions;

  const allLabel = isTeam
    ? gt`All ${{ provider: presentation.providerName }} teams`
    : gt`All ${{ provider: presentation.providerName }} projects`;
  const triggerLabel =
    orderedSelected.length === 0
      ? allLabel
      : orderedSelected.length <= 2
        ? orderedSelected.join(", ")
        : isTeam
          ? gt`${plural(
              { count: orderedSelected.length },
              {
                one: part`${{ count: orderedSelected.length }} team`,
                other: part`${{ count: orderedSelected.length }} teams`,
              },
            )}`
          : gt`${plural(
              { count: orderedSelected.length },
              {
                one: part`${{ count: orderedSelected.length }} project`,
                other: part`${{ count: orderedSelected.length }} projects`,
              },
            )}`;
  const searchPlaceholder = isTeam
    ? gt`Search ${{ provider: presentation.providerName }} teams`
    : gt`Search ${{ provider: presentation.providerName }} projects`;
  const sourceLabel = tracker.workspace ?? presentation.providerName;

  // Picks are stored per workspace; a remembered bare key becomes the choices it covered.
  const toggleScope = (option: ScopeOption, checked: boolean) => {
    const next = new Set(checkedOptions.map((scope) => scope.value.toLowerCase()));
    if (checked) next.add(option.value.toLowerCase());
    else next.delete(option.value.toLowerCase());
    const ordered = allOptions
      .filter((scope) => next.has(scope.value.toLowerCase()))
      .map((scope) => scope.value);
    onChange(ordered.length > 0 ? ordered : undefined);
  };

  return (
    <Menu
      onOpenChange={(open) => {
        if (!open) setQuery("");
      }}
    >
      <MenuTrigger
        aria-label={
          isTeam
            ? gt`Filter ${{ provider: presentation.providerName }} teams: ${{ value: triggerLabel }}`
            : gt`Filter ${{ provider: presentation.providerName }} projects: ${{ value: triggerLabel }}`
        }
        render={<Button variant="outline" />}
      >
        <presentation.Icon aria-hidden className="size-4 shrink-0" />
        <span className="truncate">{triggerLabel}</span>
        <ChevronDownIcon aria-hidden className="size-3 shrink-0 text-muted-foreground/70" />
      </MenuTrigger>
      <MenuPopup align="end" side="bottom">
        <MenuSearchInput
          autoFocus
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
          placeholder={searchPlaceholder}
          aria-label={searchPlaceholder}
        />
        {needle.length === 0 ? (
          <>
            <MenuCheckboxItem
              closeOnClick={false}
              checked={orderedSelected.length === 0}
              onCheckedChange={() => onChange(undefined)}
            >
              <span className="truncate">{allLabel}</span>
            </MenuCheckboxItem>
            <MenuSeparator />
          </>
        ) : null}
        {visible.length === 0 ? (
          <MenuItem disabled>
            {isTeam ? gt`No matching teams.` : gt`No matching projects.`}
          </MenuItem>
        ) : null}
        {visible.map((scope) => (
          <MenuCheckboxItem
            key={scope.value}
            closeOnClick={false}
            checked={checkedOptions.includes(scope)}
            onCheckedChange={(checked) => toggleScope(scope, checked)}
          >
            <span className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 flex-1 truncate">{scope.name}</span>
              <MenuItemDetail>
                {ambiguous(scope) ? `${scope.key} · ${scope.workspace}` : scope.key}
              </MenuItemDetail>
            </span>
          </MenuCheckboxItem>
        ))}
        <MenuSeparator />
        <p className="max-w-64 px-2 py-1.5 text-xs text-muted-foreground">
          <T>
            Read straight from <Var>{sourceLabel}</Var>. No need to link each T3 project.
          </T>
        </p>
      </MenuPopup>
    </Menu>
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
