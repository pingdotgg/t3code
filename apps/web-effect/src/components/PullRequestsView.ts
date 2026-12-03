import { Command, Component, Router, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import * as Stream from "effect/Stream";
import {
  PullRequestInvolvement,
  PullRequestListState,
  ProjectId,
  ScopedProjectRef,
  ScopedThreadRef,
  EnvironmentId,
  ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { msg, plural, part } from "gt-i18n";
import {
  ArrowDownUp,
  CircleCheck,
  CircleDashed,
  CircleSlash,
  CircleX,
  Eye,
  EyeOff,
  FolderGit2,
  GitMerge,
  GitPullRequestArrow,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Layers,
  PenLine,
  Plug2,
  RefreshCw,
  Search,
  Tag,
  UserRound,
  Users,
} from "lucide";

import { I18n } from "../i18n/I18n.ts";
import { messagesFor } from "../i18n/messages.ts";
import { ShowNativeMenu } from "./desktop/menus/nativeMenu.ts";
import {
  Alert,
  Button,
  Empty,
  LucideIcon,
  PlainButton,
  SearchInput,
  Separator,
  Spinner,
  Tooltip,
  VirtualList,
} from "../ui/index.ts";
import {
  ChoiceMenu,
  FiltersMenu,
  ListMenuState,
  OpenExternal,
  PanelTabStrip,
  ListPanel,
  PanelToggle,
  nativeRowMenu,
  RowContextMenu,
  SavedViewsMenu,
  SaveViewDialog,
  savedViewSchema,
  type FilterGroup,
  listPanelShortcuts,
} from "./pullRequest/listShared.ts";
import {
  preferencesOfSearch,
  pullRequestListPreferencesStore,
} from "./pullRequest/pullRequestListPreferences.ts";
import { SORT_OPTIONS } from "./pullRequest/listSort.ts";
import { PullRequestDetailPanel } from "./pullRequest/PullRequestDetailPanel.ts";
import {
  ActorLabel,
  ChecksStateGlyph,
  ConflictGlyph,
  CopyToClipboard,
  HostMark,
  DiffStat,
  ListGhost,
  listNavigationStep,
  providerPresentation,
  PullRequestStateGlyph,
  ReviewDecisionGlyph,
  RowLabels,
  TEXT_2XS,
} from "./pullRequest/presentation.ts";
import {
  activeFilterCount,
  CLEAR_FILTERS,
  collectFacets,
  EMPTY_LIST,
  labelColor,
  listArgsOf,
  listDataOf,
  pickFilter,
  selectedOf,
  selectPatch,
  toggleLabel,
  visibleGroups,
  type ListGroup,
  type SearchPatch,
} from "./pullRequest/pullRequestList.ts";
import {
  entryRef,
  GetPullRequestStats,
  ListPullRequestPartitions,
  ListPullRequests,
  missingStats,
  RefreshPullRequests,
  RestoredPullRequestList,
  type ListPage,
  type Partitions,
  type RestoredList,
} from "./pullRequest/pullRequestListQueries.ts";
import { PullRequestRefArgs, pullRequestRefKey } from "./pullRequest/pullRequestRef.ts";
import { PrefetchPullRequest } from "./pullRequest/pullRequestWrites.ts";
import {
  ChecksFilter,
  DraftFilter,
  PullRequestListSort,
  PullRequestsRoutes,
  ReviewFilter,
  type PullRequestsRoute,
  type PullRequestsSearch,
} from "./pullRequest/pullRequestsRoute.ts";
import { formatRelativeTimeLabel } from "../lib/time.ts";
import * as SourceControlApi from "../services/SourceControlApi.ts";
import { storedJson } from "../lib/storage.ts";

const SavedFilters = Schema.Struct({
  state: PullRequestListState,
  involvement: PullRequestInvolvement,
  sort: PullRequestListSort,
  draft: DraftFilter,
  review: ReviewFilter,
  checks: ChecksFilter,
  author: Schema.optional(Schema.String),
  labels: Schema.optional(Schema.Array(Schema.String)),
  q: Schema.optional(Schema.String),
  projectId: Schema.optional(ProjectId),
  host: Schema.optional(Schema.String),
  environmentId: Schema.optional(EnvironmentId),
});
const SavedView = savedViewSchema(SavedFilters);
type SavedView = typeof SavedView.Type;
const savedViewsStore = storedJson("t3.webEffect.pullRequests.savedViews", Schema.Array(SavedView));

const savedFiltersOf = (search: PullRequestsSearch): typeof SavedFilters.Type => ({
  state: search.state,
  involvement: search.involvement,
  sort: search.sort,
  draft: search.draft,
  review: search.review,
  checks: search.checks,
  ...(search.author === undefined ? {} : { author: search.author }),
  ...(search.labels === undefined ? {} : { labels: search.labels }),
  ...(search.q === undefined ? {} : { q: search.q }),
  ...(search.projectId === undefined ? {} : { projectId: search.projectId }),
  ...(search.host === undefined ? {} : { host: search.host }),
  ...(search.environmentId === undefined ? {} : { environmentId: search.environmentId }),
});

const RowMenu = Schema.Struct({ key: Schema.String, x: Schema.Number, y: Schema.Number });

export const PullRequestEnvironment = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  primary: Schema.Boolean,
  /** The environment's projects, as the rows name them. */
  projectIds: Schema.Array(ProjectId),
});
export type PullRequestEnvironment = typeof PullRequestEnvironment.Type;

export const PullRequestsProps = Schema.Struct({
  theme: Schema.Literals(["dark", "light"]),
  /** The connected environments; with several, rows name theirs and a Server filter shows. */
  environments: Schema.optional(Schema.Array(PullRequestEnvironment)),
  /** The page's route; its search holds the filters and the open pull request. */
  route: Schema.optional(PullRequestsRoutes),
  /** The shell's pending find, by `seq`: the page focuses its search and emits `HandledFindRequest`. */
  findRequest: Schema.optional(Schema.NullOr(Schema.Number)),
  /** The primary server's keymap, for the right-panel keys this page owns. */
  keybindings: Schema.optional(ResolvedKeybindingsConfig),
  /** The projects' repository hosts, which the host menu offers until the hosts answer. */
  expectedHosts: Schema.optional(
    Schema.Array(Schema.Struct({ host: Schema.String, kind: Schema.String })),
  ),
});
export type PullRequestsProps = typeof PullRequestsProps.Type;

const DetailOverride = Schema.Struct({
  state: Schema.Literals(["open", "closed", "merged"]),
  isDraft: Schema.Boolean,
  title: Schema.String,
});

export const PullRequestsModel = Schema.Struct({
  /** The search while no route is passed in, as in tests and embeddings without a Router. */
  localRoute: PullRequestsRoutes,
  menu: ListMenuState,
  /** apps/web's right panel: hiding it keeps the picked pull request for the toggle to reopen. */
  panelOpen: Schema.Boolean,
  panelMaximized: Schema.Boolean,
  /** The dragged panel width; null is half the window. */
  panelWidth: Schema.NullOr(Schema.Number),
  /** Counts keyboard moves, so each one scrolls the picked row into view. */
  scrollRequest: Schema.Number,
  /** The typed query once it has held still, which is what the hosts are asked. */
  sentQuery: Schema.String,
  /** What the detail panel changed since the list was read, by row key. */
  overrides: Schema.Record(Schema.String, DetailOverride),
  savedViews: Schema.Array(SavedView),
  activeViewId: Schema.String,
  namingView: Schema.NullOr(Schema.String),
  rowMenu: Schema.NullOr(RowMenu),
  notice: Schema.NullOr(Schema.String),
});
export type PullRequestsModel = typeof PullRequestsModel.Type;

export const PullRequestsMessage = UiSchema.TaggedEnum({
  PickedFilter: { group: Schema.String, value: Schema.String },
  RequestedOpenMenu: { menu: Schema.Literals(["filters", "views", "sort", "host"]) },
  PickedSort: { sort: PullRequestListSort },
  ToggledRightPanel: {},
  ToggledPanelMaximized: {},
  ResizedPanel: { width: Schema.Number },
  ClosedPanelTab: {},
  RequestedCloseMenu: {},
  OpenedFilterSubmenu: { id: Schema.String },
  ClosedFilterSubmenu: {},
  PressedClearFilters: {},
  UpdatedQuery: { query: Schema.String },
  ReceivedFindRequest: { seq: Schema.Number },
  CompletedWaitBeforeSearch: { query: Schema.String },
  PressedRefresh: {},
  PressedLoadMore: {},
  SelectedPullRequest: { reference: PullRequestRefArgs },
  PointedAtRow: { reference: PullRequestRefArgs },
  LeftRow: {},
  PressedListKey: { key: Schema.String },
  OpenedRowMenu: { key: Schema.String, x: Schema.Number, y: Schema.Number },
  DismissedRowMenu: {},
  PickedRowMenuItem: { value: Schema.String },
  SucceededCopy: { label: Schema.String, copied: Schema.Boolean },
  PickedSavedView: { id: Schema.String },
  PressedSaveView: {},
  UpdatedViewName: { value: Schema.String },
  ConfirmedSaveView: {},
  CancelledSaveView: {},
  PressedDeleteView: {},
  ChangedPullRequestDetail: {
    reference: PullRequestRefArgs,
    state: Schema.Literals(["open", "closed", "merged"]),
    isDraft: Schema.Boolean,
    title: Schema.String,
  },
  RequestedLaunchThreadFromDetail: { project: ScopedProjectRef, prompt: Schema.String },
  RequestedOpenThreadFromDetail: { thread: ScopedThreadRef },
  RequestedStackLayerFromDetail: { number: Schema.Number },
  RequestedCheckoutFromDetail: {
    project: ScopedProjectRef,
    branch: Schema.String,
    worktreePath: Schema.NullOr(Schema.String),
    prompt: Schema.String,
  },
});
export type PullRequestsMessage = typeof PullRequestsMessage.Type;

export const PullRequestsEvents = UiSchema.TaggedEnum({
  RequestedLaunchThread: {
    project: ScopedProjectRef,
    prompt: Schema.String,
  },
  RequestedOpenThread: { thread: ScopedThreadRef },
  /** The page focused its search for `findRequest`. */
  HandledFindRequest: { seq: Schema.Number },
  /** The pull request is checked out; open a thread on that branch, in that worktree. */
  RequestedCheckoutThread: {
    project: ScopedProjectRef,
    branch: Schema.String,
    worktreePath: Schema.NullOr(Schema.String),
    prompt: Schema.String,
  },
});
export type PullRequestsEvents = typeof PullRequestsEvents.Type;

const ALL = "all";
const CLOSED_MENU = { open: null, submenu: null };

/** apps/web's SEARCH_DEBOUNCE_MS: the typed query filters the rows at once, the hosts after. */
const WaitBeforeSearch = Command.make(
  "WaitBeforeSearch",
  { args: { query: Schema.String }, mode: "switch" },
  () => Effect.sleep("250 millis"),
);
const isListSort = Schema.is(PullRequestListSort);

const GROUP_ICONS = { authored: PenLine, reviewRequested: Eye, others: Users } as const;

const ROW_MENU_ITEMS = [
  { value: "open", label: msg("Open on host") },
  { value: "review", label: msg("Review in thread") },
  { value: "copy-link", label: msg("Copy link"), separatorBefore: true },
  { value: "copy-number", label: msg("Copy number") },
  { value: "copy-branch", label: msg("Copy branch name") },
] as const;

const panelWidthStore = storedJson("t3code:pull-request-panel-width", Schema.NullOr(Schema.Number));
const persistViews = (views: ReadonlyArray<SavedView>) => savedViewsStore.save(views);

type Current = {
  readonly props: PullRequestsProps;
  readonly model: PullRequestsModel;
};

const routeOf = ($: Current): PullRequestsRoute => $.props.route ?? $.model.localRoute;

/**
 * Writes the search: through the Router when the page has a route, else into the local route.
 * Returns the local route to keep and the Commands to run.
 */
function navigate($: Current, patch: SearchPatch) {
  const route = $.props.route;
  const search: Record<string, unknown> = { ...(route ?? $.model.localRoute).search };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete search[key];
    else search[key] = value;
  }
  const next = PullRequestsRoutes.make({ _tag: "PullRequests", params: {}, search });
  // As apps/web, the list's filters (not the picked row) are remembered for the next visit.
  const preferences = preferencesOfSearch(next.search);
  const remember =
    JSON.stringify(preferences) === JSON.stringify(preferencesOfSearch(routeOf($).search))
      ? []
      : [pullRequestListPreferencesStore.save(preferences)];
  if (route !== undefined) {
    return {
      localRoute: $.model.localRoute,
      commands: [
        Router.patchSearch(PullRequestsRoutes, route, patch).pipe(Command.asNoop),
        ...remember,
      ],
    };
  }
  return { localRoute: next, commands: remember };
}

interface HeldList {
  readonly items: ReadonlyArray<SourceControlApi.ListedPullRequest>;
  readonly pages: ReadonlyArray<ListPage>;
}

/** The held pages (the query keeps the last ones for other filters while new ones load), else the kept ones. */
const heldPages = (
  list: AsyncResult.AsyncResult<HeldList, SourceControlApi.SourceControlError>,
  restored: AsyncResult.AsyncResult<RestoredList | null, never>,
): Option.Option<HeldList> =>
  AsyncResult.value(list).pipe(
    Option.orElse(() =>
      Option.flatMap(AsyncResult.value(restored), (kept) =>
        kept?.page == null
          ? Option.none()
          : Option.some({ items: kept.page.entries, pages: [kept.page] }),
      ),
    ),
  );

/** apps/web reads the partitions only for an unsearched "everyone" list. */
const partitionsWanted = (search: PullRequestsSearch) =>
  search.involvement === "all" && (search.q ?? "").trim().length === 0;

/** The answered partitions, else the kept ones while they load. */
const heldPartitions = (
  search: PullRequestsSearch,
  partitions: AsyncResult.AsyncResult<Partitions, SourceControlApi.SourceControlError>,
  restored: AsyncResult.AsyncResult<RestoredList | null, never>,
): Partitions | null =>
  partitionsWanted(search)
    ? (Option.getOrNull(AsyncResult.value(partitions)) ??
      Option.getOrNull(AsyncResult.value(restored))?.partitions ??
      null)
    : null;

/** Line counts by row key, from every page's stats read. */
function statsByKey(
  stats: ReadonlyArray<{
    readonly result: AsyncResult.AsyncResult<
      ReadonlyArray<{
        readonly key: string;
        readonly additions: number;
        readonly deletions: number;
      }>,
      SourceControlApi.SourceControlError
    >;
  }>,
) {
  const byKey = new Map<string, { readonly additions: number; readonly deletions: number }>();
  for (const entry of stats) {
    for (const stat of Option.getOrElse(AsyncResult.value(entry.result), () => []))
      byKey.set(stat.key, stat);
  }
  return byKey;
}

function overridePatch(overrides: PullRequestsModel["overrides"]) {
  return (entry: SourceControlApi.ListedPullRequest): SourceControlApi.ListedPullRequest => {
    const override = overrides[pullRequestRefKey(entry)];
    return override === undefined
      ? entry
      : {
          ...entry,
          state: override.state,
          isDraft: override.isDraft,
          title: override.title.length > 0 ? override.title : entry.title,
        };
  };
}

function copy(text: string, label: string) {
  return CopyToClipboard.make({ text, label }).pipe(
    Command.map((result) => PullRequestsMessage.SucceededCopy(result)),
  );
}

type Stats = ReturnType<typeof statsByKey>;

/** Whether the held rows are the hosts' answer to the query as typed now. */
const answers = (held: Option.Option<HeldList>, route: PullRequestsRoute) =>
  Option.exists(held, ({ pages }) => pages[0]?.query === (route.search.q ?? "").trim());

/** The list as the search, the held pages, their line counts and the detail panel's changes make it. */
function listState(
  $: Current,
  held: Option.Option<HeldList>,
  partitions: Partitions | null,
  stats: Stats,
  answered: boolean,
) {
  const search = routeOf($).search;
  const args = listArgsOf(search, $.props.environments ?? []);
  const withOverride = overridePatch($.model.overrides);
  const patch = (entry: SourceControlApi.ListedPullRequest) => {
    const stat = stats.get(pullRequestRefKey(entry));
    return withOverride(
      stat !== undefined && entry.additions === 0 && entry.deletions === 0
        ? { ...entry, additions: stat.additions, deletions: stat.deletions }
        : entry,
    );
  };
  const data = Option.match(held, {
    onNone: () => EMPTY_LIST,
    onSome: ({ pages, items }) => listDataOf(pages, items, partitions, patch),
  });
  return { search, args, data, ...visibleGroups(data, search, args, answered) };
}

const NO_STATS: Stats = new Map();

const PullRequestSearchInput = Html.ref("PullRequestsSearch", "input");
const focusSearch = [
  HtmlCommand.focus(PullRequestSearchInput, () => Component.noop),
  HtmlCommand.select(PullRequestSearchInput, () => Component.noop),
] as const;

export const PullRequestsView = Html.component({
  name: "PullRequestsView",
  props: PullRequestsProps,
  model: PullRequestsModel,
  message: PullRequestsMessage,
  events: PullRequestsEvents,
  reads: { i18n: I18n },
  queries: {
    list: {
      query: ListPullRequests,
      args: ($) => ({
        filters: listArgsOf(
          { ...routeOf($).search, q: $.model.sentQuery },
          $.props.environments ?? [],
        ),
      }),
    },
    // apps/web's facet read: while Filters is open, every state's rows name the authors and labels.
    facets: {
      query: ListPullRequests,
      args: ($) =>
        $.model.menu.open === "filters"
          ? {
              filters: {
                ...listArgsOf(routeOf($).search, $.props.environments ?? []),
                state: "all" as const,
                draft: "all" as const,
                review: "all" as const,
                checks: "all" as const,
                author: "",
                labels: [],
                query: "",
              },
            }
          : undefined,
    },
    restored: {
      query: RestoredPullRequestList,
      args: ($) => {
        const search = routeOf($).search;
        return (search.q ?? "").trim().length === 0
          ? { filters: listArgsOf(search, $.props.environments ?? []) }
          : undefined;
      },
    },
    partitions: {
      query: ListPullRequestPartitions,
      args: ($) => {
        const search = routeOf($).search;
        const answered = Option.exists(
          AsyncResult.value($.queries.list),
          ({ items }) => items.length > 0,
        );
        return partitionsWanted(search) && answered
          ? { filters: listArgsOf(search, $.props.environments ?? []) }
          : undefined;
      },
    },
    stats: {
      queryMany: GetPullRequestStats,
      args: ({ queries }) => {
        const pages = Option.match(AsyncResult.value(queries.list), {
          onNone: () => [],
          onSome: ({ pages }) => pages.map((page) => page.entries),
        });
        const partitions = Option.getOrNull(AsyncResult.value(queries.partitions));
        return [
          ...pages,
          ...(partitions === null ? [] : [[...partitions.authored, ...partitions.reviewing]]),
        ]
          .map(missingStats)
          .flatMap((refs) => (refs.length === 0 ? [] : [{ refs }]));
      },
    },
  },
})
  .make({
    // apps/web's autoFocus: the list opens with its search focused.
    init: ($) =>
      $.set({
        localRoute: PullRequestsRoutes.make({ _tag: "PullRequests", params: {}, search: {} }),
        menu: CLOSED_MENU,
        panelOpen: true,
        panelMaximized: false,
        panelWidth: panelWidthStore.readOr(null),
        scrollRequest: 0,
        sentQuery: ($.props.route?.search.q ?? "").trim(),
        overrides: {},
        savedViews: savedViewsStore.readOr([]),
        activeViewId: "",
        namingView: null,
        rowMenu: null,
        notice: null,
      }).run(HtmlCommand.focus(PullRequestSearchInput, () => Component.noop)),
    update: {
      ReceivedFindRequest: ($, { seq }) =>
        $.run(...focusSearch).emit(PullRequestsEvents.HandledFindRequest({ seq })),
      PickedFilter: ($, { group, value }) => {
        if (group === "labels") {
          // A label is a checkbox: the menu stays open for the next one.
          const { localRoute, commands } = navigate($, toggleLabel(routeOf($).search, value));
          return $.evolve({ localRoute, activeViewId: "" }).run(...commands);
        }
        const patch = pickFilter(group, value);
        if (patch === null) return $.evolve({ menu: CLOSED_MENU });
        const { localRoute, commands } = navigate($, patch);
        return $.evolve({ localRoute, menu: CLOSED_MENU, activeViewId: "" }).run(...commands);
      },
      RequestedOpenMenu: ($, { menu }) => $.evolve({ menu: { open: menu, submenu: null } }),
      RequestedCloseMenu: ($) => $.evolve({ menu: CLOSED_MENU }),
      OpenedFilterSubmenu: ($, { id }) => $.evolve({ menu: { open: "filters", submenu: id } }),
      ClosedFilterSubmenu: ($) =>
        $.evolve({ menu: (menu) => ({ open: menu.open, submenu: null }) }),
      PressedClearFilters: ($) => {
        const { localRoute, commands } = navigate($, CLEAR_FILTERS);
        return $.evolve({ localRoute, activeViewId: "", sentQuery: "" }).run(...commands);
      },
      UpdatedQuery: ($, { query }) => {
        const { localRoute, commands } = navigate($, { q: query.length === 0 ? undefined : query });
        return $.evolve({ localRoute, activeViewId: "" }).run(
          ...commands,
          WaitBeforeSearch.make({ query: query.trim() }).pipe(
            Command.map(() =>
              PullRequestsMessage.CompletedWaitBeforeSearch({ query: query.trim() }),
            ),
          ),
        );
      },
      CompletedWaitBeforeSearch: ($, { query }) => $.evolve({ sentQuery: query }),
      PointedAtRow: ($, { reference }) => $.run(PrefetchPullRequest.make({ reference })),
      LeftRow: ($) => $.run(PrefetchPullRequest.make({ reference: null })),
      PressedRefresh: ($) =>
        $.run(
          RefreshPullRequests.make({
            environmentIds: ($.props.environments ?? []).map((env) => env.environmentId),
          }),
        ),
      PressedLoadMore: ($) => $.loadMore("list"),
      SelectedPullRequest: ($, { reference }) => {
        const { localRoute, commands } = navigate($, selectPatch(reference));
        return $.evolve({ localRoute, panelOpen: true }).run(...commands);
      },
      ResizedPanel: ($, { width }) =>
        $.evolve({ panelWidth: width }).run(panelWidthStore.save(width)),
      ToggledPanelMaximized: ($) => $.evolve({ panelMaximized: (maximized) => !maximized }),
      ClosedPanelTab: ($) => {
        const { localRoute, commands } = navigate($, selectPatch(null));
        return $.evolve({ localRoute, panelMaximized: false }).run(...commands);
      },
      ToggledRightPanel: ($) =>
        selectedOf(routeOf($).search) === null ? $ : $.evolve({ panelOpen: (open) => !open }),
      PickedSort: ($, { sort }) => {
        const { localRoute, commands } = navigate($, { sort });
        return $.evolve({ localRoute, menu: CLOSED_MENU }).run(...commands);
      },
      PressedListKey: ($, { key }) => {
        const delta = listNavigationStep(key);
        if (delta === null) return $;
        const current = heldPages($.queries.list, $.queries.restored);
        const { ordered, search } = listState(
          $,
          current,
          heldPartitions(routeOf($).search, $.queries.partitions, $.queries.restored),
          NO_STATS,
          answers(current, routeOf($)),
        );
        if (ordered.length === 0) return $;
        const selected = selectedOf(search);
        const selectedKey = selected === null ? null : pullRequestRefKey(selected);
        const at = ordered.findIndex((entry) => pullRequestRefKey(entry) === selectedKey);
        const next = ordered[Math.min(ordered.length - 1, Math.max(0, at + delta))];
        if (next === undefined) return $;
        const { localRoute, commands } = navigate($, selectPatch(entryRef(next)));
        return $.evolve({ localRoute, scrollRequest: (count) => count + 1 }).run(...commands);
      },
      OpenedRowMenu: ($, { key, x, y }) => {
        const m = messagesFor($.reads.i18n.locale);
        return $.evolve({ rowMenu: { key, x, y } }).run(
          ...nativeRowMenu<PullRequestsMessage>(
            ROW_MENU_ITEMS.map((item) => ({ ...item, label: m(item.label) })),
            { x, y },
            (value) => PullRequestsMessage.PickedRowMenuItem({ value }),
            () => PullRequestsMessage.DismissedRowMenu(),
          ),
        );
      },
      DismissedRowMenu: ($) => $.evolve({ rowMenu: null }),
      PickedRowMenuItem: ($, { value }) => {
        const m = messagesFor($.reads.i18n.locale);
        const items = Option.match(AsyncResult.value($.queries.list), {
          onNone: () => [],
          onSome: ({ items }) => items,
        });
        const entry = items.find((e) => pullRequestRefKey(e) === $.model.rowMenu?.key);
        const step = $.evolve({ rowMenu: null });
        if (!entry) return step;
        switch (value) {
          case "open":
            return step.run(OpenExternal.make({ url: entry.url }));
          case "review":
            return step.emit(
              PullRequestsEvents.RequestedLaunchThread({
                project: { environmentId: entry.environmentId, projectId: entry.projectId },
                prompt: `Review pull request #${entry.number} (${entry.title}): ${entry.url}`,
              }),
            );
          case "copy-link":
            return step.run(copy(entry.url, m(msg("Copied"))));
          case "copy-number":
            return step.run(copy(`#${entry.number}`, m(msg("Copied"))));
          case "copy-branch":
            return step.run(copy(entry.headBranch, m(msg("Branch name copied"))));
          default:
            return step;
        }
      },
      SucceededCopy: ($, { label, copied }) => {
        const m = messagesFor($.reads.i18n.locale);
        return $.evolve({
          notice: copied ? label : m(msg("Clipboard API unavailable.")),
        });
      },
      PickedSavedView: ($, { id }) => {
        const view = $.model.savedViews.find((v) => v.id === id);
        if (!view) return $.evolve({ activeViewId: "" });
        const { localRoute, commands } = navigate($, {
          ...CLEAR_FILTERS,
          ...view.filters,
        });
        return $.evolve({
          localRoute,
          activeViewId: id,
          sentQuery: (view.filters.q ?? "").trim(),
        }).run(...commands);
      },
      PressedSaveView: ($) => $.evolve({ namingView: "", menu: CLOSED_MENU }),
      UpdatedViewName: ($, { value }) => $.evolve({ namingView: value }),
      CancelledSaveView: ($) => $.evolve({ namingView: null }),
      ConfirmedSaveView: ($) => {
        const name = $.model.namingView?.trim() ?? "";
        if (name.length === 0) return $;
        const id = `view-${$.model.savedViews.length + 1}-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
        const views = [
          ...$.model.savedViews.filter((view) => view.name !== name),
          { id, name, filters: savedFiltersOf(routeOf($).search) },
        ];
        return $.evolve({ savedViews: views, activeViewId: id, namingView: null }).run(
          persistViews(views),
        );
      },
      PressedDeleteView: ($) => {
        const views = $.model.savedViews.filter((view) => view.id !== $.model.activeViewId);
        return $.evolve({ savedViews: views, activeViewId: "" }).run(persistViews(views));
      },
      ChangedPullRequestDetail: ($, { reference, state, isDraft, title }) =>
        $.evolve({
          overrides: (overrides) => ({
            ...overrides,
            [pullRequestRefKey(reference)]: { state, isDraft, title },
          }),
        }),
      RequestedLaunchThreadFromDetail: ($, { project, prompt }) =>
        $.emit(PullRequestsEvents.RequestedLaunchThread({ project, prompt })),
      RequestedOpenThreadFromDetail: ($, { thread }) =>
        $.emit(PullRequestsEvents.RequestedOpenThread({ thread })),
      RequestedStackLayerFromDetail: ($, { number }) => {
        if (selectedOf(routeOf($).search) === null) return $;
        const { localRoute, commands } = navigate($, { number });
        return $.evolve({ localRoute }).run(...commands);
      },
      RequestedCheckoutFromDetail: ($, input) =>
        $.emit(PullRequestsEvents.RequestedCheckoutThread(input)),
    },
    subscriptions: ({ props, model }) => [
      listPanelShortcuts({
        keybindings: props.keybindings,
        picked: selectedOf(routeOf({ props, model }).search) !== null,
        panelShows: selectedOf(routeOf({ props, model }).search) !== null && model.panelOpen,
        toggled: PullRequestsMessage.ToggledRightPanel(),
        closed: PullRequestsMessage.ClosedPanelTab(),
      }),
      props.findRequest != null &&
        Subscription.make(
          `find:${props.findRequest}`,
          Stream.succeed(PullRequestsMessage.ReceivedFindRequest({ seq: props.findRequest })),
        ),
    ],
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const nowMs = Date.now();
      const listResult = h.queries.list;
      const route = routeOf({ props: h.props, model });
      const held = heldPages(listResult, h.queries.restored);
      const answered = answers(held, route);
      const { search, data, groups, ordered } = listState(
        { props: h.props, model },
        held,
        heldPartitions(route.search, h.queries.partitions, h.queries.restored),
        statsByKey(h.queries.stats),
        answered,
      );
      const loading = AsyncResult.isWaiting(listResult) || AsyncResult.isInitial(listResult);
      const listError = AsyncResult.isFailure(listResult)
        ? Option.match(AsyncResult.error(listResult), {
            onNone: () => null,
            onSome: SourceControlApi.describeSourceControlError,
          })
        : null;
      const more = Option.match(AsyncResult.value(listResult), {
        onNone: () => null,
        onSome: (list) => list.more,
      });
      const selected = selectedOf(search);
      const showPanel = selected !== null && model.panelOpen;
      const selectedKey = selected ? pullRequestRefKey(selected) : null;
      const selectedEntry = [
        ...data.entries,
        ...(data.partitions?.authored ?? []),
        ...(data.partitions?.reviewing ?? []),
      ].find((entry) => pullRequestRefKey(entry) === selectedKey);
      const projects = [
        ...new Map(data.entries.map((entry) => [entry.projectId, entry.projectTitle])).entries(),
      ];
      const hosts = data.providers.map((provider) => provider.host);
      // apps/web offers the projects' hosts until the hosts answer.
      const hostEntries: ReadonlyArray<{ readonly host: string; readonly kind: string }> =
        data.providers.length > 0 ? data.providers : (h.props.expectedHosts ?? []);
      const kindCounts = new Map<string, number>();
      for (const entry of hostEntries)
        kindCounts.set(entry.kind, (kindCounts.get(entry.kind) ?? 0) + 1);
      // apps/web's pullRequestHostLabel: the provider's name, or the host where two share a kind.
      const hostOptions = [
        { value: ALL, label: m(msg({ context: "all hosts" })`All`), icon: Plug2 },
        ...hostEntries.map((provider) => {
          const presentation = providerPresentation(provider.kind);
          return {
            value: provider.host,
            label: (kindCounts.get(provider.kind) ?? 0) > 1 ? provider.host : presentation.name,
            icon: presentation.icon,
          };
        }),
      ];
      const unconfigured = data.providers.filter((provider) => !provider.configured);
      const filterCount = activeFilterCount(search);
      const environments = h.props.environments ?? [];
      const environmentLabels = new Map(
        environments.map((environment) => [environment.environmentId, environment.label]),
      );
      const primaryLabel = environments.find((environment) => environment.primary)?.label ?? null;
      // A list across environments names the one each row came from.
      const environmentLabelOf = (entry: SourceControlApi.ListedPullRequest) =>
        environmentLabels.get(entry.environmentId) ?? primaryLabel;
      const filtered = filterCount > 0 || (search.q ?? "").length > 0;
      const all = m(msg({ context: "pull request filter" })`All`);
      const facets = collectFacets(
        [
          ...Option.match(AsyncResult.value(h.queries.facets), {
            onNone: () => [],
            onSome: ({ items }) => items,
          }),
          ...data.entries,
        ],
        search.state,
      );
      const author = search.author;
      const authorKey = author?.toLowerCase();
      const pickedAuthor = facets.authors.find((facet) => facet.login.toLowerCase() === authorKey);
      const authorOptions = [
        ...(author === undefined
          ? []
          : [
              {
                login: pickedAuthor?.login ?? author,
                avatarUrl: pickedAuthor?.avatarUrl ?? null,
                mergedCount: pickedAuthor?.mergedCount ?? 0,
              },
            ]),
        ...facets.authors.filter((facet) => facet.login.toLowerCase() !== authorKey),
      ].slice(0, 30);
      const pickedLabels = search.labels ?? [];
      const labelOptions = [
        ...pickedLabels
          .filter(
            (name) =>
              !facets.labels.some((facet) => facet.name.toLowerCase() === name.toLowerCase()),
          )
          .map((name) => ({ name, color: null, count: 0 })),
        ...facets.labels,
      ];

      const filterGroups: ReadonlyArray<FilterGroup> = [
        {
          id: "state",
          label: m(msg({ context: "pull request filter" })`State`),
          value: search.state,
          options: [
            { value: "all", label: all, icon: Layers },
            {
              value: "open",
              label: m(msg({ context: "pull request state" })`Open`),
              icon: GitPullRequestArrow,
            },
            {
              value: "closed",
              label: m(msg({ context: "pull request state" })`Closed`),
              icon: GitPullRequestClosed,
            },
            {
              value: "merged",
              label: m(msg({ context: "pull request state" })`Merged`),
              icon: GitMerge,
            },
          ],
        },
        {
          id: "involvement",
          label: m(msg("Involvement")),
          value: search.involvement,
          options: [
            { value: "all", label: all, icon: Layers },
            {
              value: "reviewing",
              label: m(msg({ context: "pull request filter" })`Reviewing`),
              icon: Eye,
            },
            {
              value: "authored",
              label: m(msg({ context: "pull request filter" })`Authored`),
              icon: PenLine,
            },
          ],
        },
        {
          id: "author",
          label: m(msg("Author")),
          value: pickedAuthor?.login ?? author ?? "",
          separatorBefore: true,
          icon: UserRound,
          summary: author ?? m(msg("Anyone")),
          options: [
            { value: "", label: m(msg("Anyone")), icon: Layers },
            ...authorOptions.map((option) => ({
              value: option.login,
              label: option.login,
              avatar: { url: option.avatarUrl },
              ...(option.mergedCount > 0
                ? {
                    detail: m(
                      msg`${plural({ count: option.mergedCount }, { one: part`${{ count: option.mergedCount }} merge loaded`, other: part`${{ count: option.mergedCount }} merges loaded` })}`,
                    ),
                  }
                : {}),
            })),
          ],
        },
        {
          id: "labels",
          label: m(msg("Labels")),
          value: "",
          icon: Tag,
          summary:
            pickedLabels.length === 0
              ? m(msg({ context: "no label filter" })`Any`)
              : m(
                  msg`${plural({ count: pickedLabels.length }, { one: part`${{ count: pickedLabels.length }} selected`, other: part`${{ count: pickedLabels.length }} selected` })}`,
                ),
          checked: labelOptions.flatMap((option) =>
            pickedLabels.some((name) => name.toLowerCase() === option.name.toLowerCase())
              ? [option.name]
              : [],
          ),
          options: labelOptions.map((option) => ({
            value: option.name,
            label: option.name,
            dot: labelColor(option.color),
            ...(option.count > 0 ? { detail: String(option.count) } : {}),
          })),
        },
        {
          id: "draft",
          label: m(msg({ context: "pull request filter" })`Draft`),
          value: search.draft,
          options: [
            { value: "all", label: all, icon: Layers },
            { value: "only", label: m(msg("Drafts only")), icon: GitPullRequestDraft },
            { value: "hide", label: m(msg("Hide drafts")), icon: EyeOff },
          ],
        },
        {
          id: "review",
          label: m(msg({ context: "pull request filter" })`Review`),
          value: search.review,
          options: [
            { value: "all", label: all, icon: Layers },
            {
              value: "approved",
              label: m(msg({ context: "review decision" })`Approved`),
              icon: CircleCheck,
            },
            { value: "changes-requested", label: m(msg("Changes requested")), icon: CircleX },
            { value: "review-required", label: m(msg("Review required")), icon: CircleDashed },
            { value: "none", label: m(msg("No reviews")), icon: CircleSlash },
          ],
        },
        {
          id: "checks",
          label: m(msg({ context: "pull request filter" })`Checks`),
          value: search.checks,
          options: [
            { value: "all", label: all, icon: Layers },
            {
              value: "passing",
              label: m(msg({ context: "checks filter" })`Passing`),
              icon: CircleCheck,
            },
            {
              value: "failing",
              label: m(msg({ context: "checks filter" })`Failing`),
              icon: CircleX,
            },
          ],
        },
        ...(hostEntries.length > 1
          ? [
              {
                id: "host",
                label: m(msg({ context: "pull request filter" })`Host`),
                value: search.host ?? ALL,
                separatorBefore: true,
                options: hostOptions,
              },
            ]
          : []),
        ...(environments.length > 1
          ? [
              {
                id: "server",
                label: m(msg({ context: "pull request filter" })`Server`),
                value: search.environmentId ?? ALL,
                separatorBefore: true,
                options: [
                  { value: ALL, label: m(msg("All servers")), icon: Layers },
                  ...environments.map((environment) => ({
                    value: environment.environmentId,
                    label: environment.label,
                  })),
                ],
              },
            ]
          : []),
        {
          id: "project",
          label: m(msg({ context: "pull request filter" })`Project`),
          value: search.projectId ?? ALL,
          separatorBefore: true,
          options: [
            { value: ALL, label: m(msg("All projects")), icon: Layers },
            ...projects.map(([value, label]) => ({ value, label, icon: FolderGit2 })),
          ],
        },
      ];

      const row = (entry: SourceControlApi.ListedPullRequest) => {
        const key = pullRequestRefKey(entry);
        const isSelected = key === selectedKey;
        const environmentLabel = environments.length > 1 ? environmentLabelOf(entry) : null;
        return h.div
          .class("flex items-center rounded-md", isSelected ? "bg-accent" : "hover:bg-accent/60")
          .children(
            PlainButton(h, {
              onPress: PullRequestsMessage.SelectedPullRequest({ reference: entryRef(entry) }),
            })
              .attr("aria-current", isSelected ? "true" : undefined)
              .attr("aria-label", `#${entry.number} ${entry.title}`)
              .class(
                "group/pr-row flex w-full min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-3 py-2.5 pr-1 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
              )
              .on("contextmenu", ({ x, y }) => PullRequestsMessage.OpenedRowMenu({ key, x, y }), {
                preventDefault: true,
              })
              .on("pointerenter", () =>
                PullRequestsMessage.PointedAtRow({ reference: entryRef(entry) }),
              )
              .on("focus", () => PullRequestsMessage.PointedAtRow({ reference: entryRef(entry) }))
              .on("pointerleave", () => PullRequestsMessage.LeftRow())
              .on("blur", () => PullRequestsMessage.LeftRow())
              .children(
                h.span
                  .class("mt-0.75 flex w-4 shrink-0 flex-col items-center gap-0.5 self-start")
                  .children(
                    h.span
                      .class("relative inline-flex")
                      .children(
                        PullRequestStateGlyph(h, entry, m),
                        ConflictGlyph(h, key, entry, m),
                      ),
                  ),
                h.span.class("min-w-0 flex-1").children(
                  h.span
                    .class("flex min-w-0 items-center gap-1.5")
                    .children(
                      h.span
                        .class("shrink-0 font-mono text-xs tabular-nums text-muted-foreground")
                        .children(`#${entry.number}`),
                      h.span.class("min-w-0 truncate text-sm").children(entry.title),
                      entry.checksState || entry.reviewDecision
                        ? h.span
                            .class(`flex shrink-0 items-center gap-1 ${TEXT_2XS}`)
                            .children(
                              entry.checksState ? ChecksStateGlyph(h, entry.checksState, m) : null,
                              entry.reviewDecision
                                ? ReviewDecisionGlyph(h, entry.reviewDecision, m)
                                : null,
                            )
                        : null,
                      h.span
                        .class(`ml-auto flex shrink-0 items-center gap-1.5 ${TEXT_2XS}`)
                        .children(
                          entry.stack
                            ? h.span
                                .class("inline-flex items-center gap-1 text-muted-foreground")
                                .children(
                                  LucideIcon(h, Layers, { size: 12 }),
                                  `${entry.stack.position}/${entry.stack.size}`,
                                )
                            : null,
                          DiffStat(h, entry, "shrink-0 font-mono"),
                        ),
                    ),
                  h.span
                    .class(
                      `@container/pr-row-meta flex min-w-0 items-center gap-1.5 overflow-hidden ${TEXT_2XS} text-muted-foreground`,
                    )
                    .children(
                      // apps/web names the host once there is more than one to tell apart.
                      hosts.length > 1
                        ? Tooltip.Trigger(h, {
                            key: `host:${key}`,
                            label: providerPresentation(entry.provider).name,
                            render: (trigger) =>
                              trigger(h.button.attr("type", "button"))
                                .class("inline-flex shrink-0")
                                .attr("aria-label", providerPresentation(entry.provider).name)
                                .children(HostMark(h, entry.provider, "size-3")),
                          })
                        : null,
                      ActorLabel(h, entry.author),
                      h.span.class("truncate").children(entry.repository),
                      environmentLabel !== null
                        ? h.span.class("min-w-0 max-w-32 truncate").children(environmentLabel)
                        : null,
                      RowLabels(h, entry.labels),
                      h.span
                        .class("ml-auto shrink-0 whitespace-nowrap tabular-nums")
                        .children(formatRelativeTimeLabel(entry.updatedAt, nowMs, m)),
                    ),
                ),
              ),
          );
      };

      const groupHeader = (group: ListGroup) =>
        h.div
          .class("flex items-center gap-2 px-3 pb-1 text-xs font-medium text-muted-foreground/70")
          .children(
            LucideIcon(h, GROUP_ICONS[group.key], { size: 14 }),
            h.h2.class("shrink-0").children(m(group.label)),
            h.span
              .class("shrink-0 tabular-nums text-muted-foreground/50")
              .children(String(group.entries.length)),
            Separator(h, { grow: true }).class("min-w-2"),
          );

      // One flat list of group headers and rows, spaced as apps/web's space-y-3 groups of space-y-0.5 rows.
      const listItems = groups.flatMap((group, groupIndex) => {
        const lead = groupIndex === 0 ? "" : "pt-3";
        const header =
          group.label.length > 0
            ? [{ kind: "header" as const, key: `group:${group.key}`, gap: lead, group }]
            : [];
        return [
          ...header,
          ...group.entries.map((entry, index) => ({
            kind: "row" as const,
            key: pullRequestRefKey(entry),
            gap: index === 0 && header.length === 0 ? lead : "pt-0.5",
            entry,
          })),
        ];
      });

      const typedQuery = (search.q ?? "").trim();
      const shownQuery = typedQuery.length > 48 ? `${typedQuery.slice(0, 48)}…` : typedQuery;
      const searching = typedQuery.length > 0 && (loading || !answered);
      const canLoadMore = data.truncated && more !== null && more._tag !== "End";
      const loadingMore = more?._tag === "Loading";
      const checkAgain = Button(h, {
        size: "sm",
        variant: "outline",
        disabled: loading,
        onPress: PullRequestsMessage.PressedRefresh(),
      }).children(
        LucideIcon(h, RefreshCw, { size: 14 }),
        loading ? m(msg("Checking...")) : m(msg("Check again")),
      );

      const emptyState = () =>
        searching
          ? ListGhost(h, {
              label: m(msg("Loading pull requests")),
              caption: m(msg`Searching every host for “${{ query: shownQuery }}”`),
              rows: 5,
            })
          : typedQuery.length > 0
            ? Empty(h, {
                title: m(msg`Nothing matches “${{ query: shownQuery }}”`),
                description: m(
                  msg(
                    "The hosts were searched for it. Try fewer words, or search by number, author or branch.",
                  ),
                ),
                children: [
                  h.div.class("flex flex-wrap justify-center gap-2").children(
                    Button(h, {
                      size: "sm",
                      variant: "outline",
                      onPress: PullRequestsMessage.UpdatedQuery({ query: "" }),
                    }).children(LucideIcon(h, Search, { size: 14 }), m(msg("Clear search"))),
                    checkAgain,
                  ),
                ],
              })
            : Empty(h, {
                title: filtered
                  ? m(msg("Nothing under these filters"))
                  : m(msg("No pull requests")),
                description: filtered
                  ? m(msg("Widen the state, involvement or project filter to see more."))
                  : m(msg("Pull requests from every project in this workspace appear here.")),
                children: [
                  h.div.class("flex flex-wrap justify-center gap-2").children(
                    canLoadMore
                      ? Button(h, {
                          size: "sm",
                          variant: "outline",
                          disabled: loadingMore,
                          onPress: PullRequestsMessage.PressedLoadMore(),
                        }).children(
                          loadingMore ? m(msg("Loading...")) : m(msg("Load more pull requests")),
                        )
                      : null,
                    checkAgain,
                  ),
                ],
              });

      const listFooter =
        data.truncated && data.entries.length > 0
          ? h.div.class("flex justify-center py-3 text-xs text-muted-foreground").children(
              loadingMore || (loading && Option.isSome(held))
                ? h.span
                    .class("flex items-center gap-2")
                    .children(
                      Spinner(h, { size: 12 }),
                      loadingMore ? m(msg("Loading more")) : m(msg("Updating pull requests")),
                    )
                : canLoadMore
                  ? Button(h, {
                      size: "sm",
                      variant: "outline",
                      disabled: loading || !answered,
                      onPress: PullRequestsMessage.PressedLoadMore(),
                    }).children(m(msg("Load more pull requests")))
                  : h.span.children(m(msg("Narrow your search to find more pull requests."))),
            )
          : null;

      const listBody =
        Option.isNone(held) && loading
          ? ListGhost(h, {
              label: m(msg("Loading pull requests")),
              caption: m(msg("Loading pull requests…")),
            })
          : ordered.length === 0
            ? emptyState()
            : [
                VirtualList.Root(h, {
                  key: "rows",
                  props: {
                    keys: listItems.map((item) => item.key),
                    itemSize: 58,
                    initialCount: 24,
                    overscan: 8,
                    scrollContainer: "nearest",
                    ...(selectedKey !== null && model.scrollRequest > 0
                      ? {
                          scrollTo: {
                            target: VirtualList.ScrollTarget.Key({ key: selectedKey }),
                            align: "nearest" as const,
                            id: model.scrollRequest,
                          },
                        }
                      : {}),
                  },
                  view: (virtualList) =>
                    VirtualList.List(h, virtualList).children(
                      virtualList.items.map((index) => {
                        const item = listItems[index]!;
                        return VirtualList.Item(h, virtualList, { index, key: item.key })
                          .class(item.gap)
                          .children(
                            item.kind === "header" ? groupHeader(item.group) : row(item.entry),
                          );
                      }),
                    ),
                }),
                listError !== null
                  ? h.div
                      .key("stale")
                      .class(
                        "flex items-center justify-between gap-3 rounded-lg border border-warning/30 bg-warning-surface px-3 py-2 text-xs",
                      )
                      .children(
                        h.span.children(
                          m(msg`${{ error: listError }} Showing the last pull requests loaded.`),
                        ),
                        Button(h, {
                          size: "xs",
                          variant: "outline",
                          onPress: PullRequestsMessage.PressedRefresh(),
                        }).children(m(msg("Retry"))),
                      )
                  : null,
                listFooter,
              ];

      return h.section
        .class("flex min-h-0 flex-1 overflow-hidden bg-background text-foreground")
        .children(
          h.div
            .class(
              "@container/pr-list flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden",
              showPanel && model.panelMaximized ? "hidden" : "",
            )
            .children(
              h.header
                .class(
                  "workspace-titlebar relative flex h-[52px] min-h-[52px] shrink-0 items-center gap-3 bg-background ps-5 pe-[13px]",
                )
                .children(
                  h.nav
                    .attr("aria-label", m(msg("Pull requests breadcrumb")))
                    .class("min-w-0")
                    .children(
                      h.ol
                        .class("m-0 flex min-w-0 list-none items-center gap-2 p-0 text-sm sm:gap-3")
                        .children(
                          h.li
                            .attr("aria-current", "page")
                            .class("flex min-w-0 items-center font-medium text-foreground")
                            .children(h.h1.class("truncate").children(m(msg("Pull requests")))),
                        ),
                    ),
                  h.div.class("min-w-0 flex-1"),
                  showPanel
                    ? null
                    : PanelToggle(h, {
                        pressed: false,
                        disabled: selected === null,
                        unavailableLabel: m(msg("Select a pull request first")),
                        onToggle: PullRequestsMessage.ToggledRightPanel(),
                        m,
                      }),
                ),
              h.div
                .attr("role", "listbox")
                .attr("aria-label", m(msg("Pull requests")))
                .attr("tabindex", "-1")
                .attr("aria-keyshortcuts", "j k ArrowDown ArrowUp")
                .class(
                  "topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto outline-none",
                )
                .on("keydown", ({ key, editable }) =>
                  !editable && listNavigationStep(key) !== null
                    ? PullRequestsMessage.PressedListKey({ key })
                    : undefined,
                )
                .children(
                  h.div
                    .class(
                      "mx-auto flex min-h-full w-full max-w-6xl flex-col gap-4 px-5 pt-6 pb-12 sm:px-6",
                    )
                    .children(
                      h.div.class("flex flex-wrap items-center gap-2").children(
                        h.div
                          .class("min-w-0 basis-full @lg/pr-list:basis-0 @lg/pr-list:flex-1")
                          .children(
                            SearchInput(h, {
                              label: m(msg("Search pull requests")),
                              placeholder: m(msg("Search pull requests, or label:bug")),
                              value: search.q ?? "",
                              busy: searching,
                              clearOnEscape: true,
                              resolve: m,
                              onUpdate: (query) => PullRequestsMessage.UpdatedQuery({ query }),
                              inputRef: PullRequestSearchInput,
                              height: "toolbar",
                            }),
                          ),
                        ChoiceMenu(h, {
                          key: "pr-sort",
                          open: model.menu.open === "sort",
                          label: m(msg("Sort pull requests")),
                          triggerIcon: ArrowDownUp,
                          triggerLabel: m(msg({ context: "verb, sort a list" })`Sort`),
                          value: search.sort,
                          options: SORT_OPTIONS.map((option) => ({
                            value: option.value,
                            label: m(option.label),
                            icon: option.icon,
                          })),
                          onOpen: PullRequestsMessage.RequestedOpenMenu({ menu: "sort" }),
                          onClose: PullRequestsMessage.RequestedCloseMenu(),
                          onPick: (value) =>
                            isListSort(value)
                              ? PullRequestsMessage.PickedSort({ sort: value })
                              : PullRequestsMessage.RequestedCloseMenu(),
                          m,
                        }),
                        FiltersMenu(h, {
                          key: "pr-filters",
                          state: model.menu,
                          count: filterCount,
                          groups: filterGroups,
                          onOpen: PullRequestsMessage.RequestedOpenMenu({ menu: "filters" }),
                          onClose: PullRequestsMessage.RequestedCloseMenu(),
                          onOpenSubmenu: (id) => PullRequestsMessage.OpenedFilterSubmenu({ id }),
                          onCloseSubmenu: PullRequestsMessage.ClosedFilterSubmenu(),
                          onPick: (group, value) =>
                            PullRequestsMessage.PickedFilter({ group, value }),
                          m,
                        }),
                        SavedViewsMenu(h, {
                          key: "pr-views",
                          state: model.menu,
                          views: model.savedViews,
                          activeId: model.activeViewId,
                          list: "pullRequest",
                          onOpen: PullRequestsMessage.RequestedOpenMenu({ menu: "views" }),
                          onClose: PullRequestsMessage.RequestedCloseMenu(),
                          onPick: (id) => PullRequestsMessage.PickedSavedView({ id }),
                          onStartNaming: PullRequestsMessage.PressedSaveView(),
                          onDelete: PullRequestsMessage.PressedDeleteView(),
                          m,
                        }),
                        ChoiceMenu(h, {
                          key: "pr-provider",
                          open: model.menu.open === "host",
                          label: m(msg("Filter by provider")),
                          triggerIcon: Plug2,
                          triggerLabel: m(msg({ context: "all providers" })`All`),
                          iconOnly: search.host !== undefined,
                          value: search.host ?? ALL,
                          options: hostOptions,
                          onOpen: PullRequestsMessage.RequestedOpenMenu({ menu: "host" }),
                          onClose: PullRequestsMessage.RequestedCloseMenu(),
                          onPick: (value) =>
                            PullRequestsMessage.PickedFilter({ group: "host", value }),
                          m,
                        }),
                        Button(h, {
                          variant: "outline",
                          size: "icon",
                          disabled: loading,
                          onPress: PullRequestsMessage.PressedRefresh(),
                        })
                          .attr("aria-label", m(msg("Refresh pull requests")))
                          .children(LucideIcon(h, RefreshCw, { size: 16 })),
                      ),
                      model.notice
                        ? Alert(h, { variant: "success", size: "sm" }).children(model.notice)
                        : null,
                      listError !== null && ordered.length === 0
                        ? Alert(h, { variant: "error", size: "sm" }).children(listError)
                        : null,
                      unconfigured.map((provider) =>
                        Alert(h, { variant: "warning", size: "sm" })
                          .key(`unconfigured:${provider.host}`)
                          .children(
                            provider.detail === null
                              ? m(
                                  msg`${{ host: provider.host }}: This host has no working credentials.`,
                                )
                              : `${provider.host}: ${provider.detail}`,
                          ),
                      ),
                      data.errors.map((message, index) =>
                        Alert(h, { variant: "error", size: "sm" })
                          .key(`err:${index}`)
                          .children(message),
                      ),
                      listBody,
                    ),
                ),
            ),
          selected === null || !showPanel
            ? null
            : ListPanel(h, {
                label: m(msg("Pull request")),
                width: model.panelWidth,
                maximized: model.panelMaximized,
                onResize: (width) => PullRequestsMessage.ResizedPanel({ width }),
                m,
                children: [
                  PanelTabStrip(h, {
                    id: pullRequestRefKey(selected),
                    title: `#${selected.number}`,
                    icon:
                      selectedEntry === undefined
                        ? LucideIcon(h, GitPullRequestArrow, { size: 12 })
                        : PullRequestStateGlyph(h, selectedEntry, m, 12),
                    maximized: model.panelMaximized,
                    onClose: PullRequestsMessage.ClosedPanelTab(),
                    onToggleMaximized: PullRequestsMessage.ToggledPanelMaximized(),
                    onTogglePanel: PullRequestsMessage.ToggledRightPanel(),
                    m,
                  }),
                  h.div.class("min-h-0 flex-1").children(
                    PullRequestDetailPanel(h, {
                      key: pullRequestRefKey(selected),
                      props: {
                        reference: selected,
                        theme: h.props.theme,
                        seed: selectedEntry ?? null,
                      },
                      onEmit: (event) => {
                        const reference = selected;
                        switch (event._tag) {
                          case "RequestedLaunchThread":
                            return PullRequestsMessage.RequestedLaunchThreadFromDetail(event);
                          case "RequestedOpenThread":
                            return PullRequestsMessage.RequestedOpenThreadFromDetail(event);
                          case "RequestedSelectPullRequest":
                            return PullRequestsMessage.RequestedStackLayerFromDetail(event);
                          case "RequestedCheckoutThread":
                            return PullRequestsMessage.RequestedCheckoutFromDetail(event);
                          case "Changed":
                            return reference === null
                              ? undefined
                              : PullRequestsMessage.ChangedPullRequestDetail({
                                  reference,
                                  state: event.state,
                                  isDraft: event.isDraft,
                                  title: event.title,
                                });
                        }
                      },
                    }),
                  ),
                ],
              }),
          model.namingView !== null
            ? SaveViewDialog(h, {
                list: "pullRequest",
                name: model.namingView,
                onUpdateName: (value) => PullRequestsMessage.UpdatedViewName({ value }),
                onSave: PullRequestsMessage.ConfirmedSaveView(),
                onCancel: PullRequestsMessage.CancelledSaveView(),
                m,
              })
            : null,
          model.rowMenu !== null
            ? RowContextMenu(h, {
                key: `pr-row-menu:${model.rowMenu.key}`,
                label: m(msg("Pull request actions")),
                x: model.rowMenu.x,
                y: model.rowMenu.y,
                items: ROW_MENU_ITEMS.map((item) => ({ ...item, label: m(item.label) })),
                onPick: (value) => PullRequestsMessage.PickedRowMenuItem({ value }),
                onClose: () => PullRequestsMessage.DismissedRowMenu(),
              })
            : null,
        );
    },
  })
  .pipe(
    Component.provide(GetPullRequestStats.layer),
    Component.provide(ShowNativeMenu.layer),
    Component.provide(RefreshPullRequests.layer),
    Component.provide(CopyToClipboard.layer),
    Component.provide(PrefetchPullRequest.layer),
  );
