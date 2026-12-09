import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  applyIssueContinuations,
  groupIssues,
  holdIssuePages,
  issueCursorsForHost,
  issueMoreFailureForHost,
  issueFilterScopes,
  issueTrackerKey,
  createIssuePageRereader,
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
import { useNavigate, useSearch } from "@tanstack/react-router";
import {
  ArrowDownUpIcon,
  AtSignIcon,
  CalendarArrowDownIcon,
  CircleCheckIcon,
  ClockIcon,
  KanbanIcon,
  LayersIcon,
  ListIcon,
  UsersRoundIcon,
  PenLineIcon,
  Plug2Icon,
  UserCheckIcon,
  UsersIcon,
} from "lucide-react";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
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
import { issueChildrenKey, nestedTaskKeys } from "~/state/issueChildrenKey";
import { doneCount, IssueChildTasks } from "~/components/issue/IssueChildTasks";
import { HistoryBoard } from "~/components/issue/HistoryBoard";
import { PeopleView } from "~/components/issue/PeopleView";
import { agentBadgeIndex } from "~/components/issue/issueAgent.logic";
import { AskBoardBox } from "~/components/issue/AskBoardBox";
import { chooseBoardTeam, mergeBoards } from "~/components/issue/issueBoard.logic";
import {
  peekedFilters,
  SprintPeekCarousel,
  useSprintPeek,
} from "~/components/issue/SprintPeekCarousel";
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
import { IssueGlyph, issueTrackerPresentation } from "~/components/issue/issuePresentation";
import { PullRequestDetailPanel } from "~/components/pullRequest/PullRequestDetailPanel";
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
import {
  issueThreadTargetKey,
  offersIssueThreadRecipe,
  useIssueThreadRecipe,
} from "../recipes/useIssueThreadRecipe";
import { IssueFiltersMenu } from "./IssueListFilterPickers";
import { IssueListUpdatedAt } from "./IssueListUpdatedAt";
import {
  BOARD_DEFAULT_TYPES,
  boardTypeFilters,
  clearedIssueFilters,
  issueFilterProjects,
  issueListTargets,
  issueProjectKeys,
} from "./issuesSearch.logic";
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
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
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
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useMediaQuery } from "~/hooks/useMediaQuery";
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
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useProjects, useQuietThreadShells } from "~/state/entities";
import { useEnvironments, useIssuesSupported } from "~/state/environments";
import {
  type IssueChildrenScopeTarget,
  type IssueBoardScope,
  issueEnvironment,
  useIssueBoards,
  useIssueChildrenForScopes,
  useIssueList,
} from "~/state/issues";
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
const IssueLayout = Schema.Literals(["list", "board", "people"]);
const BoardTeam = Schema.NullOr(Schema.String.check(Schema.isMaxLength(256)));
const BoardGrouped = Schema.Boolean;
const BoardSortChoice = Schema.Literals(["priority", "created", "changed"]);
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
  const [layoutChoice, setLayoutChoice] = useLocalStorage("t3.issues.layout", "list", IssueLayout);
  const [boardTeam, setBoardTeam] = useLocalStorage("t3.issues.boardTeam", null, BoardTeam);
  // The board's rows and its order within a column, remembered beside the layout.
  const [boardGrouped, setBoardGrouped] = useLocalStorage(
    "t3.issues.boardGrouped",
    true,
    BoardGrouped,
  );
  const [boardSort, setBoardSort] = useLocalStorage(
    "t3.issues.boardSort",
    "priority",
    BoardSortChoice,
  );
  const [boardTasks, setBoardTasks] = useLocalStorage("t3.issues.boardTasks", true, BoardGrouped);
  const [boardTests, setBoardTests] = useLocalStorage("t3.issues.boardTests", true, BoardGrouped);
  // A phone-width window has no room for columns, so the board falls back to the list there.
  const narrow = useMediaQuery("max-md");
  // The people view reads the same sprint as the board, so it takes the board's listing too.
  const boardLayout = layoutChoice !== "list" && !narrow;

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
  // The board may peek at another sprint than the current-sprint filter names, or, without that
  // filter, at one of the board team's sprints.
  const sprintPeek = useSprintPeek(
    search.azureDevOps?.currentIterationTeam?.id,
    search.azureDevOps?.iterationPath,
  );
  const azureDevOps = boardLayout
    ? peekedFilters(boardTypeFilters(search.azureDevOps), sprintPeek)
    : search.azureDevOps;
  const listInput: IssueListInput = {
    state: search.status,
    involvement: search.who,
    limit: PAGE_SIZE,
    ...(search.host ? { host: search.host } : {}),
    ...(debouncedQuery ? { query: debouncedQuery } : {}),
    ...(search.label?.length ? { labels: search.label } : {}),
    ...(search.assignee ? { assignee: search.assignee } : {}),
    ...(azureDevOps ? { azureDevOps } : {}),
    // The board alone counts Resolved work as open, so "Ready for Testing" has its cards.
    ...(boardLayout && search.status === "open"
      ? { azureDevOps: { ...azureDevOps, openIncludesResolved: true } }
      : {}),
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
  // Opening, focusing and the working-hours poll re-read only stale answers: see `adoFreshness`.
  const list = useIssueList(targets);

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
  // Only Azure DevOps has sub-tasks; every other tracker's rows are asked nothing. Parents come
  // from the held rows in the server's order, before the search box and the sort, so typing or
  // re-sorting never moves a key into another batch and re-asks every batch.
  const childTargets = new Map<
    string,
    { scope: IssueChildrenScopeTarget["scope"]; parentKeys: string[] }
  >();
  for (const [environmentId, page] of shown) {
    for (const entry of page.entries) {
      if (entry.tracker !== "azure-devops") continue;
      const scopeKey = issueChildrenKey(environmentId, entry, "");
      const target = childTargets.get(scopeKey);
      if (target) target.parentKeys.push(entry.key);
      else
        childTargets.set(scopeKey, {
          scope: {
            environmentId,
            projectId: entry.projectId,
            tracker: entry.tracker,
            host: entry.host,
            scope: entry.scope,
          },
          parentKeys: [entry.key],
        });
    }
  }
  const { byParent: childrenByParent, failed: childrenFailed } = useIssueChildrenForScopes([
    ...childTargets.values(),
  ]);
  // The board reads each Azure DevOps scope's columns, and only while it is shown.
  const boardScopes = new Map<string, IssueBoardScope>();
  if (boardLayout) {
    for (const [environmentId, page] of shown) {
      for (const entry of page.entries) {
        if (entry.tracker !== "azure-devops") continue;
        const key = JSON.stringify([environmentId, entry.host, entry.scope.toLowerCase()]);
        if (!boardScopes.has(key) && boardScopes.size < 4) {
          boardScopes.set(key, {
            environmentId,
            projectId: entry.projectId,
            tracker: entry.tracker,
            host: entry.host,
            scope: entry.scope,
          });
        }
      }
    }
  }
  const boardReads = useIssueBoards([...boardScopes.values()]);
  const boardRows = groups.flatMap((group) => group.rows);
  // The team the board is laid out for, as IssuesBoard picks it, so its sprints are the ones
  // peeked at without the current-sprint filter.
  const boardTeamName = boardLayout
    ? (chooseBoardTeam(
        mergeBoards(boardReads.boards),
        boardRows,
        [boardTeam],
        [search.azureDevOps?.currentIterationTeam?.name],
        search.azureDevOps?.areaPath ?? [],
      ) ?? boardTeam)
    : null;
  // A task listed under its story in the list is not also listed on its own.
  const nestedKeys = nestedTaskKeys(childrenByParent);
  const boardCardRows = boardRows.filter(
    (row) => !nestedKeys.has(issueChildrenKey(row.environmentId, row, row.key)),
  );
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(new Set());
  const expandedKeyOf = (entry: IssueRowTarget) =>
    `${entry.environmentId}\u0000${issueEntryKey(entry)}`;
  // Takes the row, so every row shares this one function and IssueRow's memo holds.
  const issueThreadRecipe = useIssueThreadRecipe();
  const startIssueThread = useStableCallback((entry: EnvironmentIssueEntry) => {
    void issueThreadRecipe.start({
      environmentId: entry.environmentId,
      reference: {
        projectId: entry.projectId,
        tracker: entry.tracker,
        host: entry.host,
        scope: entry.scope,
        key: entry.key,
      },
    });
  });
  const agentThreads = useQuietThreadShells();
  const workOnEntry = useStableCallback((entry: EnvironmentIssueEntry) => {
    const { environmentId, projectId, tracker, host, scope, key } = entry;
    void issueThreadRecipe.workOn({
      environmentId,
      host,
      reference: { projectId, tracker, host, scope, key },
    });
  });
  const toggleExpanded = (entry: IssueRowTarget) =>
    setExpandedKeys((current) => {
      const next = new Set(current);
      const key = expandedKeyOf(entry);
      if (!next.delete(key)) next.add(key);
      return next;
    });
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
      ...(merged.azureDevOps ? { azureDevOps: merged.azureDevOps } : {}),
      ...(merged.order ? { order: merged.order } : {}),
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

  // The open issue as a row's environment-qualified key, for the selected row or task.
  const selectedEntryKey =
    renderedSurface?.kind === "issue"
      ? `${renderedSurface.environmentId}\u0000${issueEntryKey({
          ...renderedSurface,
          host: renderedSurface.host ?? "",
          projectId: renderedSurface.projectId as ProjectId,
        })}`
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

  const showTracker = groups.length > 1;
  const boardFiltersCleared = clearedIssueFilters(search);
  const noneAnswered = list.answers.length === 0;

  const isBoardRowSelected = (row: EnvironmentIssueEntry) =>
    row === panelListEntry ||
    selectedEntryKey === `${row.environmentId}\u0000${issueEntryKey(row)}`;
  const loadMoreOnBoard = () => {
    const group = groups.find((candidate) => candidate.more.length > 0);
    const environmentId = group?.more[0];
    if (group && environmentId !== undefined) void loadMore(environmentId, group.tracker.host);
  };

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
  ) : boardLayout ? (
    <SprintPeekCarousel
      team={search.azureDevOps?.currentIterationTeam}
      boardTeam={boardTeamName}
      iterationPath={search.azureDevOps?.iterationPath}
      scopes={filterScopes}
      targets={targets}
      peek={sprintPeek}
    >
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
      {groups.flatMap((group) => [
        ...(group.tracker.configured
          ? []
          : [
              <p
                key={`${issueTrackerKey(group.tracker)}:unavailable`}
                className="px-1 text-sm text-muted-foreground"
              >
                {group.tracker.host}:{" "}
                {group.tracker.detail === null
                  ? gt`This tracker cannot be read right now.`
                  : issueTrackerDetailText(group.tracker.detail, resolve)}
              </p>,
            ]),
        ...group.errors.map((error) => (
          <p
            key={`${error.environmentId}:${error.projectTitle}`}
            className="px-1 text-xs text-destructive"
          >
            {error.projectTitle}: {error.message}
          </p>
        )),
      ])}
      {layoutChoice === "people" ? (
        <PeopleView
          rows={boardRows}
          boards={boardReads.boards}
          boardsLoading={boardReads.isLoading}
          iterationTeamFilter={search.azureDevOps?.currentIterationTeam}
          status={search.status}
          isSelected={isBoardRowSelected}
          onSelect={selectEntry}
          onIntent={prefetchEntry}
          moreAvailable={groups.some((group) => group.more.length > 0)}
          loadingMore={loadingMore !== null}
          onLoadMore={loadMoreOnBoard}
          onShowOnBoard={() => setLayoutChoice("board")}
        />
      ) : (
        <HistoryBoard
          iterationTeamFilter={search.azureDevOps?.currentIterationTeam}
          scopes={filterScopes}
          sprintPath={sprintPeek.path}
          rows={boardCardRows}
          boards={boardReads.boards}
          boardsLoading={boardReads.isLoading}
          boardsFailed={boardReads.failed}
          team={boardTeam}
          onTeam={(team) => {
            setBoardTeam(team);
            // An Area path naming a team would otherwise win over the pick.
            const areaPaths = search.azureDevOps?.areaPath;
            const teamNames = new Set(
              (mergeBoards(boardReads.boards)?.teams ?? []).map((entry) =>
                entry.name.toLowerCase(),
              ),
            );
            const kept = areaPaths?.filter(
              (path) => !teamNames.has(path.split("\\").at(-1)?.trim().toLowerCase() ?? ""),
            );
            if (kept && kept.length !== areaPaths?.length) {
              const { areaPath: _, ...rest } = search.azureDevOps ?? {};
              updateSearch({
                azureDevOps: kept.length
                  ? { ...rest, areaPath: kept }
                  : Object.keys(rest).length
                    ? rest
                    : undefined,
              });
            }
            // A sprint picked for the old team is not one of the new team's.
            if (search.azureDevOps?.currentIterationTeam === undefined) {
              sprintPeek.setPath(null, undefined);
            }
          }}
          grouped={boardGrouped}
          onGrouped={setBoardGrouped}
          sort={boardSort}
          onSort={setBoardSort}
          showTasks={boardTasks}
          onShowTasks={setBoardTasks}
          showTests={boardTests}
          onShowTests={setBoardTests}
          iterationTeam={search.azureDevOps?.currentIterationTeam?.name ?? null}
          areaPaths={search.azureDevOps?.areaPath ?? []}
          isSelected={isBoardRowSelected}
          onSelect={selectEntry}
          onIntent={prefetchEntry}
          progressOf={(row) => {
            const children = childrenByParent.get(
              issueChildrenKey(row.environmentId, row, row.key),
            );
            return children === undefined ? null : doneCount(children);
          }}
          tasksOf={(row) => childrenByParent.get(issueChildrenKey(row.environmentId, row, row.key))}
          isTaskSelected={(row, task) =>
            selectedEntryKey === expandedKeyOf({ ...row, key: task.key })
          }
          onOpenTask={(row, task) => selectEntry({ ...row, key: task.key, url: task.url })}
          status={search.status}
          agentBadgeOf={agentBadgeIndex(agentThreads)}
          onWorkOn={workOnEntry}
          toolbarEnd={
            <AskBoardBox
              rows={groups.flatMap((group) => group.rows)}
              iteration={
                search.azureDevOps?.iterationPath ??
                search.azureDevOps?.currentIterationTeam?.currentIteration?.name ??
                null
              }
            />
          }
          onClearFilters={
            boardFiltersCleared === null ? undefined : () => updateSearch(boardFiltersCleared)
          }
          moreAvailable={groups.some((group) => group.more.length > 0)}
          loadingMore={loadingMore !== null}
          onLoadMore={loadMoreOnBoard}
        />
      )}
    </SprintPeekCarousel>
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
      {childrenFailed ? (
        <p className="px-3 text-xs text-muted-foreground" role="status">
          <T>Tasks couldn't be loaded for some stories, so they show no task count.</T>
        </p>
      ) : null}
      {groups.map((group) => {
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
              const key = issueEntryKey(row);
              const childrenKey = issueChildrenKey(row.environmentId, row, row.key);
              if (nestedKeys.has(childrenKey)) return null;
              const childTasks = childrenByParent.get(childrenKey);
              const expanded = childTasks !== undefined && expandedKeys.has(expandedKeyOf(row));
              const selected =
                row === panelListEntry || selectedEntryKey === `${row.environmentId}\u0000${key}`;
              return (
                <Fragment key={`${row.environmentId}:${key}`}>
                  <IssueRow
                    entry={row}
                    selected={selected}
                    showScope={showScope}
                    showTracker={showTracker}
                    {...(capableEnvironments.length > 1 && environmentLabels.has(row.environmentId)
                      ? { environmentLabel: environmentLabels.get(row.environmentId) }
                      : {})}
                    childTasks={childTasks}
                    expanded={expanded}
                    onToggleExpand={toggleExpanded}
                    onOpenInPanel={selectEntry}
                    onSelect={selectEntry}
                    onIntent={prefetchEntry}
                    {...(offersIssueThreadRecipe(row.tracker)
                      ? {
                          onStartThread: startIssueThread,
                          startingThread:
                            issueThreadRecipe.busyKey ===
                            issueThreadTargetKey({
                              environmentId: row.environmentId,
                              reference: row,
                            }),
                        }
                      : {})}
                  />
                  {expanded ? (
                    <div className="pl-8">
                      <IssueChildTasks
                        children={childTasks}
                        context={{
                          environmentId: row.environmentId,
                          cwd:
                            projects.find(
                              (project) =>
                                project.environmentId === row.environmentId &&
                                project.id === row.projectId,
                            )?.workspaceRoot ?? "",
                        }}
                        isSelected={(taskKey) =>
                          selectedEntryKey === expandedKeyOf({ ...row, key: taskKey })
                        }
                        onOpen={(taskKey) => {
                          const task = childTasks.tasks.find((item) => item.key === taskKey);
                          if (task) selectEntry({ ...row, key: task.key, url: task.url });
                        }}
                      />
                    </div>
                  ) : null}
                </Fragment>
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

          <div className="topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
            <WorkspacePageContainer
              width="expanded"
              className={cn("min-h-full gap-4", boardLayout && "max-w-none")}
            >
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
                {boardLayout ? null : (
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
                )}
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
                  boardAssignee={boardLayout}
                  azureDevOps={search.azureDevOps}
                  onAzureDevOps={(azureDevOps) => updateSearch({ azureDevOps })}
                  defaultTypes={boardLayout ? BOARD_DEFAULT_TYPES : undefined}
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
                      azureDevOps: view.azureDevOps,
                      order: view.order,
                    })
                  }
                />
                {hostOptions.length > 1 ? (
                  <FilterMenu
                    label={gt`Filter by tracker`}
                    value={search.host ?? ""}
                    options={hostOptions}
                    onChange={(host) =>
                      updateSearch({ host: host || undefined, azureDevOps: undefined })
                    }
                  />
                ) : null}
                <ToggleGroup
                  aria-label={gt`Issues layout`}
                  value={[boardLayout ? layoutChoice : "list"]}
                  onValueChange={(next) => {
                    const picked = next[0];
                    if (picked === "list" || picked === "board" || picked === "people")
                      setLayoutChoice(picked);
                  }}
                >
                  <Toggle value="list" aria-label={gt`List`}>
                    <ListIcon aria-hidden className="size-4" />
                  </Toggle>
                  <Toggle
                    value="board"
                    disabled={narrow}
                    aria-label={narrow ? gt`Kanban (needs a wider window)` : gt`Kanban`}
                  >
                    <KanbanIcon aria-hidden className="size-4" />
                  </Toggle>
                  <Toggle
                    value="people"
                    disabled={narrow}
                    aria-label={narrow ? gt`People (needs a wider window)` : gt`People`}
                  >
                    <UsersRoundIcon aria-hidden className="size-4" />
                  </Toggle>
                </ToggleGroup>
                <IssueListUpdatedAt fetchedAt={list.fetchedAt} />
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
