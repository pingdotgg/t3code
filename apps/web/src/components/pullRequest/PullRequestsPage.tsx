import { heldPullRequestListEntriesAtom } from "@t3tools/client-runtime/state/pull-requests";
import { AsyncResult, Atom } from "effect/reactivity";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  applyPullRequestFilterChange,
  pullRequestMenuFilters,
} from "@t3tools/client-runtime/pull-request-query";
import { Spinner } from "~/components/ui/spinner";
import type { PullRequestSpeedActionResult } from "~/components/pullRequest/PullRequestSpeedActions";
import { usePullRequestCloseBatch } from "~/components/pullRequest/usePullRequestActions";
import { SidebarPointerSensor } from "~/components/Sidebar.pointer";
import { resolveSidebarSweepKeys } from "~/components/Sidebar.logic";
import { sortProjectsByGroupOrder } from "@t3tools/client-runtime/state/project-grouping";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts";
import type {
  EnvironmentId,
  ProjectId,
  PullRequestAction,
  PullRequestInvolvement,
  PullRequestListCursors,
  PullRequestListInput,
  PullRequestListResult,
  PullRequestListState,
  PullRequestSummary,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate, useSearch } from "@tanstack/react-router";
import {
  CircleCheckIcon,
  EyeIcon,
  FolderGit2Icon,
  LayersIcon,
  Plug2Icon,
  ServerIcon,
  SlidersVerticalIcon,
  TagIcon,
  UserRoundIcon,
  UsersIcon,
} from "lucide-react";
import { T, useGT, useMessages, plural, part } from "gt-react";

import { useEffect, useEffectEvent, useRef, useState, type ComponentProps } from "react";

import {
  collectPullRequestListFacets,
  narrowPullRequestsToFilters,
  mergePullRequestDiffStats,
  pullRequestDiffStatKey,
  pullRequestEntryKey,
  pullRequestListAnsweredEmpty,
  rankPullRequestMatches,
  pullRequestStatsRefreshBatches,
  pullRequestStatsRequestBatches,
  retainVisiblePullRequestStatsBatches,
  type EnvironmentPullRequestEntry,
  type MergedPullRequestList,
  type PullRequestDiffStats,
  type PullRequestStatsBatch,
  type PullRequestStatsPolicy,
  type PullRequestStatsScope,
  type PullRequestPartitionsSnapshot,
  type PullRequestListOverride,
  pullRequestOverrideAfterAction,
  reusePullRequestEntries,
  settlePullRequestOverrides,
  comparePullRequestsByRecency,
  largestPullRequestReadCount,
  samePullRequestListCursors,
} from "./pullRequestList.logic";
import {
  pullRequestListPreferences,
  type PullRequestListPreferencePatch,
  writePullRequestListPreferences,
} from "./pullRequestListPreferences";
import { SavedViewsMenu } from "../SavedViewsMenu";
import { PULL_REQUEST_SAVED_VIEWS, pullRequestSavedViewPatch } from "./pullRequestSavedViews";
import { environmentMachineIcon } from "../EnvironmentMachineIcon";
import { PullRequestDetailPanel } from "./PullRequestDetailPanel";
import {
  PullRequestFiltersMenu,
  PullRequestSearchInput,
  pullRequestHostLabel,
  pullRequestProjectKey,
  type PullRequestFilterOption,
} from "./PullRequestListFilters";
import {
  INVOLVEMENT_TABS,
  resolveFilterOptions,
  SORT_OPTIONS,
  STATE_TABS,
} from "./pullRequestListOptions";
import { PullRequestsColumn } from "./PullRequestsColumn";
import { PullRequestListGroups } from "./PullRequestListGroups";
import { pullRequestPanelReference } from "./usePullRequestDetail";
import { usePullRequestIntentPrefetch } from "./usePullRequestIntentPrefetch";
import {
  usePullRequestDisplayGroups,
  usePullRequestQueryFilters,
  usePullRequestScope,
  type PullRequestsSearch,
} from "./usePullRequestListView";
import { pullRequestGroups, pullRequestListEntryId } from "./pullRequestListGroups.logic";
import { PullRequestListEmptyState } from "./PullRequestListEmptyState";
import { type PullRequestRowTarget } from "./PullRequestRow";
import { PullRequestGlyph } from "./pullRequestIcons";
import { CapyFilterChip, CapySegmented } from "../capy/CapyPage";
import {
  CapyChipRow,
  CapyEmptyState,
  CapyListSkeleton,
  CapyNotice,
  CapyRadioMenu,
  CapyTextButton,
  useCapyFindShortcut,
} from "../capy/CapyListKit";
import { RightPanelTabs, type RightPanelTabsHandle } from "../RightPanelTabs";
import { isCommandPaletteOpen } from "~/commandPaletteBus";
import { isElectron } from "~/env";
import { resolveShortcutCommand, shortcutLabelForCommand } from "~/keybindings";
import { registerCommands } from "~/shortcuts/dispatcher";
import { isRightPanelShortcutBlockedByContextMenu } from "~/shortcuts/rightPanelShortcuts";
import { isTerminalFocused } from "~/lib/terminalFocus";
import { PanelLayoutControls, RightPanelMaximizeControl } from "../chat/PanelLayoutControls";
import { SidebarInset } from "../ui/sidebar";
import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useActiveCopyReferenceReader } from "~/hooks/useActiveCopyReferenceTarget";
import { copyActiveReference } from "~/lib/copyThreadReference";
import { usePanelAnimationSettings, usePanelPresence } from "~/panelAnimations";
import {
  PULL_REQUESTS_PANEL_REF,
  selectActiveRightPanelSurface,
  selectSelectedRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
  type PullRequestSurface,
  type RightPanelSurface,
} from "~/rightPanelStore";
import { useSidebarProjectGroups } from "~/hooks/useSidebarProjectGroups";
import {
  pullRequestEnvironment,
  usePullRequestHostList,
  usePullRequestListStats,
  restoredPullRequestList,
  usePullRequestTurnRefreshes,
  useSharedPullRequestSummary,
  type EnvironmentQueryTarget,
} from "~/state/pullRequests";
import { useAtomCommand } from "~/state/use-atom-command";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { getSourceControlPresentationForKind } from "~/sourceControlPresentation";
import {
  rememberPullRequestHosts,
  resetPullRequestHosts,
  type PullRequestHostRead,
} from "./pullRequestProjectAssignment.logic";

import { TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR } from "../chat/composerFocusRedirect";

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

/**
 * One whole page from the host and no more: every provider asks for one row beyond the page as
 * its "is there more" probe, and GitHub serves a hundred per request — so asking for ninety-nine
 * costs one round trip where a hundred costs two.
 */
const PAGE_SIZE = 99;
const MAX_PAGE_SIZE = 500;
const EMPTY_VIEWERS: PullRequestListResult["viewers"] = {};
const EMPTY_PARTITIONS: PullRequestPartitionsSnapshot = { authored: [], reviewing: [] };
const NO_LIST_TARGETS: ReadonlyArray<EnvironmentQueryTarget<PullRequestListInput>> = [];
const EMPTY_PREVIEW_SESSIONS = {};
const EMPTY_PREVIEW_DESKTOP_STATE = {};
const EMPTY_TERMINAL_LABELS = new Map<string, string>();
const EMPTY_PENDING_SURFACES = new Set<string>();
const heldRowReaders = new WeakMap<
  EnvironmentPullRequestEntry,
  Map<string, ReturnType<typeof heldPullRequestListEntriesAtom<EnvironmentPullRequestEntry>>>
>();

function usePendingListEntries(
  input: PullRequestListInput,
  entries: ReadonlyArray<EnvironmentPullRequestEntry> | undefined,
) {
  const key = JSON.stringify(input);
  return useAtomValue(
    Atom.make((get) =>
      (entries ?? []).flatMap((entry) => {
        let readers = heldRowReaders.get(entry);
        if (readers === undefined) {
          readers = new Map();
          heldRowReaders.set(entry, readers);
        }
        let reader = readers.get(key);
        if (reader === undefined) {
          reader = heldPullRequestListEntriesAtom(entry.environmentId, input, [entry]);
          readers.set(key, reader);
        }
        return AsyncResult.getOrElse(get(reader), () => []);
      }),
    ),
  );
}

export function PullRequestsPage() {
  const gt = useGT();
  const resolve = useMessages();
  const search = useSearch({ from: "/_chat/pull-requests" });
  const sort = search.sort ?? "ready";
  const statsPolicy: PullRequestStatsPolicy =
    sort === "ready" || sort === "largest" || sort === "smallest" ? "eager" : "visible";
  const navigate = useNavigate({ from: "/pull-requests" });
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const [hostReads, setHostReads] = useState<ReadonlyMap<EnvironmentId, PullRequestHostRead>>(
    () => new Map(),
  );
  const {
    capableEnvironments,
    scopedEnvironmentId,
    environmentKey,
    capabilityKnown,
    pullRequestsSupported,
    projects,
    environmentLabels,
    scopedProjectId,
    scopedProject,
    scopedProjects,
    selectedProject,
    queryEnvironmentIds,
    environmentQueries,
    preferredEnvironmentQueries,
    assignmentKey,
    linkedSelection,
    expectedHosts,
    projectsKnown,
  } = usePullRequestScope(search, hostReads);
  const rightPanelRef = capableEnvironments.length === 0 ? null : PULL_REQUESTS_PANEL_REF;
  const readActiveCopyTarget = useActiveCopyReferenceReader({
    panelRef: rightPanelRef,
    thread: null,
  });
  const rightPanelState = useRightPanelStore((state) =>
    selectThreadRightPanelState(state.byThreadKey, rightPanelRef),
  );
  const selectedRightPanelSurface = useRightPanelStore((state) =>
    selectSelectedRightPanelSurface(state.byThreadKey, rightPanelRef),
  );
  const selectedPullRequestSurface =
    selectedRightPanelSurface?.kind === "pull-request" ? selectedRightPanelSurface : null;
  const activePullRequestSurface = rightPanelState.isOpen ? selectedPullRequestSurface : null;
  const { active: panelAnimationsActive, durationMs: panelAnimationDurationMs } =
    usePanelAnimationSettings();
  const rightPanelPresenceValue = {
    activeSurface: selectedPullRequestSurface,
    surfaces: rightPanelState.surfaces,
  };
  const rightPanelPresence = usePanelPresence(
    rightPanelState.isOpen && selectedPullRequestSurface !== null,
    rightPanelPresenceValue,
    panelAnimationsActive,
    rightPanelRef?.threadId ?? null,
    panelAnimationDurationMs,
  );
  const rightPanelPresent = rightPanelPresence.present;
  const renderedPullRequestSurface = rightPanelPresence.value?.activeSurface ?? null;
  const renderedRightPanelSurfaces = rightPanelPresence.value?.surfaces ?? [];
  const panelEnvironmentId =
    (renderedPullRequestSurface?.environmentId as EnvironmentId | undefined) ??
    selectedProject?.environmentId ??
    null;
  const panelSummary = useSharedPullRequestSummary(
    panelEnvironmentId,
    renderedPullRequestSurface === null
      ? null
      : {
          ...renderedPullRequestSurface,
          projectId: renderedPullRequestSurface.projectId as ProjectId,
        },
  );
  const updateSearch = (patch: {
    [Key in keyof PullRequestsSearch]?: PullRequestsSearch[Key] | undefined;
  }) =>
    void navigate({
      search: (previous: PullRequestsSearch): PullRequestsSearch => {
        const next = { ...previous, ...patch };
        return {
          involvement: next.involvement ?? previous.involvement,
          state: next.state ?? previous.state,
          ...(next.sort && next.sort !== "ready" ? { sort: next.sort } : {}),
          ...(next.repository ? { repository: next.repository } : {}),
          ...(next.number ? { number: next.number } : {}),
          ...(next.projectId ? { projectId: next.projectId } : {}),
          ...(next.environmentId ? { environmentId: next.environmentId } : {}),
          ...(next.host ? { host: next.host } : {}),
          ...(next.selectedHost ? { selectedHost: next.selectedHost } : {}),
          ...(next.selectedProjectId ? { selectedProjectId: next.selectedProjectId } : {}),
          ...(next.selectedEnvironmentId
            ? { selectedEnvironmentId: next.selectedEnvironmentId }
            : {}),
          ...(next.q ? { q: next.q } : {}),
          ...(next.draft ? { draft: next.draft } : {}),
          ...(next.review ? { review: next.review } : {}),
          ...(next.checks ? { checks: next.checks } : {}),
          ...(next.author ? { author: next.author } : {}),
          ...(next.labels && next.labels.length > 0 ? { labels: next.labels } : {}),
        };
      },
      replace: true,
    });

  const clearedSelection = {
    repository: undefined,
    number: undefined,
    selectedProjectId: undefined,
    selectedEnvironmentId: undefined,
    selectedHost: undefined,
  };
  const updateListScope = (patch: PullRequestListPreferencePatch) => {
    const currentPreferences = pullRequestListPreferences({
      ...search,
      ...patch,
      involvement: patch.involvement ?? search.involvement,
      state: patch.state ?? search.state,
    });
    writePullRequestListPreferences(currentPreferences);
    updateSearch(patch);
  };

  const typedQuery = (search.q ?? "").trim();
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [searchToggled, setSearchToggled] = useState(false);
  const [searchFocusKey, setSearchFocusKey] = useState(0);
  const searchOpen = searchToggled || (search.q ?? "").length > 0;
  const openSearch = () => {
    setSearchToggled(true);
    setSearchFocusKey((key) => key + 1);
  };
  const {
    sentQuery,
    submitQuery,
    querySettled,
    typedParsed,
    sentParsed,
    menuFilters,
    menuFiltered,
    filters,
    hasFilters,
    localFilters,
    hasLocalFilters,
  } = usePullRequestQueryFilters(search, typedQuery);
  const turnRefreshes = usePullRequestTurnRefreshes([
    ...new Set(environmentQueries.map(({ environmentId }) => environmentId)),
  ]);
  const turnRefreshToken = turnRefreshes
    .map(([environmentId, revision]) => `${environmentId}:${revision}`)
    .join("|");
  const scopeKey = `${environmentKey}:${assignmentKey}:${search.state}:${search.involvement}:${scopedProjectId ?? ""}:${search.host ?? ""}:${search.draft ?? ""}:${search.review ?? ""}:${search.checks ?? ""}:${search.author ?? ""}:${search.labels?.join("\u0000") ?? ""}`;
  const filterKey = `${scopeKey}:${sentQuery}`;
  const statsScope: PullRequestStatsScope = { key: filterKey, policy: statsPolicy };
  const [page, setPage] = useState<{
    key: string;
    size: number;
    cursors: Readonly<Record<string, PullRequestListCursors>> | null;
    /**
     * An environment can say it has more without saying where to carry on from — its provider has
     * no cursor to give — and a continuation naming only the others would strand its rows on the
     * host forever.
     */
    regrown: ReadonlyArray<string>;
    /** The turn refreshes a continuation was read under; a later turn makes its cursors stale. */
    turn: string;
    /** Reads that failed before this page, kept as they were asked so Retry can repeat them. */
    failed: ReadonlyArray<EnvironmentQueryTarget<PullRequestListInput>>;
  }>({
    key: filterKey,
    size: PAGE_SIZE,
    cursors: null,
    regrown: [],
    turn: turnRefreshToken,
    failed: [],
  });
  const pageSize = page.key === filterKey ? page.size : PAGE_SIZE;
  const sentCursors = page.key === filterKey ? page.cursors : null;
  const sentRegrown = page.key === filterKey ? page.regrown : [];
  const sentFailed = page.key === filterKey ? page.failed : [];

  if (page.key !== filterKey) {
    setPage({
      key: filterKey,
      size: PAGE_SIZE,
      cursors: null,
      regrown: [],
      turn: turnRefreshToken,
      failed: [],
    });
  }

  const listTargetsFor = (queries: typeof environmentQueries) =>
    queries.flatMap(({ environmentId, projectIds }) => {
      const cursors = sentCursors?.[environmentId];
      if (sentCursors !== null && cursors === undefined && !sentRegrown.includes(environmentId)) {
        return [];
      }
      return [
        {
          environmentId,
          input: {
            state: search.state,
            involvement: search.involvement,
            limit: pageSize,
            ...(scopedProjectId ? { projectId: scopedProjectId } : {}),
            ...(projectIds ? { projectIds } : {}),
            ...(search.host ? { host: search.host } : {}),
            ...(hasFilters ? { filters } : {}),
            ...(sentParsed.text ? { query: sentParsed.text } : {}),
            ...(cursors === undefined ? {} : { cursors }),
          } satisfies PullRequestListInput,
        },
      ];
    });
  const pagedTargets = listTargetsFor(environmentQueries);
  const pagedKeys = new Set(pagedTargets.map((target) => JSON.stringify(target)));
  const listTargets = [
    ...pagedTargets,
    ...sentFailed.filter((target) => !pagedKeys.has(JSON.stringify(target))),
  ];
  const listQuery = usePullRequestHostList(listTargets);

  /**
   * Kept as its own read rather than remembered from an earlier answer because an answer cannot
   * say which question it belongs to: mid-switch the text has already changed and the data has
   * not, and a search's answer would file itself under the workspace.
   */
  const baselineTargetsFor = (queries: typeof environmentQueries) =>
    queries.map(({ environmentId, projectIds }) => ({
      environmentId,
      input: {
        state: search.state,
        involvement: search.involvement,
        limit: PAGE_SIZE,
        ...(scopedProjectId ? { projectId: scopedProjectId } : {}),
        ...(projectIds ? { projectIds } : {}),
        ...(search.host ? { host: search.host } : {}),
        ...(menuFiltered ? { filters: menuFilters } : {}),
      } satisfies PullRequestListInput,
    }));
  const baselineTargets = baselineTargetsFor(environmentQueries);
  const baselineQuery = usePullRequestHostList(baselineTargets);
  const observedHosts = rememberPullRequestHosts(
    rememberPullRequestHosts(hostReads, baselineQuery.observations),
    listQuery.observations,
  );
  if (observedHosts !== hostReads) setHostReads(observedHosts);
  const baselineEmpty = pullRequestListAnsweredEmpty(baselineQuery);
  const facetTargets = (() => {
    if (!filtersOpen) return NO_LIST_TARGETS;
    return environmentQueries.map(({ environmentId, projectIds }) => ({
      environmentId,
      input: {
        state: "all",
        involvement: search.involvement,
        limit: PAGE_SIZE,
        ...(scopedProjectId ? { projectId: scopedProjectId } : {}),
        ...(projectIds ? { projectIds } : {}),
        ...(search.host ? { host: search.host } : {}),
      } satisfies PullRequestListInput,
    }));
  })();
  const facetQuery = usePullRequestHostList(facetTargets);
  const filterOptionScope = environmentQueries.map(({ environmentId, projectIds }) => ({
    environmentId,
    input: {
      ...(scopedProjectId ? { projectId: scopedProjectId } : {}),
      ...(projectIds ? { projectIds } : {}),
      ...(search.host ? { host: search.host } : {}),
    },
  }));
  const partitionsWanted = search.involvement === "all" && typedQuery.length === 0;
  const partitionTargets = (() => {
    // The main list goes first. Besides putting the visible rows on screen sooner, it proves
    // which repositories the host search indexes, so an empty partition does not trigger the
    // expensive per-repository fallback.
    if (
      !partitionsWanted ||
      baselineQuery.data === null ||
      baselineQuery.data.entries.length === 0
    ) {
      return { authored: NO_LIST_TARGETS, reviewing: NO_LIST_TARGETS };
    }
    const targetsFor = (involvement: PullRequestInvolvement) =>
      environmentQueries.map(({ environmentId, projectIds }) => ({
        environmentId,
        input: {
          state: search.state,
          involvement,
          limit: PAGE_SIZE,
          ...(scopedProjectId ? { projectId: scopedProjectId } : {}),
          ...(projectIds ? { projectIds } : {}),
          ...(search.host ? { host: search.host } : {}),
          ...(menuFiltered ? { filters: menuFilters } : {}),
        } satisfies PullRequestListInput,
      }));
    return { authored: targetsFor("authored"), reviewing: targetsFor("reviewing") };
  })();
  const authoredQuery = usePullRequestHostList(partitionTargets.authored);
  const reviewingQuery = usePullRequestHostList(partitionTargets.reviewing);
  const invalidate = useAtomCommand(pullRequestEnvironment.invalidate, { reportFailure: false });
  const [detailRefreshToken, setDetailRefreshToken] = useState(0);
  const [invalidating, setInvalidating] = useState(false);
  const refreshing = invalidating || listQuery.isPending;

  const [loaded, setLoaded] = useState<{
    environmentKey: string;
    scope: string;
    query: string;
    /** The answer this was built from, so a re-render with the same answer leaves it alone. */
    source: MergedPullRequestList | null;
    data: MergedPullRequestList;
    partitions?: PullRequestPartitionsSnapshot;
  } | null>(null);
  const [ordered, setOrdered] = useState<{
    key: string;
    source: MergedPullRequestList;
    entries: ReadonlyArray<EnvironmentPullRequestEntry>;
  } | null>(null);
  const [overrides, setOverrides] = useState<ReadonlyMap<string, PullRequestListOverride>>(
    () => new Map(),
  );
  const overrideToken = useRef(0);
  const overrideEntry = (
    entry: EnvironmentPullRequestEntry,
    action: PullRequestAction,
    reply?: PullRequestSummary,
  ): number | null => {
    const token = ++overrideToken.current;
    const override = pullRequestOverrideAfterAction(entry, action, new Date(), token, reply);
    if (override === null) return null;
    setOverrides((current) => new Map(current).set(pullRequestEntryKey(entry), override));
    return token;
  };
  const revertOverride = (key: string, token: number | null) => {
    if (token === null) return;
    setOverrides((current) => {
      if (current.get(key)?.token !== token) return current;
      const next = new Map(current);
      next.delete(key);
      return next;
    });
  };
  const detailOverrideTokens = useRef(new Map<string, number | null>());
  const onSpeedAction = useStableCallback(
    ({ entry, action, reply }: PullRequestSpeedActionResult) => {
      // Some hosts accept a merge before it completes. Without a reply, let the next read say so.
      if (reply !== undefined || action !== "merge") overrideEntry(entry, action, reply);
    },
  );
  const onBatchClosed = useStableCallback(
    (entry: EnvironmentPullRequestEntry, reply: PullRequestSummary | undefined) => {
      onSpeedAction({ entry, action: "close", reply });
    },
  );
  const { close: closeBatch, closingKeys } = usePullRequestCloseBatch(onBatchClosed);
  const [snapshotEnvironmentKey, setSnapshotEnvironmentKey] = useState("");
  if (environmentKey.length > 0 && snapshotEnvironmentKey !== environmentKey) {
    setSnapshotEnvironmentKey(environmentKey);
    if (loaded?.environmentKey !== environmentKey) {
      const restored = restoredPullRequestList(baselineTargets);
      const restoredPartition = (involvement: PullRequestInvolvement) =>
        restoredPullRequestList(
          baselineTargets.map((target) => ({ ...target, input: { ...target.input, involvement } })),
        )?.entries;
      const authored = partitionsWanted ? restoredPartition("authored") : undefined;
      const reviewing = partitionsWanted ? restoredPartition("reviewing") : undefined;
      setLoaded(
        restored === null
          ? null
          : {
              environmentKey,
              scope: scopeKey,
              query: "",
              source: null,
              data: restored,
              ...(authored === undefined || reviewing === undefined
                ? {}
                : { partitions: { authored, reviewing } }),
            },
      );
    }
  }
  const settledList = listQuery.data !== null && !listQuery.isPending ? listQuery.data : null;
  const answeredPartitions =
    partitionsWanted && baselineEmpty
      ? EMPTY_PARTITIONS
      : partitionsWanted && authoredQuery.data !== null && reviewingQuery.data !== null
        ? { authored: authoredQuery.data.entries, reviewing: reviewingQuery.data.entries }
        : null;
  const heldPartitions =
    loaded !== null && loaded.environmentKey === environmentKey && loaded.scope === scopeKey
      ? loaded.partitions
      : undefined;
  const nextPartitions = answeredPartitions ?? heldPartitions;
  const loadedEntries =
    settledList === null
      ? null
      : ordered?.key === filterKey
        ? ordered.entries
        : settledList.entries;
  if (
    settledList !== null &&
    loadedEntries !== null &&
    (loaded === null ||
      loaded.source !== settledList ||
      loaded.environmentKey !== environmentKey ||
      loaded.scope !== scopeKey ||
      loaded.query !== sentQuery ||
      loaded.data.entries !== loadedEntries ||
      loaded.partitions?.authored !== nextPartitions?.authored ||
      loaded.partitions?.reviewing !== nextPartitions?.reviewing)
  ) {
    setLoaded({
      environmentKey,
      scope: scopeKey,
      query: sentQuery,
      source: settledList,
      data: { ...settledList, entries: loadedEntries },
      ...(nextPartitions === undefined ? {} : { partitions: nextPartitions }),
    });
  }
  const narrowed = (() => {
    if (loaded === null || loaded.environmentKey !== environmentKey || loaded.scope === scopeKey) {
      return null;
    }
    const entries = narrowPullRequestsToFilters(loaded.data.entries, {
      state: search.state,
      projectId: scopedProjectId,
      host: search.host,
    });
    return entries.length === 0 ? null : { ...loaded.data, entries };
  })();
  // A grown page is read by the list and nothing else: the baseline always asks for one page, so
  // a host with no cursor to continue from — where "more" means asking for a longer page — would
  // have its extra rows thrown away for the ninety-nine the baseline keeps answering with.
  const activeQuery =
    sentQuery.length === 0 && sentCursors === null && pageSize === PAGE_SIZE
      ? baselineQuery
      : listQuery;
  const answered =
    activeQuery.data ??
    (loaded?.scope === scopeKey && loaded.query === sentQuery ? loaded.data : null);
  const carried =
    (sentQuery.length === 0 ? baselineQuery.data : undefined) ??
    (loaded?.scope === scopeKey ? loaded.data : null) ??
    narrowed;
  const listData = answered ?? carried;
  const showingCarried = answered === null && carried !== null;
  const loadingMore = listQuery.isPending && listData !== null;
  const firstLoad = listQuery.isPending && listData === null;

  if (
    answered !== null &&
    !listQuery.isPending &&
    !(listQuery.error && listQuery.data === null) &&
    (ordered === null || ordered.key !== filterKey || ordered.source !== answered)
  ) {
    if (ordered === null || ordered.key !== filterKey) {
      setOrdered({
        key: filterKey,
        source: answered,
        entries: rankPullRequestMatches(answered.entries, sentParsed.text),
      });
    } else if (sentCursors !== null) {
      const held = new Set(ordered.entries.map(pullRequestEntryKey));
      const arrived = answered.entries.filter((entry) => !held.has(pullRequestEntryKey(entry)));
      const appended = rankPullRequestMatches(
        arrived.toSorted(comparePullRequestsByRecency),
        sentParsed.text,
      );
      setOrdered({ key: filterKey, source: answered, entries: [...ordered.entries, ...appended] });
    } else {
      setOrdered({
        key: filterKey,
        source: answered,
        entries: reusePullRequestEntries(
          ordered.entries,
          rankPullRequestMatches(answered.entries, sentParsed.text),
          pullRequestEntryKey,
        ),
      });
    }
    const answeredEntries = answered.entries;
    setOverrides((current) =>
      settlePullRequestOverrides(current, answeredEntries, pullRequestEntryKey, Date.now()),
    );
  }

  // From this question's own answer, never from the rows being held while it travels: a
  // continuation is a boundary in one listing, and carrying one across a search would ask the new
  // question to start where the old one stopped — skipping its newest matches entirely.
  const nextCursors = answered?.nextCursors ?? {};
  const regrown = (answered?.truncatedEnvironments ?? []).filter(
    (environmentId) => nextCursors[environmentId] === undefined,
  );
  const canContinue = !showingCarried && Object.keys(nextCursors).length > 0;
  const loadMore = () => {
    if (
      canContinue &&
      regrown.length === 0 &&
      samePullRequestListCursors(nextCursors, sentCursors)
    ) {
      listQuery.refresh(listTargets);
      return;
    }
    if (canContinue) {
      setPage({
        key: filterKey,
        size: regrown.length === 0 ? pageSize : Math.min(pageSize + PAGE_SIZE, MAX_PAGE_SIZE),
        cursors: nextCursors,
        regrown,
        turn: turnRefreshToken,
        // A failed read has no next cursor; keeping it listed keeps its Retry and its later rows.
        failed: listQuery.failed,
      });
      return;
    }
    setPage({
      key: filterKey,
      size: Math.min(pageSize + PAGE_SIZE, MAX_PAGE_SIZE),
      cursors: null,
      regrown: [],
      turn: turnRefreshToken,
      failed: [],
    });
  };

  const collapsedPage = () => {
    const loadedCount =
      ordered?.key === filterKey ? largestPullRequestReadCount(ordered.entries) : pageSize;
    return {
      key: filterKey,
      regrown: [],
      size: Math.min(
        Math.max(pageSize, Math.ceil(loadedCount / PAGE_SIZE) * PAGE_SIZE),
        MAX_PAGE_SIZE,
      ),
      cursors: null,
      turn: turnRefreshToken,
      failed: [],
    };
  };
  // Every list read refetches itself when a turn completes, but a continuation would refetch only
  // its later page and strand the rows before it, so the whole loaded list is asked for again.
  if (sentCursors !== null && page.turn !== turnRefreshToken) setPage(collapsedPage());

  const refreshList = (includeRelated = false, actedEnvironmentId?: EnvironmentId) => {
    const related = (
      includeRelated
        ? [
            ...baselineTargets,
            ...facetTargets,
            ...partitionTargets.authored,
            ...partitionTargets.reviewing,
          ]
        : []
    ).filter(
      ({ environmentId }) =>
        actedEnvironmentId === undefined || environmentId === actedEnvironmentId,
    );
    if (sentCursors === null) {
      listQuery.refresh([
        ...listTargets.filter(
          ({ environmentId }) =>
            actedEnvironmentId === undefined || environmentId === actedEnvironmentId,
        ),
        ...related,
      ]);
      return;
    }
    if (related.length > 0) listQuery.refresh(related);
    setPage(collapsedPage());
  };

  useLiveRefresh(
    () => {
      refreshList(true);
    },
    { enabled: pullRequestsSupported },
  );

  const viewers = baselineQuery.data?.viewers ?? listData?.viewers ?? EMPTY_VIEWERS;
  const listErrors = baselineQuery.data?.errors ?? listData?.errors ?? [];
  const facets = collectPullRequestListFacets(
    [
      ...(facetQuery.data?.entries ?? []),
      ...(baselineQuery.data?.entries ?? listData?.entries ?? []),
    ],
    search.state,
  );

  const heldEntries = ordered?.key === filterKey ? ordered.entries : (listData?.entries ?? []);
  const overlayInput = { state: search.state, filters };
  const shownEntries = usePendingListEntries(overlayInput, heldEntries);
  const shownBaseline = usePendingListEntries(
    overlayInput,
    typedParsed.filters.checks === undefined ? baselineQuery.data?.entries : undefined,
  );
  const shownAuthored = usePendingListEntries(
    overlayInput,
    partitionsWanted ? authoredQuery.data?.entries : undefined,
  );
  const shownReviewing = usePendingListEntries(
    overlayInput,
    partitionsWanted ? reviewingQuery.data?.entries : undefined,
  );
  const shownHeldAuthored = usePendingListEntries(overlayInput, heldPartitions?.authored);
  const shownHeldReviewing = usePendingListEntries(overlayInput, heldPartitions?.reviewing);
  const scrollRef = useRef<HTMLDivElement>(null);
  const {
    entries,
    listedPullRequestTabStatuses,
    groups,
    entriesByStatsKey,
    heldPullRequestsBySurface,
  } = pullRequestGroups({
    known: shownEntries,
    // The baseline was read without typed qualifiers, and rows cannot be checked for `checks:`.
    baseline:
      typedParsed.filters.checks === undefined && baselineQuery.data !== null
        ? shownBaseline
        : undefined,
    providers: baselineQuery.data?.providers ?? listData?.providers ?? [],
    viewers,
    involvement: search.involvement,
    localFilters,
    hasLocalFilters,
    text: typedParsed.text,
    answeredLocally: querySettled && !showingCarried,
    baselineEmpty,
    held:
      heldPartitions === undefined
        ? undefined
        : {
            authored: shownHeldAuthored,
            reviewing: shownHeldReviewing,
          },
    authored: partitionsWanted && authoredQuery.data !== null ? shownAuthored : undefined,
    reviewing: partitionsWanted && reviewingQuery.data !== null ? shownReviewing : undefined,
    partitionsWanted,
  });

  const visibleStatsKeys = useRef({ key: filterKey, values: new Set<string>() });
  const [statsByRow, setStatsByRow] = useState<PullRequestDiffStats>(() => new Map());
  // A panel without a host could be showing the same repository on another host.
  if (
    panelEnvironmentId !== null &&
    renderedPullRequestSurface?.host !== undefined &&
    panelSummary?.additions !== undefined &&
    panelSummary.deletions !== undefined
  ) {
    const stat = {
      ...panelSummary,
      host: renderedPullRequestSurface?.host,
      environmentId: panelEnvironmentId,
      additions: panelSummary.additions,
      deletions: panelSummary.deletions,
    };
    const previous = statsByRow.get(pullRequestDiffStatKey(stat));
    if (previous?.additions !== stat.additions || previous.deletions !== stat.deletions) {
      setStatsByRow(mergePullRequestDiffStats(statsByRow, [stat]));
    }
  }
  const [statsTargetState, setStatsTargetState] = useState<{
    readonly key: string;
    readonly batches: ReadonlyArray<PullRequestStatsBatch>;
  }>({ key: filterKey, batches: [] });
  const statsBatches = statsTargetState.key === filterKey ? statsTargetState.batches : [];
  const statsTargets = statsBatches.map(({ environmentId, input }) => ({
    environmentId,
    input,
  }));
  const statsQuery = usePullRequestListStats(statsTargets);
  const statsObserver = useRef<IntersectionObserver | null>(null);
  const statsRows = useRef(new Set<HTMLDivElement>());
  // Called from a row's ref cleanup, which keeps the render it attached in; this reads the latest.
  const releaseStatsRow = useStableCallback((key: string | undefined) => {
    const visible = visibleStatsKeys.current;
    if (
      statsPolicy !== "visible" ||
      key === undefined ||
      !visible.values.delete(key) ||
      statsQuery.isPending
    ) {
      return;
    }
    setStatsTargetState((current) => {
      if (current.key !== visible.key) return current;
      const batches = retainVisiblePullRequestStatsBatches(current.batches, visible.values);
      return batches.length === current.batches.length ? current : { key: current.key, batches };
    });
  });
  // Every row takes this as its ref, so a new identity would detach and reattach them all.
  const registerStatsRow = useStableCallback((node: HTMLDivElement | null) => {
    if (node === null || typeof IntersectionObserver === "undefined") return;
    statsRows.current.add(node);
    statsObserver.current?.observe(node);
    return () => {
      statsRows.current.delete(node);
      statsObserver.current?.unobserve(node);
      releaseStatsRow(node.dataset.pullRequestStatsKey);
    };
  });
  // Arriving stats must not re-run the effects that ask for them.
  const readStatsProgress = useEffectEvent(() => ({
    statsByRow,
    pending: statsQuery.isPending,
  }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- queues eager stats batches for the rows, reading known stats and visible keys held outside render
  useEffect(() => {
    if (statsPolicy !== "eager") return;
    const { statsByRow: known } = readStatsProgress();
    const candidateKeys = visibleStatsKeys.current.values;
    setStatsTargetState((current) => {
      const batches = current.key === filterKey ? current.batches : [];
      const added = pullRequestStatsRequestBatches({
        entriesByKey: entriesByStatsKey,
        candidateKeys,
        policy: statsPolicy,
        activeBatches: batches,
        statsByRow: known,
      });
      if (added.length === 0 && current.key === filterKey) return current;
      return { key: filterKey, batches: [...batches, ...added] };
    });
  }, [filterKey, entriesByStatsKey, statsPolicy]);
  // The observer outlives the rows it watches, so it reads the rows held at the time it fires.
  const readStatsRows = useEffectEvent(() => entriesByStatsKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- IntersectionObserver on rows requests stats for rows that scroll into view
  useEffect(() => {
    if (statsPolicy !== "visible" || typeof IntersectionObserver === "undefined") return;
    visibleStatsKeys.current = { key: filterKey, values: new Set() };
    const observer = new IntersectionObserver(
      (observed) => {
        const visible = visibleStatsKeys.current;
        if (visible.key !== filterKey) return;
        let changed = false;
        const entered = new Set<string>();
        const entriesByKey = readStatsRows();
        for (const item of observed) {
          const key = (item.target as HTMLElement).dataset.pullRequestStatsKey;
          if (key === undefined) continue;
          const wasVisible = visible.values.has(key);
          if (item.isIntersecting && entriesByKey.has(key)) {
            visible.values.add(key);
            if (!wasVisible) entered.add(key);
          } else {
            visible.values.delete(key);
          }
          if (wasVisible !== visible.values.has(key)) changed = true;
        }
        if (!changed) return;
        const progress = readStatsProgress();
        setStatsTargetState((current) => {
          const batches = current.key === filterKey ? current.batches : [];
          const retained = progress.pending
            ? batches
            : retainVisiblePullRequestStatsBatches(batches, visible.values);
          const added = pullRequestStatsRequestBatches({
            entriesByKey,
            candidateKeys: entered,
            policy: statsPolicy,
            activeBatches: batches,
            statsByRow: progress.statsByRow,
          });
          if (added.length === 0 && retained.length === batches.length) return current;
          return { key: filterKey, batches: [...retained, ...added] };
        });
      },
      { root: scrollRef.current, rootMargin: "480px" },
    );
    statsObserver.current = observer;
    for (const row of statsRows.current) observer.observe(row);
    return () => {
      observer.disconnect();
      if (statsObserver.current === observer) statsObserver.current = null;
    };
  }, [filterKey, statsPolicy]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- prunes stats batches to the observer's visible rows once a stats request settles
  useEffect(() => {
    if (statsPolicy !== "visible" || statsQuery.isPending) return;
    const visible = visibleStatsKeys.current;
    setStatsTargetState((current) => {
      if (current.key !== filterKey || visible.key !== filterKey) return current;
      const batches = retainVisiblePullRequestStatsBatches(current.batches, visible.values);
      return batches.length === current.batches.length ? current : { key: current.key, batches };
    });
  }, [filterKey, statsPolicy, statsQuery.isPending]);
  const [mergedStats, setMergedStats] = useState<typeof statsQuery.stats>(null);
  if (statsQuery.stats !== null && statsQuery.stats !== mergedStats) {
    const stats = statsQuery.stats;
    setMergedStats(stats);
    setStatsByRow((previous) => mergePullRequestDiffStats(previous, stats));
  }
  // Stable so a refresh that resumes after awaiting the host compares against the scope on screen
  // by then, not the one it started from.
  const refreshListAndStats = useStableCallback(
    (
      requestedStatsScope: PullRequestStatsScope = statsScope,
      actedEnvironmentId?: EnvironmentId,
    ) => {
      refreshList(true, actedEnvironmentId);
      const visible = visibleStatsKeys.current;
      const batches = pullRequestStatsRefreshBatches({
        requestedScope: requestedStatsScope,
        currentScope: statsScope,
        entriesByKey: entriesByStatsKey,
        candidateKeys: visible.key === requestedStatsScope.key ? visible.values : new Set(),
        statsByRow,
      });
      if (batches !== null) {
        setStatsTargetState({ key: requestedStatsScope.key, batches });
        statsQuery.refresh(
          batches
            .filter(({ environmentId }) =>
              actedEnvironmentId === undefined ? true : environmentId === actedEnvironmentId,
            )
            .map(({ environmentId, input }) => ({ environmentId, input })),
        );
      }
    },
  );
  const refreshFromHost = async () => {
    const requestedStatsScope = statsScope;
    setInvalidating(true);
    // Atom commands settle into results rather than throwing.
    await Promise.all(
      queryEnvironmentIds.map((environmentId) => invalidate({ environmentId, input: {} })),
    );
    listQuery.refresh([
      ...listTargetsFor(preferredEnvironmentQueries),
      ...baselineTargetsFor(preferredEnvironmentQueries),
    ]);
    setHostReads(resetPullRequestHosts);
    setInvalidating(false);
    refreshListAndStats(requestedStatsScope);
    setDetailRefreshToken((token) => token + 1);
  };
  const {
    hostEntries,
    displayGroups,
    shownCount,
    hostActionsOf,
    closeSweepRows,
    listedPullRequestsBySurface,
  } = usePullRequestDisplayGroups({
    answered,
    allHostsAnswered:
      !sentCursors && !activeQuery.isPending && !activeQuery.error && activeQuery.data !== null,
    host: search.host,
    hostScopeKey: `${environmentKey}:${scopedProject ? pullRequestProjectKey(scopedProject) : (scopedProjectId ?? "")}`,
    expectedHosts,
    groups,
    statsByRow,
    overrides,
    state: search.state,
    localFilters,
    hasLocalFilters,
    viewers,
    sort,
    text: typedParsed.text,
    involvement: search.involvement,
  });
  const showProvider = hostEntries.length > 1;
  const [closeSweepKeys, setCloseSweepKeys] = useState<ReadonlySet<string>>(() => new Set());
  const closeSensorRef = useRef<SidebarPointerSensor | null>(null);
  // A sweep spans many renders; each step reads the rows on screen at that moment.
  const readCloseSweep = useStableCallback(() => ({
    displayGroups,
    closeSweepRows,
    closingKeys,
    closeBatch,
    hostActionsOf,
  }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the pointer close-sweep sensor when the list changes or on unmount
  useEffect(
    () => () => closeSensorRef.current?.cancel(),
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- The pointer sensor lives outside React; a new list under a sweep in progress must end it.
    [filterKey, search.q, sort],
  );
  const startCloseSweep = useStableCallback(
    (entry: EnvironmentPullRequestEntry, event: PointerEvent) => {
      closeSensorRef.current?.cancel();
      const originKey = pullRequestEntryKey(entry);
      const group = readCloseSweep().displayGroups.find((candidate) =>
        candidate.entries.some((row) => pullRequestEntryKey(row) === originKey),
      );
      if (!group || readCloseSweep().closingKeys.has(originKey)) return;
      const orderedKeys = readCloseSweep().displayGroups.flatMap((candidate) =>
        candidate.entries.map(pullRequestEntryKey),
      );
      const canClose = (key: string) => {
        const row = readCloseSweep().closeSweepRows.get(key);
        return (
          row?.groupKey === group.key &&
          row.entry.state === "open" &&
          readCloseSweep().hostActionsOf(row.entry).has("close") &&
          !readCloseSweep().closingKeys.has(key) &&
          !scrollRef.current?.querySelector(
            `[data-pull-request-key="${CSS.escape(key)}"] [data-pull-request-action-pending="true"]`,
          )
        );
      };
      let sweptKeys: string[] = [];
      let targetKey: string | null = null;
      const sweepTo = (key: string) => {
        if (key === targetKey) return;
        targetKey = key;
        sweptKeys = resolveSidebarSweepKeys(orderedKeys, originKey, key, canClose);
        setCloseSweepKeys(new Set(sweptKeys));
      };
      // Only while a sweep runs: Escape ends it, ahead of any other scope that would also take it.
      const releaseEscape = registerCommands(
        {},
        {
          capture: true,
          onKeyDown: (keyEvent) => {
            if (keyEvent.key !== "Escape") return false;
            keyEvent.preventDefault();
            sensor.cancel();
          },
        },
      );
      const sensor = new SidebarPointerSensor({
        active: originKey,
        event,
        options: {
          distance: 6,
          onAttach: () => {},
          onFinish: () => {
            releaseEscape();
            if (closeSensorRef.current === sensor) closeSensorRef.current = null;
            setCloseSweepKeys(new Set());
          },
        },
        onPending: () => {},
        onStart: () => sweepTo(originKey),
        onMove: ({ y }) => {
          const viewport = scrollRef.current;
          if (!viewport) return;
          const bounds = viewport.getBoundingClientRect();
          const visibleY = Math.min(Math.max(y, bounds.top), bounds.bottom - 1);
          let key: string | null = null;
          for (const row of viewport.querySelectorAll<HTMLElement>("[data-pull-request-key]")) {
            if (key !== null && row.getBoundingClientRect().top > visibleY) break;
            key = row.dataset.pullRequestKey ?? null;
          }
          if (key !== null) sweepTo(key);
        },
        onEnd: () => {
          const batch = sweptKeys.filter(canClose).flatMap((key) => {
            const row = readCloseSweep().closeSweepRows.get(key);
            return row ? [row.entry] : [];
          });
          void readCloseSweep().closeBatch(batch);
        },
        onCancel: () => {},
        onAbort: () => {},
      });
      closeSensorRef.current = sensor;
    },
  );
  const rightPanelAvailable = selectedPullRequestSurface !== null;
  const [maximized, setMaximized] = useState(false);
  const rightPanelMaximized = rightPanelState.isOpen && maximized;
  if (!rightPanelState.isOpen && maximized) setMaximized(false);
  const toggleRightPanelMaximized = () => {
    if (rightPanelState.isOpen) {
      setMaximized((value) => !value);
      return;
    }
    // A closed panel opens straight into maximized.
    if (!rightPanelAvailable) return;
    toggleRightPanel();
    setMaximized(true);
  };
  const onGuideShown = () => setMaximized(true);
  // updateSearch leaves selectedUrl out, so a reload does not reveal the link again.
  const consumeLinkedUrl = useEffectEvent(() => updateSearch({}));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the URL-linked pull request in the right panel store
  useEffect(() => {
    if (!pullRequestsSupported || rightPanelRef === null || linkedSelection === null) return;
    useRightPanelStore.getState().openPullRequest(rightPanelRef, linkedSelection);
    if (linkedSelection.revealUrl !== undefined) consumeLinkedUrl();
  }, [linkedSelection, pullRequestsSupported, rightPanelRef]);

  const selected =
    rightPanelState.isOpen && activePullRequestSurface !== null
      ? {
          environmentId: activePullRequestSurface.environmentId,
          repository: activePullRequestSurface.repository,
          number: activePullRequestSurface.number,
          projectId: activePullRequestSurface.projectId as ProjectId,
          host:
            activePullRequestSurface.host ??
            (selectedProject?.repositoryIdentity
              ? sourceControlClients.changeRequestHost(
                  selectedProject.repositoryIdentity,
                  selectedProject.repositoryIdentity.provider,
                )
              : undefined),
        }
      : null;

  const selectSurfaceInUrl = (surface: PullRequestSurface | null) =>
    updateSearch(
      surface === null
        ? clearedSelection
        : {
            repository: surface.repository,
            number: surface.number,
            selectedProjectId: surface.projectId as ProjectId,
            selectedHost: surface.host,
            ...(surface.environmentId === undefined
              ? {}
              : { selectedEnvironmentId: surface.environmentId as EnvironmentId }),
          },
    );

  const toggleRightPanel = () => {
    if (rightPanelRef === null) return;
    if (rightPanelState.isOpen) {
      useRightPanelStore.getState().close(rightPanelRef);
      updateSearch(clearedSelection);
      return;
    }
    if (selectedPullRequestSurface === null) return;
    useRightPanelStore.getState().show(rightPanelRef);
    selectSurfaceInUrl(selectedPullRequestSurface);
  };

  const unavailableProjects = new Map(
    listErrors.map(
      (error) =>
        [
          pullRequestProjectKey({ id: error.projectId, environmentId: error.environmentId }),
          error.message,
        ] as const,
    ),
  );

  const prefetchEntry = usePullRequestIntentPrefetch((entry) =>
    listedPullRequestsBySurface.has(pullRequestListEntryId(entry)),
  );
  const selectEntry = (entry: PullRequestRowTarget) => {
    if (rightPanelRef === null) return;
    useRightPanelStore.getState().openPullRequest(rightPanelRef, entry);
    updateSearch({
      repository: entry.repository,
      number: entry.number,
      selectedProjectId: entry.projectId,
      selectedEnvironmentId: entry.environmentId,
      selectedHost: entry.host,
    });
  };

  const searchInput = (
    <PullRequestSearchInput
      value={search.q ?? ""}
      label={gt`Search pull requests`}
      placeholder={gt`Search pull requests, or label:bug`}
      busy={typedQuery.length > 0 && (!querySettled || showingCarried)}
      onChange={(query) => updateListScope({ q: query || undefined })}
      onSubmit={submitQuery}
    />
  );
  const panelToggleControls = (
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
      rightPanelAvailable={rightPanelAvailable}
      rightPanelOpen={rightPanelState.isOpen}
      rightPanelShortcutLabel={shortcutLabelForCommand(keybindings, "rightPanel.toggle")}
      rightPanelUnavailableLabel={gt`Select a pull request first`}
      onToggleTerminal={() => undefined}
      onToggleRightPanel={toggleRightPanel}
    />
  );
  // While the panel is open its tab strip carries these, so a maximized panel can come back.
  const openPanelControls = (
    <div className="mr-px flex items-center gap-1">
      <RightPanelMaximizeControl
        maximized={rightPanelMaximized}
        onToggle={toggleRightPanelMaximized}
        shortcutLabel={shortcutLabelForCommand(keybindings, "rightPanel.toggleMaximized")}
      />
      {panelToggleControls}
    </div>
  );
  const listError = listQuery.error
    ? `${environmentLabels.get(listQuery.error.environmentId) || gt`Environment`}: ${listQuery.error.message}`
    : null;
  const carriedToNothing =
    shownCount === 0 &&
    typedQuery.length === 0 &&
    (!querySettled || (showingCarried && listQuery.isPending));
  const stateOptions = resolveFilterOptions(STATE_TABS, resolve);
  const involvementOptions = resolveFilterOptions(INVOLVEMENT_TABS, resolve);
  const stateLabel = stateOptions.find((option) => option.value === search.state)?.label;
  const involvementLabel = involvementOptions.find(
    (option) => option.value === search.involvement,
  )?.label;
  // Capy's "Ready to merge" pill is an open list narrowed to approved pull requests whose checks pass.
  const readyToMerge =
    search.state === "open" && search.review === "approved" && search.checks === "passing";
  type StatePill = PullRequestListState | "ready";
  const statePill: StatePill = readyToMerge ? "ready" : search.state;
  const selectStatePill = (pill: StatePill) => {
    const leaveReady = readyToMerge ? { review: undefined, checks: undefined } : {};
    if (pill === "ready") {
      updateListScope({ state: "open", review: "approved", checks: "passing" });
      return;
    }
    updateListScope({ state: pill, ...leaveReady });
  };
  const listTitle = readyToMerge
    ? gt`Ready to merge`
    : search.involvement !== "all" && involvementLabel
      ? involvementLabel
      : search.state === "all"
        ? gt`Pull requests`
        : (stateLabel ?? gt`Pull requests`);
  const filtered =
    menuFiltered ||
    search.state !== "open" ||
    search.involvement !== "all" ||
    scopedProjectId !== undefined ||
    search.host !== undefined;
  const clearFilters = () =>
    updateListScope({
      state: "open",
      involvement: "all",
      draft: undefined,
      review: undefined,
      checks: undefined,
      author: undefined,
      labels: undefined,
      host: undefined,
      projectId: undefined,
      environmentId: undefined,
    });
  const listBody = (
    <div className="flex flex-col gap-1.5">
      {!capabilityKnown ? (
        <CapyListSkeleton caption={gt`Loading pull requests…`} />
      ) : !pullRequestsSupported ? (
        <CapyEmptyState
          icon={<PullRequestGlyph.pullRequest aria-hidden className="size-4" />}
          title={gt`Pull requests unavailable`}
          description={gt`Update your T3 Code servers to browse pull requests.`}
        />
      ) : firstLoad ? (
        <CapyListSkeleton caption={gt`Loading pull requests…`} />
      ) : listError && shownCount === 0 ? (
        <CapyEmptyState
          icon={<PullRequestGlyph.pullRequest aria-hidden className="size-4" />}
          title={gt`Could not load pull requests`}
          description={listError}
        >
          <CapyTextButton disabled={listQuery.isPending} onClick={listQuery.retry}>
            <T>Retry</T>
          </CapyTextButton>
        </CapyEmptyState>
      ) : carriedToNothing ? (
        <CapyListSkeleton />
      ) : shownCount === 0 ? (
        <PullRequestListEmptyState
          hasProjects={!projectsKnown || projects.length > 0}
          refreshing={refreshing}
          onRefresh={() => void refreshFromHost()}
          query={typedQuery}
          filtered={filtered}
          searching={typedQuery.length > 0 && (!querySettled || showingCarried)}
          canLoadMore={listData?.truncated === true && (canContinue || pageSize < MAX_PAGE_SIZE)}
          loadingMore={loadingMore}
          onClearQuery={() => updateListScope({ q: undefined })}
          onClearFilters={clearFilters}
          onLoadMore={loadMore}
        />
      ) : (
        <PullRequestListGroups
          groups={displayGroups}
          fallbackTitle={listTitle}
          environmentLabels={capableEnvironments.length > 1 ? environmentLabels : null}
          query={typedParsed.text}
          selected={selected}
          showProvider={showProvider}
          statsRef={registerStatsRow}
          onSelect={selectEntry}
          onIntent={prefetchEntry}
          hostActionsOf={hostActionsOf}
          onActed={onSpeedAction}
          closingKeys={closingKeys}
          sweepingKeys={closeSweepKeys}
          onCloseSweepStart={startCloseSweep}
        />
      )}

      {listError && shownCount > 0 ? (
        <CapyNotice
          tone="warning"
          action={
            <CapyTextButton onClick={listQuery.retry}>
              <T>Retry</T>
            </CapyTextButton>
          }
        >
          {gt`${{ error: listError }} Showing the last pull requests loaded.`}
        </CapyNotice>
      ) : null}
      {listData?.truncated && entries.length > 0 ? (
        <div className="flex justify-center py-3 text-xs text-muted-foreground">
          {loadingMore ? (
            <span className="flex items-center gap-2">
              <Spinner aria-hidden size="sm" />
              {sentCursors === null ? gt`Updating pull requests` : gt`Loading more`}
            </span>
          ) : canContinue || pageSize < MAX_PAGE_SIZE ? (
            <CapyTextButton onClick={loadMore} disabled={listQuery.isPending || showingCarried}>
              <T>Load more pull requests</T>
            </CapyTextButton>
          ) : (
            <span>
              <T>Narrow your search to find more pull requests.</T>
            </span>
          )}
        </div>
      ) : null}
    </div>
  );
  const hostMenuOptions: ReadonlyArray<PullRequestFilterOption<string>> = [
    { value: "", label: gt({ context: "all hosts" })`All`, Icon: Plug2Icon },
    ...hostEntries.map((entry) => {
      const summary = "configured" in entry ? entry : undefined;
      return {
        value: entry.host,
        label: pullRequestHostLabel(hostEntries, entry),
        Icon: getSourceControlPresentationForKind(entry.kind).Icon,
        ...(summary === undefined || summary.configured
          ? {}
          : { unavailable: summary.detail ?? gt`This host could not be read.` }),
      };
    }),
  ];
  const serverMenuOptions: ReadonlyArray<PullRequestFilterOption<string>> = [
    { value: "", label: gt`All servers`, Icon: LayersIcon },
    ...capableEnvironments.map((environment) => ({
      value: environment.environmentId,
      label: environment.label,
      Icon: environmentMachineIcon(resolveEnvironmentMachineKind(environment.serverConfig)),
    })),
  ];
  const sortMenu = (
    <CapyRadioMenu
      label={gt`Display options`}
      icon={SlidersVerticalIcon}
      heading={<T>Order by</T>}
      value={sort}
      options={resolveFilterOptions(SORT_OPTIONS, resolve)}
      onChange={(next) => updateListScope({ sort: next })}
    />
  );
  const filtersMenu = (
    <PullRequestFiltersMenuInSidebarOrder
      onOpenChange={setFiltersOpen}
      state={search.state}
      stateOptions={stateOptions}
      onState={(state) => updateListScope({ state })}
      involvement={search.involvement}
      involvementOptions={involvementOptions}
      onInvolvement={(involvement) => updateListScope({ involvement })}
      filters={pullRequestMenuFilters(typedParsed.filters, menuFilters)}
      onFilters={(value) => {
        const { query, filters: next } = applyPullRequestFilterChange(
          typedQuery,
          menuFilters,
          value,
        );
        updateListScope({
          ...(query === typedQuery ? {} : { q: query || undefined }),
          draft: next.draft,
          review: next.review,
          checks: next.checks,
          author: next.author,
          labels: next.labels?.flatMap((group) => group),
        });
      }}
      authorOptions={facets.authors}
      labelOptions={facets.labels}
      optionScope={filterOptionScope}
      host={search.host}
      hostOptions={hostMenuOptions}
      onHost={(host) => updateListScope({ host })}
      server={scopedEnvironmentId ?? undefined}
      serverOptions={serverMenuOptions}
      onServer={(server) => updateListScope({ environmentId: server, projectId: undefined })}
      projects={scopedProjects}
      projectId={scopedProjectId}
      projectEnvironmentId={scopedProject?.environmentId}
      unavailable={unavailableProjects}
      onProject={(projectId, environmentId) =>
        updateListScope(environmentId === undefined ? { projectId } : { projectId, environmentId })
      }
    />
  );
  const reviewLabel =
    search.review === "approved"
      ? gt`Approved`
      : search.review === "changes-requested"
        ? gt`Changes requested`
        : search.review === "review-required"
          ? gt`Review required`
          : gt({ context: "no review" })`None`;
  const labels = search.labels ?? [];
  const serverLabel =
    scopedEnvironmentId && capableEnvironments.length > 1
      ? environmentLabels.get(scopedEnvironmentId)
      : undefined;
  const chips = [
    search.state === "all" || readyToMerge ? null : (
      <CapyFilterChip
        key="state"
        icon={PullRequestGlyph.pullRequest}
        field={gt({ context: "pull request filter" })`State`}
        operator={gt`is`}
        value={stateLabel}
        onRemove={() => updateListScope({ state: "all" })}
      />
    ),
    readyToMerge ? (
      <CapyFilterChip
        key="ready"
        icon={PullRequestGlyph.merged}
        field={gt({ context: "pull request filter" })`State`}
        operator={gt`is`}
        value={gt`Ready to merge`}
        onRemove={() => updateListScope({ review: undefined, checks: undefined })}
      />
    ) : null,
    search.involvement === "all" ? null : (
      <CapyFilterChip
        key="involvement"
        icon={UsersIcon}
        field={gt`Involvement`}
        operator={gt`is`}
        value={involvementLabel}
        onRemove={() => updateListScope({ involvement: "all" })}
      />
    ),
    search.draft === undefined ? null : (
      <CapyFilterChip
        key="draft"
        icon={PullRequestGlyph.draft}
        field={gt`Drafts`}
        operator={gt`are`}
        value={search.draft === "only" ? gt`Only drafts` : gt`Hidden`}
        onRemove={() => updateListScope({ draft: undefined })}
      />
    ),
    search.review === undefined || readyToMerge ? null : (
      <CapyFilterChip
        key="review"
        icon={EyeIcon}
        field={gt`Review`}
        operator={gt`is`}
        value={reviewLabel}
        onRemove={() => updateListScope({ review: undefined })}
      />
    ),
    search.checks === undefined || readyToMerge ? null : (
      <CapyFilterChip
        key="checks"
        icon={CircleCheckIcon}
        field={gt`Checks`}
        operator={gt`are`}
        value={search.checks === "passing" ? gt`Passing` : gt`Failing`}
        onRemove={() => updateListScope({ checks: undefined })}
      />
    ),
    search.author === undefined ? null : (
      <CapyFilterChip
        key="author"
        icon={UserRoundIcon}
        field={gt`Author`}
        operator={gt`is`}
        value={search.author}
        onRemove={() => updateListScope({ author: undefined })}
      />
    ),
    labels.length === 0 ? null : (
      <CapyFilterChip
        key="labels"
        icon={TagIcon}
        field={gt`Label`}
        operator={labels.length === 1 ? gt`is` : gt`includes all of`}
        value={
          labels.length === 1
            ? labels[0]
            : gt`${plural(
                { count: labels.length },
                {
                  one: part`${{ count: labels.length }} label`,
                  other: part`${{ count: labels.length }} labels`,
                },
              )}`
        }
        onRemove={() => updateListScope({ labels: undefined })}
      />
    ),
    search.host === undefined ? null : (
      <CapyFilterChip
        key="host"
        icon={Plug2Icon}
        field={gt`Host`}
        operator={gt`is`}
        value={search.host}
        onRemove={() => updateListScope({ host: undefined })}
      />
    ),
    scopedProject === undefined && scopedProjectId === undefined ? null : (
      <CapyFilterChip
        key="project"
        icon={FolderGit2Icon}
        field={gt`Project`}
        operator={gt`is`}
        value={scopedProject?.title ?? scopedProjectId}
        onRemove={() => updateListScope({ projectId: undefined })}
      />
    ),
    serverLabel === undefined ? null : (
      <CapyFilterChip
        key="server"
        icon={ServerIcon}
        field={gt`Server`}
        operator={gt`is`}
        value={serverLabel}
        onRemove={() => updateListScope({ environmentId: undefined, projectId: undefined })}
      />
    ),
  ].filter((chip) => chip !== null);
  const toolbar = (
    <>
      <CapySegmented<StatePill>
        value={statePill}
        onChange={selectStatePill}
        options={[
          { value: "open", label: gt({ context: "pull request state" })`Open` },
          { value: "ready", label: gt`Ready to merge` },
          { value: "merged", label: gt({ context: "pull request state" })`Merged` },
          { value: "all", label: gt({ context: "pull request filter" })`All` },
        ]}
        trailing={
          <>
            {filtersMenu}
            {sortMenu}
            <SavedViewsMenu
              compact
              kind={PULL_REQUEST_SAVED_VIEWS}
              preferences={search}
              onApply={(preferences) => updateListScope(pullRequestSavedViewPatch(preferences))}
            />
          </>
        }
      />
      {chips.length > 0 ? (
        <CapyChipRow onClear={filtered ? clearFilters : undefined}>{chips}</CapyChipRow>
      ) : null}
    </>
  );
  useCapyFindShortcut(openSearch, !rightPanelMaximized);
  const columnProps = {
    refreshing,
    onRefresh: () => void refreshFromHost(),
    searchOpen,
    searchFocusKey,
    onSearchOpenChange: (open: boolean) => {
      if (open) {
        openSearch();
        return;
      }
      setSearchToggled(false);
      if (search.q) updateListScope({ q: undefined });
    },
    searchInput,
    toolbar,
    titlebarControls: rightPanelState.isOpen || !pullRequestsSupported ? null : panelToggleControls,
    rightPanelOpen: rightPanelState.isOpen,
    maximizedAway: rightPanelMaximized,
    listBody,
    scrollRef,
  };

  const activateSurface = (surface: PullRequestSurface) => {
    if (rightPanelRef === null) return;
    useRightPanelStore.getState().activateSurface(rightPanelRef, surface.id);
    selectSurfaceInUrl(surface);
  };
  const closeSurfaces = (surfaces: readonly RightPanelSurface[]) => {
    if (rightPanelRef === null) return;
    useRightPanelStore.getState().closeSurfaces(
      rightPanelRef,
      surfaces.map((surface) => surface.id),
    );
    const next = selectActiveRightPanelSurface(
      useRightPanelStore.getState().byThreadKey,
      rightPanelRef,
    );
    selectSurfaceInUrl(next?.kind === "pull-request" ? next : null);
  };
  const closeOtherSurfaces = (surface: PullRequestSurface) => {
    if (rightPanelRef === null) return;
    useRightPanelStore.getState().closeOtherSurfaces(rightPanelRef, surface.id);
    selectSurfaceInUrl(surface);
  };
  const closeSurfacesToRight = (surface: PullRequestSurface) => {
    if (rightPanelRef === null) return;
    useRightPanelStore.getState().closeSurfacesToRight(rightPanelRef, surface.id);
    const next = selectActiveRightPanelSurface(
      useRightPanelStore.getState().byThreadKey,
      rightPanelRef,
    );
    selectSurfaceInUrl(next?.kind === "pull-request" ? next : null);
  };
  const closeAllSurfaces = () => {
    if (rightPanelRef === null) return;
    useRightPanelStore.getState().closeAllSurfaces(rightPanelRef);
    selectSurfaceInUrl(null);
  };

  const copyPullRequestFromShortcut = useEffectEvent((event: KeyboardEvent) => {
    const target = readActiveCopyTarget();
    if (target === null) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) void copyActiveReference(target, { notifySuccess: true });
  });
  const rightPanelTabsRef = useRef<RightPanelTabsHandle>(null);
  const closeActiveSurfaceFromShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (activePullRequestSurface === null) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat && !rightPanelTabsRef.current?.closeSelectedTabs())
      closeSurfaces([activePullRequestSurface]);
  });
  const toggleRightPanelFromShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (!rightPanelAvailable) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) toggleRightPanel();
  });
  const toggleRightPanelMaximizedFromShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (!rightPanelState.isOpen && !rightPanelAvailable) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) toggleRightPanelMaximized();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- document keydown listener for the right panel and copy-reference shortcuts
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isCommandPaletteOpen()) return;
      const command = resolveShortcutCommand(event, keybindings, {
        context: getShortcutContext(),
      });
      if (isRightPanelShortcutBlockedByContextMenu(command)) return;
      const isCloseOrToggle = command === "rightPanel.close" || command === "rightPanel.toggle";
      if (isCloseOrToggle && document.querySelector(TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR) !== null)
        return;
      if (command === "rightPanel.close") closeActiveSurfaceFromShortcut(event);
      if (command === "rightPanel.toggle") toggleRightPanelFromShortcut(event);
      if (command === "rightPanel.toggleMaximized") toggleRightPanelMaximizedFromShortcut(event);
      if (command === "thread.copyReference") copyPullRequestFromShortcut(event);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [keybindings]);

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="relative flex min-h-0 flex-1">
        <PullRequestsColumn {...columnProps} />

        {rightPanelPresent && renderedPullRequestSurface && panelEnvironmentId !== null ? (
          <RightPanelTabs
            ref={rightPanelTabsRef}
            mode="inline"
            open={rightPanelState.isOpen}
            maximized={rightPanelMaximized}
            layoutControls={rightPanelState.isOpen ? openPanelControls : null}
            keybindings={keybindings}
            getShortcutContext={getShortcutContext}
            widthStorageKey="t3code:pull-request-panel-width"
            defaultWidth={typeof window === "undefined" ? 640 : Math.floor(window.innerWidth / 2)}
            surfaces={renderedRightPanelSurfaces}
            environmentId={panelEnvironmentId}
            activeSurfaceId={renderedPullRequestSurface.id}
            pendingSurfaceIds={EMPTY_PENDING_SURFACES}
            previewSessions={EMPTY_PREVIEW_SESSIONS}
            desktopByTabId={EMPTY_PREVIEW_DESKTOP_STATE}
            terminalLabelsById={EMPTY_TERMINAL_LABELS}
            onActivate={(surface) => {
              if (surface.kind === "pull-request") activateSurface(surface);
            }}
            onCloseSurface={(surface) => closeSurfaces([surface])}
            onCloseSelectedSurfaces={closeSurfaces}
            onCloseOtherSurfaces={(surface) => {
              if (surface.kind === "pull-request") closeOtherSurfaces(surface);
            }}
            onCloseSurfacesToRight={(surface) => {
              if (surface.kind === "pull-request") closeSurfacesToRight(surface);
            }}
            onCloseAllSurfaces={closeAllSurfaces}
            onMoveSurfaces={(surfaceIds, targetId) => {
              if (rightPanelRef !== null)
                useRightPanelStore.getState().moveSurfaces(rightPanelRef, surfaceIds, targetId);
            }}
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
            pullRequestStatusSeeds={listedPullRequestTabStatuses}
          >
            <PullRequestDetailPanel
              getShortcutContext={getShortcutContext}
              shortcutsEnabled={activePullRequestSurface?.id === renderedPullRequestSurface.id}
              key={renderedPullRequestSurface.id}
              revealUrl={renderedPullRequestSurface.revealUrl}
              onRevealSettled={(revealUrl) => {
                if (rightPanelRef === null) return;
                useRightPanelStore
                  .getState()
                  .settlePullRequestReveal(rightPanelRef, renderedPullRequestSurface.id, revealUrl);
              }}
              environmentId={panelEnvironmentId}
              onGuideShown={onGuideShown}
              onSelectPullRequest={(reference) => {
                if (rightPanelRef === null) return;
                useRightPanelStore.getState().openPullRequest(rightPanelRef, {
                  projectId: reference.projectId,
                  repository: reference.repository,
                  number: reference.number,
                  ...(reference.host ? { host: reference.host } : {}),
                  environmentId: panelEnvironmentId,
                });
                updateSearch({
                  repository: reference.repository,
                  number: reference.number,
                  selectedHost: reference.host,
                  selectedProjectId: reference.projectId,
                  selectedEnvironmentId: panelEnvironmentId,
                });
              }}
              reference={pullRequestPanelReference({
                ...renderedPullRequestSurface,
                projectId: renderedPullRequestSurface.projectId as ProjectId,
              })}
              listEntry={
                listedPullRequestsBySurface.get(
                  pullRequestListEntryId(renderedPullRequestSurface),
                ) ?? null
              }
              refreshToken={detailRefreshToken}
              tabOnPage
              onActed={(action, phase = "done", reply) => {
                // From every row held, not the ones on screen: a pull request closed from an open
                // list has left the screen, and reopening it has to find it anyway.
                const acted = heldPullRequestsBySurface.get(
                  pullRequestListEntryId(renderedPullRequestSurface),
                );
                if (reply !== undefined) {
                  if (acted !== undefined) {
                    if (action !== undefined) overrideEntry(acted, action, reply);
                    detailOverrideTokens.current.delete(pullRequestEntryKey(acted));
                  }
                  return;
                }
                const stateOnly =
                  action !== undefined &&
                  acted !== undefined &&
                  pullRequestOverrideAfterAction(acted, action, new Date(), 0) !== null;
                if (stateOnly) {
                  const key = pullRequestEntryKey(acted);
                  if (phase === "sent" && action !== "merge") {
                    detailOverrideTokens.current.set(key, overrideEntry(acted, action));
                  }
                  if (phase === "failed" && action !== "merge") {
                    revertOverride(key, detailOverrideTokens.current.get(key) ?? null);
                  }
                  if (phase !== "sent") detailOverrideTokens.current.delete(key);
                  if (phase === "done" && action === "merge") {
                    overrideEntry(acted, action);
                    refreshListAndStats(undefined, panelEnvironmentId);
                  }
                  return;
                }
                if (phase === "done") refreshListAndStats(undefined, panelEnvironmentId);
              }}
            />
          </RightPanelTabs>
        ) : null}
      </div>
    </SidebarInset>
  );
}

function PullRequestFiltersMenuInSidebarOrder(
  props: ComponentProps<typeof PullRequestFiltersMenu>,
) {
  const sidebarProjectGroups = useSidebarProjectGroups();
  const projects = sortProjectsByGroupOrder(props.projects, sidebarProjectGroups);
  return <PullRequestFiltersMenu {...props} projects={projects} />;
}
