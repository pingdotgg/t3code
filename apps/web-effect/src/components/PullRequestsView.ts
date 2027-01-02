import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import {
  halfWindowWidth,
  initialHalfWindowWidth,
  measuredPanelRoom,
  PanelRoom,
  PanelSizing,
  panelSizing,
  resizedPanel,
  StoredPanelWidth,
} from "./panel/panelWidth.ts";
import { parsePullRequestAnchor } from "@t3tools/shared/pullRequestAnchor";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as Router from "effect/ui/Router";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import { textDirection } from "@t3tools/shared/textDirection";
import { closedViewKey, RememberClosedViews } from "./panel/closedViews.ts";
import * as Queue from "effect/Queue";
import {
  sourceControlClients,
  UNKNOWN_SOURCE_CONTROL_CLIENT,
} from "@t3tools/client-runtime/source-control-clients";
import { AppRoute } from "../routes.ts";
import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import * as HtmlSubscription from "effect/ui/html/HtmlSubscription";
import * as Stream from "effect/Stream";
import { ProjectId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as Effect from "effect/Effect";
import { acceptsObservedMergeability } from "@t3tools/client-runtime/state/pull-requests";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, plural, part, select } from "gt-i18n";
import type { M } from "gt-i18n";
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
import {
  Alert,
  Button,
  Empty,
  LinkButton,
  LucideIcon,
  PlainButton,
  SearchInput,
  Separator,
  Spinner,
  Toast,
  Tooltip,
  VirtualList,
} from "../ui/index.ts";
import {
  ChoiceMenu,
  FiltersMenu,
  ListMenu,
  ListMenuState,
  OpenExternal,
  PanelTabStrip,
  ListPanel,
  PanelToggle,
  RowContextMenu,
  SavedViewsMenu,
  SaveViewDialog,
  newViewId,
  savedViewSchema,
  savedViewSelection,
  ViewEditor,
  type FilterGroup,
  type FilterOption,
  listPanelShortcuts,
} from "./pullRequest/listShared.ts";
import { publishPagePanelOpen } from "./threadShortcutContext.ts";
import {
  preferencesKey,
  preferencesOfSearch,
  PullRequestListPreferences,
  pullRequestListPreferencesStore,
  searchPatchOfPreferences,
} from "./pullRequest/pullRequestListPreferences.ts";
import { savedViewNameError } from "@t3tools/client-runtime/saved-views";
import { SORT_OPTIONS } from "./pullRequest/listSort.ts";
import { ChecksPopover } from "./pullRequest/PullRequestChecksPopover.ts";
import { PullRequestDetailPanel } from "./pullRequest/PullRequestDetailPanel.ts";
import { ObservedMergeability } from "./pullRequest/pullRequestDetailSchema.ts";
import {
  ActorLabel,
  ConflictGlyph,
  CopyToClipboard,
  HostMark,
  DiffStat,
  ListGhost,
  listNavigationStep,
  providerPresentation,
  PullRequestStateGlyph,
  PullRequestRowStatus,
  RowLabels,
  TEXT_2XS,
  actionFailure,
  actionSuccess,
  changeRequestTerm,
} from "./pullRequest/presentation.ts";
import {
  activeFilterCount,
  CLEAR_FILTERS,
  collectFacets,
  EMPTY_LIST,
  labelColor,
  listArgsOf,
  filterQueryMatcher,
  listDataOf,
  pullRequestHostEntries,
  pickFilter,
  shownMenuFilters,
  selectedOf,
  selectPatch,
  toggleLabel,
  visibleGroups,
  type ListGroup,
  type SearchPatch,
} from "./pullRequest/pullRequestList.ts";
import {
  entryRef,
  GetPullRequestFilterOptions,
  GetPullRequestStats,
  ListPullRequestPartitions,
  ListPullRequests,
  missingStats,
  RefreshPullRequests,
  ReloadPullRequestList,
  RetryPullRequestList,
  RestoredPullRequestList,
  type ListPage,
  type Partitions,
  type RestoredList,
} from "./pullRequest/pullRequestListQueries.ts";
import {
  PullRequestRefArgs,
  pullRequestRefKey,
  toPullRequestRef,
} from "./pullRequest/pullRequestRef.ts";
import { PrefetchPullRequest, PullRequestDetailTag } from "./pullRequest/pullRequestWrites.ts";
import { resolveChangeRequestLinkTarget } from "@t3tools/client-runtime/change-request-links";
import { parsePullRequestReference } from "@t3tools/client-runtime/pull-request-link-input";
import { EnvironmentShells } from "@t3tools/client-runtime/state/shell";
import { AskDraft } from "./pullRequest/pullRequestHandoff.ts";
import { allowedMergeMethods } from "./pullRequest/PullRequestDetailHeader.ts";
import {
  hostActionsOf,
  QUICK_ACTION_IMMEDIATE,
  QUICK_ACTION_LABEL,
  quickActionNumbered,
  quickActions,
  type QuickAction,
  QUICK_ACTION_HINT,
  QuickActionSchema,
  readableFailure,
  sweptRows,
} from "./pullRequest/quickActions.ts";
import {
  PullRequestListSort,
  PullRequestsRoutes,
  type PullRequestsRoute,
  type PullRequestsSearch,
} from "./pullRequest/pullRequestsRoute.ts";

import * as EnvironmentServices from "../services/EnvironmentServices.ts";
import * as Environments from "../services/Environments.ts";
import * as SourceControlApi from "../services/SourceControlApi.ts";
import { storedJson } from "../lib/storage.ts";
import { AppClock, appClockMs } from "../lib/appClock.ts";

const SavedView = savedViewSchema(PullRequestListPreferences);
type SavedView = typeof SavedView.Type;
/** apps/web's PULL_REQUEST_SAVED_VIEWS: the same key and shape, so both apps list the same views. */
const savedViewsStore = storedJson("t3.pullRequests.savedViews", Schema.Array(SavedView));

const RowMenu = Schema.Struct({
  key: Schema.String,
  x: Schema.Number,
  y: Schema.Number,
  provider: Schema.optional(SourceControlProviderKind),
});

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
    Schema.Array(
      Schema.Struct({
        host: Schema.String,
        kind: Schema.String,
        projectKeys: Schema.Array(Schema.String),
      }),
    ),
  ),
});
export type PullRequestsProps = typeof PullRequestsProps.Type;

const DetailOverride = Schema.Struct({
  state: Schema.Literals(["open", "closed", "merged"]),
  /** Null keeps the row's own draft state. */
  isDraft: Schema.NullOr(Schema.Boolean),
  title: Schema.String,
  /** apps/web's withObservedMergeability: a detail read's newer merge verdict. */
  observed: Schema.optional(ObservedMergeability),
  /** The detail read saw a required check that has yet to report. */
  unreportedCheck: Schema.optional(Schema.Boolean),
});

export const PullRequestsModel = Schema.Struct({
  /** The search while no route is passed in, as in tests and embeddings without a Router. */
  localRoute: PullRequestsRoutes,
  menu: ListMenuState,
  /** apps/web's condensed topbar: the toolbar has scrolled out of view. */
  condensed: Schema.Boolean,
  /** The condensed topbar's search field is open. */
  topbarSearchOpen: Schema.Boolean,
  /** The author or label submenu's search: what was typed, and what the host was asked. */
  optionSearch: Schema.Struct({ group: Schema.String, typed: Schema.String, sent: Schema.String }),
  /** apps/web's right panel: hiding it keeps the picked pull request for the toggle to reopen. */
  panelOpen: Schema.Boolean,
  /** apps/web's revealUrl: a pasted link's comment, file or section, for the panel to show. */
  panelReveal: Schema.optional(
    Schema.NullOr(Schema.Struct({ seq: Schema.Number, key: Schema.String, url: Schema.String })),
  ),
  panelMaximized: Schema.Boolean,
  /** The dragged panel width; null is half the window. */
  panelWidth: PanelSizing,
  /** Counts keyboard moves, so each one scrolls the picked row into view. */
  scrollRequest: Schema.Number,
  /** The typed query once it has held still, which is what the hosts are asked. */
  sentQuery: Schema.String,
  /** What the detail panel changed since the list was read, by row key. */
  overrides: Schema.Record(Schema.String, DetailOverride),
  savedViews: Schema.Array(SavedView),
  /** The view picked last; with none, the menu shows the first view the list matches. */
  activeViewId: Schema.String,
  viewEditor: Schema.NullOr(ViewEditor),
  rowMenu: Schema.NullOr(RowMenu),
  notice: Schema.NullOr(Schema.String),
  /** apps/web's speed mode: Shift alone is held, so each row shows its quick actions. */
  speedMode: Schema.Boolean,
  /** Quick actions running, by row key. */
  rowActions: Schema.Record(Schema.String, QuickActionSchema),
  /** A Close dragged across rows: the row it started on and the row under the pointer. */
  sweep: Schema.NullOr(
    Schema.Struct({
      origin: Schema.String,
      target: Schema.String,
      /** The pointer left the list to one side: the sweep shows nothing and closes nothing. */
      outside: Schema.optional(Schema.Boolean),
    }),
  ),
});
export type PullRequestsModel = typeof PullRequestsModel.Type;

const Provider = Schema.optional(SourceControlProviderKind);

export const PullRequestsMessage = UiSchema.TaggedEnum({
  PickedFilter: { group: Schema.String, value: Schema.String },
  RequestedOpenMenu: { menu: ListMenu },
  PickedSort: { sort: PullRequestListSort },
  ToggledRightPanel: {},
  ToggledPanelMaximized: {},
  ResizedPanel: { width: Schema.Number },
  MeasuredPanel: { room: PanelRoom },
  ClosedPanelTab: {},
  RequestedCloseMenu: {},
  OpenedFilterSubmenu: { id: Schema.String },
  ChangedToolbarInView: { inView: Schema.Boolean },
  PressedTopbarSearch: {},
  LeftTopbarSearch: {},
  UpdatedOptionQuery: { group: Schema.String, query: Schema.String },
  CompletedWaitBeforeOptionSearch: { group: Schema.String, query: Schema.String },
  ClosedFilterSubmenu: {},
  PressedClearFilters: {},
  UpdatedQuery: { query: Schema.String },
  /** A paste into the search: a pull request URL opens it instead of searching its text. */
  PastedQuery: { query: Schema.String },
  PressedSearchEnter: {},
  ResolvedPullRequestLink: { reference: PullRequestRefArgs, url: Schema.String },
  ReceivedFindRequest: { seq: Schema.Number },
  /** The link the right panel copies changed, keyed into a subscription that reports it. */
  ResolvedPanelCopy: { url: Schema.NullOr(Schema.String) },
  CompletedWaitBeforeSearch: { query: Schema.String },
  PressedRefresh: {},
  PressedRetryList: {},
  ReceivedRefreshSignal: {},
  PressedLoadMore: {},
  SelectedPullRequest: { reference: PullRequestRefArgs },
  PointedAtRow: { reference: PullRequestRefArgs },
  LeftRow: {},
  PressedListKey: { key: Schema.String },
  OpenedRowMenu: {
    key: Schema.String,
    x: Schema.Number,
    y: Schema.Number,
    provider: Schema.optional(SourceControlProviderKind),
  },
  DismissedRowMenu: {},
  PickedRowMenuItem: { value: Schema.String },
  SucceededCopy: { label: Schema.String, copied: Schema.Boolean },
  PickedSavedView: { id: Schema.String },
  PressedSaveView: {},
  UpdatedViewName: { value: Schema.String },
  ConfirmedSaveView: {},
  PressedUpdateView: {},
  PressedRenameView: {},
  CancelledSaveView: {},
  PressedDeleteView: {},
  ChangedPullRequestDetail: {
    reference: PullRequestRefArgs,
    state: Schema.Literals(["open", "closed", "merged"]),
    isDraft: Schema.Boolean,
    title: Schema.String,
    observed: Schema.optional(ObservedMergeability),
    unreportedCheck: Schema.optional(Schema.Boolean),
  },
  RequestedLaunchThreadFromDetail: {
    project: ScopedProjectRef,
    prompt: Schema.String,
    draft: Schema.optional(AskDraft),
  },
  RequestedOpenThreadFromDetail: { thread: ScopedThreadRef },
  RequestedStackLayerFromDetail: { number: Schema.Number },
  ChangedSpeedMode: { on: Schema.Boolean },
  PressedQuickAction: {
    reference: PullRequestRefArgs,
    action: QuickActionSchema,
    provider: Provider,
  },
  SucceededQuickAction: {
    reference: PullRequestRefArgs,
    action: QuickActionSchema,
    provider: Provider,
  },
  /** `reason`: what the host said, or null to show the action's hint. */
  FailedQuickAction: {
    reference: PullRequestRefArgs,
    action: QuickActionSchema,
    provider: Provider,
    reason: Schema.NullOr(Schema.String),
  },
  StartedCloseSweep: { key: Schema.String },
  SweptToRow: { key: Schema.String },
  ReleasedCloseSweep: {},
  MovedCloseSweepSideways: { outside: Schema.Boolean },
  CancelledCloseSweep: {},
  SucceededCloseBatch: {
    closed: Schema.Array(PullRequestRefArgs),
    failures: Schema.Array(
      Schema.Struct({ number: Schema.Number, reason: Schema.NullOr(Schema.String) }),
    ),
    batch: Schema.Array(PullRequestRefArgs),
  },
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
    draft: Schema.optional(AskDraft),
  },
  RequestedOpenThread: { thread: ScopedThreadRef },
  /** The page focused its search for `findRequest`. */
  HandledFindRequest: { seq: Schema.Number },
  /** The right panel's pull request link, which the palette's copy row copies; null while none. */
  ChangedPanelCopy: { url: Schema.NullOr(Schema.String) },
  /** The pull request is checked out; open a thread on that branch, in that worktree. */
  RequestedCheckoutThread: {
    project: ScopedProjectRef,
    branch: Schema.String,
    worktreePath: Schema.NullOr(Schema.String),
    prompt: Schema.String,
  },
});
export type PullRequestsEvents = typeof PullRequestsEvents.Type;

const QUICK_STATE = {
  close: { state: "closed", isDraft: null },
  merge: { state: "merged", isDraft: null },
  ready: { state: "open", isDraft: false },
  reopen: { state: "open", isDraft: null },
} as const;

/** One quick action on a list row; a merge uses the first method the repository allows. */
class RunQuickAction extends Command.Service<RunQuickAction>()("pullRequests/RunQuickAction", {
  args: { reference: PullRequestRefArgs, action: QuickActionSchema, provider: Provider },
  success: PullRequestsMessage,
  invalidates: () => [PullRequestDetailTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ reference, action, provider }) => {
        const ref = toPullRequestRef(reference);
        return Effect.gen(function* () {
          const method =
            action === "merge"
              ? allowedMergeMethods(yield* api.pullRequestDetail(ref))[0]
              : undefined;
          yield* api.runPullRequestAction({
            ...ref,
            action,
            ...(method === undefined ? {} : { mergeMethod: method }),
          });
        }).pipe(
          Effect.match({
            onSuccess: () =>
              PullRequestsMessage.SucceededQuickAction({ reference, action, provider }),
            onFailure: (error) =>
              PullRequestsMessage.FailedQuickAction({
                reference,
                action,
                provider,
                reason: readableFailure(error),
              }),
          }),
        );
      };
    }),
  );
}

/** apps/web's usePullRequestCloseBatch: closes every swept row at once and reports the tally. */
export class CloseBatch extends Command.Service<CloseBatch>()("pullRequests/CloseBatch", {
  args: { references: Schema.Array(PullRequestRefArgs) },
  success: PullRequestsMessage,
  invalidates: () => [PullRequestDetailTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ references }) =>
        Effect.forEach(
          references,
          (reference) =>
            api.runPullRequestAction({ ...toPullRequestRef(reference), action: "close" }).pipe(
              Effect.match({
                onSuccess: () => ({ reference, failure: null }),
                onFailure: (error) => ({
                  reference,
                  failure: { number: reference.number, reason: readableFailure(error) },
                }),
              }),
            ),
          { concurrency: "unbounded" },
        ).pipe(
          Effect.map((outcomes) =>
            PullRequestsMessage.SucceededCloseBatch({
              closed: outcomes.flatMap((outcome) =>
                outcome.failure === null ? [outcome.reference] : [],
              ),
              failures: outcomes.flatMap((outcome) =>
                outcome.failure === null ? [] : [outcome.failure],
              ),
              batch: references,
            }),
          ),
        );
    }),
  );
}

const ALL = "all";
const CLOSED_MENU = { open: null, submenu: null };

/** apps/web's SEARCH_DEBOUNCE_MS: the typed query filters the rows at once, the hosts after. */
/** apps/web's pullRequestLinkPanelTarget: the project a pasted pull request URL opens under. */
class ResolvePullRequestLink extends Command.Service<ResolvePullRequestLink>()(
  "pullRequests/ResolvePullRequestLink",
  {
    args: {
      url: Schema.String,
      environmentIds: Schema.Array(EnvironmentId),
      environmentId: Schema.optional(EnvironmentId),
      projectId: Schema.optional(ProjectId),
      primaryEnvironmentId: Schema.NullOr(EnvironmentId),
    },
    success: Schema.Union([PullRequestsMessage, Component.Noop]),
    mode: "switch",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const shells = yield* Effect.serviceOption(EnvironmentShells.EnvironmentShells);
      return ({ url, environmentIds, environmentId, projectId, primaryEnvironmentId }) =>
        Effect.gen(function* () {
          if (Option.isNone(shells)) return Component.noop;
          const projects = (yield* Effect.forEach(environmentIds, (id) =>
            Stream.runHead(shells.value.changes(id)).pipe(
              Effect.map((state) =>
                Option.match(
                  Option.flatMap(state, (entry) => entry.snapshot),
                  {
                    onNone: () => [],
                    onSome: (shell) =>
                      shell.projects.map((project) => ({ ...project, environmentId: id })),
                  },
                ),
              ),
            ),
          )).flat();
          const loaded = new Set(projects.map((project) => project.environmentId));
          const target = resolveChangeRequestLinkTarget({
            url,
            projects,
            configLoaded: (id) => loaded.has(id),
            environmentId,
            projectId,
            primaryEnvironmentId,
            lendHostProject: true,
          });
          return target === null
            ? Component.noop
            : PullRequestsMessage.ResolvedPullRequestLink({
                reference: {
                  environmentId: target.project.environmentId,
                  projectId: target.project.id,
                  host: target.host ?? "",
                  repository: target.repository,
                  number: target.number,
                },
                url,
              });
        });
    }),
  );
}

const resolveLink = ($: Current, query: string) => {
  const url = parsePullRequestReference(query);
  if (url === null) return null;
  const search = routeOf($).search;
  const environments = $.props.environments ?? [];
  return ResolvePullRequestLink.make({
    url,
    environmentIds: environments.map((environment) => environment.environmentId),
    ...(search.environmentId === undefined ? {} : { environmentId: search.environmentId }),
    ...(search.projectId === undefined ? {} : { projectId: search.projectId }),
    primaryEnvironmentId:
      environments.find((environment) => environment.primary)?.environmentId ?? null,
  });
};

const WaitBeforeSearch = Command.make(
  "WaitBeforeSearch",
  { args: { query: Schema.String }, mode: "switch" },
  () => Effect.sleep("250 millis"),
);

/** A typed query: written to the search now, and searched once typing pauses. */
function updateQuery($: Current, query: string) {
  const { localRoute, activeViewId, commands } = navigate($, {
    q: query.length === 0 ? undefined : query,
  });
  return {
    localRoute,
    activeViewId,
    commands: [
      ...commands,
      WaitBeforeSearch.make({ query: query.trim() }).pipe(
        Command.map(() => PullRequestsMessage.CompletedWaitBeforeSearch({ query: query.trim() })),
      ),
    ],
  };
}
const isListSort = Schema.is(PullRequestListSort);

/**
 * apps/web's condensed topbar scope: the title (screen-reader only while the search is open),
 * then quiet state, involvement and host menus.
 */
function CondensedScope(
  h: Html.H<PullRequestsMessage>,
  input: {
    readonly searchExpanded: boolean;
    readonly state: FilterGroup | undefined;
    readonly involvement: FilterGroup | undefined;
    readonly hostOptions: ReadonlyArray<FilterOption>;
    readonly host: string;
    readonly menu: ListMenuState;
    readonly m: M;
  },
) {
  const { m } = input;
  const compact = (
    menu: "compact-state" | "compact-involvement" | "compact-host",
    label: string,
    group: string,
    value: string,
    options: ReadonlyArray<FilterOption>,
  ) =>
    ChoiceMenu(h, {
      key: `pr-${menu}`,
      open: input.menu.open === menu,
      label,
      plain: true,
      value,
      options,
      onOpen: PullRequestsMessage.RequestedOpenMenu({ menu }),
      onClose: PullRequestsMessage.RequestedCloseMenu(),
      onPick: (picked) => PullRequestsMessage.PickedFilter({ group, value: picked }),
      m,
    });
  return h.nav
    .attr("aria-label", m(msg("Pull request scope")))
    .class("min-w-0 overflow-hidden")
    .children(
      h.ol.class("m-0 flex min-w-0 list-none items-center gap-2 p-0 text-sm").children(
        h.li
          .attr("aria-current", "page")
          .class(
            "flex min-w-0 items-center font-medium text-foreground",
            input.searchExpanded ? "sr-only" : "",
          )
          .children(h.h1.class("truncate").children(m(msg("Pull requests")))),
        input.searchExpanded
          ? null
          : h.li.attr("aria-hidden", "true").class("text-muted-foreground/60").children("/"),
        h.li
          .class("flex min-w-0 shrink items-center gap-1.5")
          .children(
            input.state === undefined
              ? null
              : compact(
                  "compact-state",
                  m(msg("Filter by state")),
                  "state",
                  input.state.value,
                  input.state.options,
                ),
            input.involvement === undefined
              ? null
              : compact(
                  "compact-involvement",
                  m(msg("Filter by involvement")),
                  "involvement",
                  input.involvement.value,
                  input.involvement.options,
                ),
            input.hostOptions.length > 2
              ? compact(
                  "compact-host",
                  m(msg("Filter by host")),
                  "host",
                  input.host,
                  input.hostOptions,
                )
              : null,
          ),
      ),
    );
}

/** Reports whether the node is on screen; the marker under the toolbar condenses the topbar. */
/** apps/web's pointerOutsideList: whether a sweep's pointer is left or right of the list. */
const TrackSweepSides = Mount.makeStream("TrackSweepSides", { args: {} }, (node: HTMLElement) =>
  Stream.callback<boolean>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const view = node.ownerDocument;
        let outside = false;
        const onMove = (event: PointerEvent) => {
          const bounds = node.parentElement?.getBoundingClientRect();
          const next =
            bounds !== undefined && (event.clientX < bounds.left || event.clientX > bounds.right);
          if (next === outside) return;
          outside = next;
          Queue.offerUnsafe(queue, next);
        };
        view.addEventListener("pointermove", onMove);
        return () => view.removeEventListener("pointermove", onMove);
      }),
      (cleanup) => Effect.sync(cleanup),
    ),
  ),
);

export const ObserveInView = Mount.makeStream("ObserveInView", { args: {} }, (node: HTMLElement) =>
  Stream.callback<boolean>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        if (typeof IntersectionObserver === "undefined") return () => {};
        const observer = new IntersectionObserver((entries) => {
          const entry = entries.at(-1);
          if (entry) Queue.offerUnsafe(queue, entry.isIntersecting);
        });
        observer.observe(node);
        return () => observer.disconnect();
      }),
      (cleanup) => Effect.sync(cleanup),
    ),
  ),
);

/** The hosts' answers to the open submenu's search, across environments. */
const hostedOptions = (
  results: ReadonlyArray<{
    readonly result: AsyncResult.AsyncResult<
      {
        readonly authors: ReadonlyArray<{
          readonly login: string;
          readonly avatarUrl: string | null;
        }>;
        readonly labels: ReadonlyArray<{ readonly name: string; readonly color: string | null }>;
      },
      unknown
    >;
  }>,
) => {
  const answers = results.flatMap(({ result }) =>
    AsyncResult.isSuccess(result) ? [result.value] : [],
  );
  return {
    authors: answers.flatMap((answer) => answer.authors),
    labels: answers.flatMap((answer) => answer.labels),
    busy: results.some(
      ({ result }) => AsyncResult.isWaiting(result) || AsyncResult.isInitial(result),
    ),
    failed: results.length > 0 && results.every(({ result }) => AsyncResult.isFailure(result)),
  };
};
const NO_OPTION_SEARCH = { group: "", typed: "", sent: "" };
// apps/web's OPTION_SEARCH_DEBOUNCE_MS.
const WaitBeforeOptionSearch = Command.make(
  "WaitBeforeOptionSearch",
  { args: { query: Schema.String }, mode: "switch" },
  () => Effect.sleep("250 millis"),
);

/** apps/web's filterOptionScope: each environment the list reads, narrowed as the list is. */
const optionScope = ($: Current) => {
  const search = routeOf($).search;
  const environments = $.props.environments ?? [];
  const scoped =
    search.environmentId === undefined
      ? environments
      : environments.filter((environment) => environment.environmentId === search.environmentId);
  return scoped.map((environment) => ({
    environmentId: environment.environmentId,
    projectId: search.projectId ?? null,
    projectIds: search.environmentId === undefined ? [] : environment.projectIds,
    host: search.host ?? "",
  }));
};

const GROUP_ICONS = { authored: PenLine, reviewRequested: Eye, others: Users } as const;

/** apps/web's pull request link menu, opened from a row's number. */
const rowMenuItems = (provider: SourceControlProviderKind | undefined, m: M) => {
  const host = sourceControlClients.get(provider);
  return [
    { value: "copy-link", label: m(msg("Copy link")) },
    {
      value: "open",
      label:
        host === UNKNOWN_SOURCE_CONTROL_CLIENT
          ? m(msg("Open on host"))
          : m(msg`Open on ${{ host: host.label }}`),
    },
  ];
};

const panelWidthStore = storedJson("t3code:pull-request-panel-width", StoredPanelWidth);
const persistViews = (views: ReadonlyArray<SavedView>) => savedViewsStore.save(views);

type Current = {
  readonly props: PullRequestsProps;
  readonly model: PullRequestsModel;
};

const routeOf = ($: Current): PullRequestsRoute => $.props.route ?? $.model.localRoute;

const SAVED_VIEW_PLACEHOLDER = msg("PRs Requesting My Review");

/** The saved view the menu shows, and whether the list has moved away from it. */
const viewSelection = ($: Current) => {
  const current = preferencesKey(preferencesOfSearch(routeOf($).search));
  return savedViewSelection(
    $.model.savedViews,
    $.model.activeViewId,
    (view) => preferencesKey(view.preferences) === current,
  );
};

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
  // As apps/web, the view the menu shows stays chosen, so a change away from it reads as modified.
  const activeViewId = viewSelection($).selected?.id ?? "";
  if (route !== undefined) {
    return {
      activeViewId,
      localRoute: $.model.localRoute,
      commands: [
        Router.patchSearch(PullRequestsRoutes, route, patch).pipe(Command.asNoop),
        ...remember,
      ],
    };
  }
  return { activeViewId, localRoute: next, commands: remember };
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

/** What the right panel's pull request copies: its link, once a held row has it. */
function panelCopyUrl(
  $: Current,
  queries: {
    readonly list: AsyncResult.AsyncResult<HeldList, SourceControlApi.SourceControlError>;
    readonly partitions: Parameters<typeof heldPartitions>[1];
    readonly restored: AsyncResult.AsyncResult<RestoredList | null, never>;
  },
) {
  const search = routeOf($).search;
  const selected = selectedOf(search);
  if (selected === null || !$.model.panelOpen) return null;
  const key = pullRequestRefKey(selected);
  const partitions = heldPartitions(search, queries.partitions, queries.restored);
  const rows = [
    ...Option.match(heldPages(queries.list, queries.restored), {
      onNone: () => [],
      onSome: ({ items }) => items,
    }),
    ...(partitions?.authored ?? []),
    ...(partitions?.reviewing ?? []),
  ];
  return rows.find((entry) => pullRequestRefKey(entry) === key)?.url ?? null;
}

/** The machines the held list's reads waited on, in the connection state they waited in. */
const waitedMachines = (
  list: AsyncResult.AsyncResult<HeldList, SourceControlApi.SourceControlError>,
): ReadonlyArray<SourceControlApi.ListReadWaiting> =>
  Option.match(AsyncResult.value(list), {
    onNone: () => [],
    onSome: ({ pages }) => pages.flatMap((page) => page.waiting ?? []),
  });

/** Whether a waited machine's connection has moved on since its read waited. */
const waitedMachinesMoved = (
  waited: ReadonlyArray<SourceControlApi.ListReadWaiting>,
  entries: ReadonlyArray<Environments.EnvironmentEntry>,
): boolean =>
  waited.some(({ environmentId, phase, attempt }) => {
    const now = entries.find((env) => env.environmentId === environmentId);
    return now !== undefined && (now.phase !== phase || (now.attempt ?? 0) !== attempt);
  });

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

export function overridePatch(overrides: PullRequestsModel["overrides"]) {
  return (entry: SourceControlApi.ListedPullRequest): SourceControlApi.ListedPullRequest => {
    const override = overrides[pullRequestRefKey(entry)];
    if (override === undefined) return entry;
    const observed = override.observed;
    return {
      ...entry,
      state: override.state,
      isDraft: override.isDraft ?? entry.isDraft,
      title: override.title.length > 0 ? override.title : entry.title,
      ...(observed !== undefined && acceptsObservedMergeability(entry, observed)
        ? { mergeability: observed.mergeability }
        : {}),
      // apps/web: the host's rollup passes while a required check has yet to report.
      ...(override.unreportedCheck === true && entry.checksState === "passing"
        ? { checksState: "pending" as const }
        : {}),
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

const withoutKeys = <V>(rows: Readonly<Record<string, V>>, keys: ReadonlyArray<string>) =>
  Object.fromEntries(Object.entries(rows).filter(([key]) => !keys.includes(key)));

/** The rows a close sweep covers now: open rows of the origin's group the host lets close. */
function sweptCloseRows(
  list: Pick<ReturnType<typeof listState>, "groups" | "data">,
  sweep: {
    readonly origin: string;
    readonly target: string;
    readonly outside?: boolean | undefined;
  },
  running: PullRequestsModel["rowActions"],
) {
  if (sweep.outside === true) return [];
  const group = list.groups.find((candidate) =>
    candidate.entries.some((entry) => pullRequestRefKey(entry) === sweep.origin),
  );
  if (group === undefined) return [];
  const actionsOf = hostActionsOf(list.data.providers);
  return sweptRows(
    list.groups.flatMap((candidate) => candidate.entries),
    sweep.origin,
    sweep.target,
    (entry) =>
      group.entries.includes(entry) &&
      entry.state === "open" &&
      actionsOf(entry).has("close") &&
      running[pullRequestRefKey(entry)] === undefined,
  );
}

/** The state a quick action leaves its rows in, shown until the list re-reads them. */
const overridesAfter =
  (references: ReadonlyArray<PullRequestRefArgs>, action: QuickAction) =>
  (overrides: PullRequestsModel["overrides"]): PullRequestsModel["overrides"] => ({
    ...overrides,
    ...Object.fromEntries(
      references.map((reference) => {
        const key = pullRequestRefKey(reference);
        const after = QUICK_STATE[action];
        return [
          key,
          {
            state: after.state,
            isDraft: after.isDraft ?? overrides[key]?.isDraft ?? null,
            title: overrides[key]?.title ?? "",
          },
        ];
      }),
    ),
  });

const baselineRows = (
  result: AsyncResult.AsyncResult<
    { readonly items: ReadonlyArray<SourceControlApi.ListedPullRequest> },
    unknown
  >,
) => Option.match(AsyncResult.value(result), { onNone: () => [], onSome: ({ items }) => items });

/** The list as the search, the held pages, their line counts and the detail panel's changes make it. */
function listState(
  $: Current,
  held: Option.Option<HeldList>,
  partitions: Partitions | null,
  stats: Stats,
  answered: boolean,
  baseline: ReadonlyArray<SourceControlApi.ListedPullRequest> = [],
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
  return {
    search,
    args,
    data,
    ...visibleGroups(data, search, args, answered, baseline.map(patch)),
  };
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
  reads: { now: AppClock, i18n: I18n },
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
    // apps/web's baseline: the text-free rows, cached from before typing, for matches a host's
    // whole-word search misses.
    baseline: {
      query: ListPullRequests,
      args: ($) =>
        $.model.sentQuery.trim().length === 0
          ? undefined
          : {
              filters: listArgsOf(
                { ...routeOf($).search, q: undefined },
                $.props.environments ?? [],
              ),
            },
    },
    // The open author or label submenu asks each environment's hosts, by what was typed there.
    options: {
      queryMany: GetPullRequestFilterOptions,
      args: ($) => {
        const submenu = $.model.menu.open === "filters" ? $.model.menu.submenu : null;
        if (submenu !== "author" && submenu !== "labels") return [];
        const query = $.model.optionSearch.group === submenu ? $.model.optionSearch.sent : "";
        return optionScope($).map((scope) => ({
          ...scope,
          kind: submenu === "author" ? ("authors" as const) : ("labels" as const),
          query,
        }));
      },
      restore: false,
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
        optionSearch: NO_OPTION_SEARCH,
        condensed: false,
        topbarSearchOpen: false,
        panelOpen: true,
        panelMaximized: false,
        panelWidth: panelSizing(panelWidthStore.readOr(null), initialHalfWindowWidth()),
        scrollRequest: 0,
        sentQuery: ($.props.route?.search.q ?? "").trim(),
        overrides: {},
        savedViews: savedViewsStore.readOr([]),
        activeViewId: "",
        viewEditor: null,
        rowMenu: null,
        notice: null,
        speedMode: false,
        rowActions: {},
        sweep: null,
      }).run(HtmlCommand.focus(PullRequestSearchInput, () => Component.noop)),
    update: {
      ReceivedFindRequest: ($, { seq }) =>
        $.run(...focusSearch).emit(PullRequestsEvents.HandledFindRequest({ seq })),
      PickedFilter: ($, { group, value }) => {
        if (group === "labels") {
          // A label is a checkbox: the menu stays open for the next one.
          const { localRoute, activeViewId, commands } = navigate(
            $,
            toggleLabel(routeOf($).search, value),
          );
          return $.evolve({ localRoute, activeViewId }).run(...commands);
        }
        const patch = pickFilter(group, value, routeOf($).search);
        if (patch === null) return $.evolve({ menu: CLOSED_MENU });
        const { localRoute, activeViewId, commands } = navigate($, patch);
        return $.evolve({ localRoute, activeViewId, menu: CLOSED_MENU }).run(...commands);
      },
      RequestedOpenMenu: ($, { menu }) => $.evolve({ menu: { open: menu, submenu: null } }),
      RequestedCloseMenu: ($) => $.evolve({ menu: CLOSED_MENU }),
      ChangedToolbarInView: ($, { inView }) =>
        $.evolve({
          condensed: !inView,
          ...(inView ? { topbarSearchOpen: false } : {}),
        }),
      PressedTopbarSearch: ($) => $.evolve({ topbarSearchOpen: true }),
      LeftTopbarSearch: ($) => $.evolve({ topbarSearchOpen: false }),
      OpenedFilterSubmenu: ($, { id }) =>
        $.evolve({ menu: { open: "filters", submenu: id }, optionSearch: NO_OPTION_SEARCH }),
      ClosedFilterSubmenu: ($) =>
        $.evolve({
          menu: (menu) => ({ open: menu.open, submenu: null }),
          optionSearch: NO_OPTION_SEARCH,
        }),
      UpdatedOptionQuery: ($, { group, query }) =>
        $.evolve({ optionSearch: (current) => ({ ...current, group, typed: query }) }).run(
          WaitBeforeOptionSearch.make({ query: `${group}:${query}` }).pipe(
            Command.map(() =>
              PullRequestsMessage.CompletedWaitBeforeOptionSearch({ group, query }),
            ),
          ),
        ),
      CompletedWaitBeforeOptionSearch: ($, { group, query }) =>
        $.model.optionSearch.group === group && $.model.optionSearch.typed === query
          ? $.evolve({
              optionSearch: (current) => ({ ...current, sent: query.trim().slice(0, 100) }),
            })
          : $,
      PressedClearFilters: ($) => {
        const { localRoute, activeViewId, commands } = navigate($, CLEAR_FILTERS);
        return $.evolve({ localRoute, activeViewId, sentQuery: "" }).run(...commands);
      },
      UpdatedQuery: ($, { query }) => {
        const { localRoute, activeViewId, commands } = updateQuery($, query);
        return $.evolve({ localRoute, activeViewId }).run(...commands);
      },
      PastedQuery: ($, { query }) => {
        const { localRoute, activeViewId, commands } = updateQuery($, query);
        const resolve = resolveLink($, query);
        return $.evolve({ localRoute, activeViewId }).run(
          ...commands,
          ...(resolve === null ? [] : [resolve]),
        );
      },
      PressedSearchEnter: ($) => {
        const query = routeOf($).search.q ?? "";
        const resolve = resolveLink($, query);
        return resolve === null ? $.evolve({ sentQuery: query.trim() }) : $.run(resolve);
      },
      ResolvedPullRequestLink: ($, { reference, url }) => {
        const { localRoute, activeViewId, commands } = navigate($, {
          q: undefined,
          ...selectPatch(reference),
        });
        const panelReveal =
          parsePullRequestAnchor(url) === null
            ? ($.model.panelReveal ?? null)
            : {
                seq: ($.model.panelReveal?.seq ?? 0) + 1,
                key: pullRequestRefKey(reference),
                url,
              };
        return $.evolve({
          localRoute,
          activeViewId,
          panelOpen: true,
          sentQuery: "",
          panelReveal,
        }).run(...commands);
      },
      CompletedWaitBeforeSearch: ($, { query }) => $.evolve({ sentQuery: query }),
      PointedAtRow: ($, { reference }) => $.run(PrefetchPullRequest.make({ reference })),
      LeftRow: ($) => $.run(PrefetchPullRequest.make({ reference: null })),
      ReceivedRefreshSignal: ($) => $.run(ReloadPullRequestList.make({})),
      PressedRetryList: ($) => $.run(RetryPullRequestList.make({})),
      PressedRefresh: ($) =>
        $.run(
          RefreshPullRequests.make({
            environmentIds: ($.props.environments ?? []).map((env) => env.environmentId),
          }),
        ),
      PressedLoadMore: ($) => $.loadMore("list"),
      SelectedPullRequest: ($, { reference }) => {
        const { localRoute, activeViewId, commands } = navigate($, selectPatch(reference));
        return $.evolve({ localRoute, activeViewId, panelOpen: true }).run(...commands);
      },
      ResizedPanel: ($, { width }) => {
        const sizing = resizedPanel($.model.panelWidth, width);
        return $.evolve({ panelWidth: sizing }).run(panelWidthStore.save(sizing.stored));
      },
      MeasuredPanel: ($, { room }) => {
        const { sizing, saved } = measuredPanelRoom(
          $.model.panelWidth,
          room,
          halfWindowWidth(room.viewportWidth),
        );
        const next = $.evolve({ panelWidth: sizing });
        return saved ? next.run(panelWidthStore.save(sizing.stored)) : next;
      },
      ToggledPanelMaximized: ($) => $.evolve({ panelMaximized: (maximized) => !maximized }),
      ClosedPanelTab: ($) => {
        const { localRoute, activeViewId, commands } = navigate($, selectPatch(null));
        const closing = selectedOf(routeOf($).search);
        // apps/web remembers the closed tab, which Reopen Closed Tab brings back.
        return $.evolve({ localRoute, activeViewId, panelMaximized: false }).run(
          ...(closing === null
            ? []
            : [
                RememberClosedViews.make({
                  views: [
                    {
                      _tag: "PullRequestTab",
                      ref: closing,
                      id: closedViewKey({ _tag: "PullRequestTab", ref: closing }),
                    },
                  ],
                }),
              ]),
          ...commands,
        );
      },
      ToggledRightPanel: ($) =>
        selectedOf(routeOf($).search) === null ? $ : $.evolve({ panelOpen: (open) => !open }),
      PickedSort: ($, { sort }) => {
        const { localRoute, activeViewId, commands } = navigate($, { sort });
        return $.evolve({ localRoute, activeViewId, menu: CLOSED_MENU }).run(...commands);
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
          baselineRows($.queries.baseline),
        );
        if (ordered.length === 0) return $;
        const selected = selectedOf(search);
        const selectedKey = selected === null ? null : pullRequestRefKey(selected);
        const at = ordered.findIndex((entry) => pullRequestRefKey(entry) === selectedKey);
        const next = ordered[Math.min(ordered.length - 1, Math.max(0, at + delta))];
        if (next === undefined) return $;
        const { localRoute, activeViewId, commands } = navigate($, selectPatch(entryRef(next)));
        return $.evolve({ localRoute, activeViewId, scrollRequest: (count) => count + 1 }).run(
          ...commands,
        );
      },
      OpenedRowMenu: ($, { key, x, y, provider }) => $.evolve({ rowMenu: { key, x, y, provider } }),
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
          case "copy-link":
            return step.run(copy(entry.url, m(msg("Copied"))));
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
        const { localRoute, commands } = navigate($, searchPatchOfPreferences(view.preferences));
        return $.evolve({
          localRoute,
          activeViewId: id,
          sentQuery: (view.preferences.q ?? "").trim(),
        }).run(...commands);
      },
      PressedSaveView: ($) => {
        const preferences = preferencesOfSearch(routeOf($).search);
        const suggested =
          preferences.involvement === "reviewing"
            ? messagesFor($.reads.i18n.locale)(SAVED_VIEW_PLACEHOLDER)
            : "";
        return $.evolve({ viewEditor: { id: null, name: suggested }, menu: CLOSED_MENU });
      },
      PressedRenameView: ($) => {
        const { selected } = viewSelection($);
        return selected === undefined
          ? $
          : $.evolve({ viewEditor: { id: selected.id, name: selected.name }, menu: CLOSED_MENU });
      },
      UpdatedViewName: ($, { value }) =>
        $.evolve({ viewEditor: (editor) => (editor === null ? null : { ...editor, name: value }) }),
      CancelledSaveView: ($) => $.evolve({ viewEditor: null }),
      ConfirmedSaveView: ($) => {
        const editor = $.model.viewEditor;
        if (editor === null) return $;
        if (savedViewNameError(editor.name, $.model.savedViews, editor.id ?? undefined) !== null)
          return $;
        const name = editor.name.trim();
        if (editor.id !== null) {
          const renamedId = editor.id;
          const views = $.model.savedViews.map((view) =>
            view.id === renamedId ? { ...view, name } : view,
          );
          return $.evolve({ savedViews: views, viewEditor: null }).run(persistViews(views));
        }
        const id = newViewId($.model.savedViews, name);
        const views = [
          ...$.model.savedViews,
          { id, name, preferences: preferencesOfSearch(routeOf($).search) },
        ];
        return $.evolve({ savedViews: views, activeViewId: id, viewEditor: null }).run(
          persistViews(views),
        );
      },
      PressedUpdateView: ($) => {
        const { selected } = viewSelection($);
        if (selected === undefined) return $;
        const preferences = preferencesOfSearch(routeOf($).search);
        const views = $.model.savedViews.map((view) =>
          view.id === selected.id ? { ...view, preferences } : view,
        );
        return $.evolve({ savedViews: views, menu: CLOSED_MENU }).run(persistViews(views));
      },
      PressedDeleteView: ($) => {
        const { selected } = viewSelection($);
        if (selected === undefined) return $;
        const views = $.model.savedViews.filter((view) => view.id !== selected.id);
        return $.evolve({ savedViews: views, activeViewId: "" }).run(persistViews(views));
      },
      ChangedPullRequestDetail: (
        $,
        { reference, state, isDraft, title, observed, unreportedCheck },
      ) =>
        $.evolve({
          overrides: (overrides) => ({
            ...overrides,
            [pullRequestRefKey(reference)]: {
              state,
              isDraft,
              title,
              ...(observed === undefined ? {} : { observed }),
              ...(unreportedCheck === undefined ? {} : { unreportedCheck }),
            },
          }),
        }),
      RequestedLaunchThreadFromDetail: ($, event) =>
        $.emit(PullRequestsEvents.RequestedLaunchThread(event)),
      RequestedOpenThreadFromDetail: ($, { thread }) =>
        $.emit(PullRequestsEvents.RequestedOpenThread({ thread })),
      ChangedSpeedMode: ($, { on }) => ($.model.speedMode === on ? $ : $.evolve({ speedMode: on })),
      PressedQuickAction: ($, { reference, action, provider }) => {
        const key = pullRequestRefKey(reference);
        if (!$.model.speedMode || $.model.rowActions[key] !== undefined) return $;
        return $.evolve({ rowActions: (rows) => ({ ...rows, [key]: action }) }).run(
          RunQuickAction.make({ reference, action, provider }),
        );
      },
      SucceededQuickAction: ($, { reference, action, provider }) => {
        const m = messagesFor($.reads.i18n.locale);
        return $.evolve({
          rowActions: (rows) => withoutKeys(rows, [pullRequestRefKey(reference)]),
          overrides: overridesAfter([reference], action),
        }).send(
          Toast.Owner,
          Toast.add({
            id: `pr-quick:${pullRequestRefKey(reference)}`,
            variant: "success",
            title: m(actionSuccess(action, changeRequestTerm(provider))),
          }),
        );
      },
      FailedQuickAction: ($, { reference, action, provider, reason }) => {
        const m = messagesFor($.reads.i18n.locale);
        const key = pullRequestRefKey(reference);
        return $.evolve({ rowActions: (rows) => withoutKeys(rows, [key]) }).send(
          Toast.Owner,
          Toast.add({
            id: `pr-quick:${key}`,
            variant: "error",
            title: m(actionFailure(action, changeRequestTerm(provider))),
            description: reason ?? m(QUICK_ACTION_HINT[action]),
          }),
        );
      },
      StartedCloseSweep: ($, { key }) =>
        $.model.rowActions[key] !== undefined
          ? $
          : $.evolve({ sweep: { origin: key, target: key } }),
      SweptToRow: ($, { key }) =>
        $.model.sweep === null || $.model.sweep.target === key
          ? $
          : $.evolve({ sweep: { origin: $.model.sweep.origin, target: key } }),
      CancelledCloseSweep: ($) => ($.model.sweep === null ? $ : $.evolve({ sweep: null })),
      // apps/web: leaving the list to one side backs out of the press until the pointer returns;
      // leaving it above or below keeps the sweep at the edge row.
      MovedCloseSweepSideways: ($, { outside }) =>
        $.model.sweep === null || ($.model.sweep.outside === true) === outside
          ? $
          : $.evolve({ sweep: { ...$.model.sweep, outside } }),
      ReleasedCloseSweep: ($) => {
        const sweep = $.model.sweep;
        // A press that never left its row is a click, which closes that row alone.
        if (sweep === null || sweep.origin === sweep.target || sweep.outside === true) {
          return $.evolve({ sweep: null });
        }
        const current = heldPages($.queries.list, $.queries.restored);
        const list = listState(
          $,
          current,
          heldPartitions(routeOf($).search, $.queries.partitions, $.queries.restored),
          NO_STATS,
          answers(current, routeOf($)),
          baselineRows($.queries.baseline),
        );
        const rows = sweptCloseRows(list, sweep, $.model.rowActions);
        if (rows.length === 0) return $.evolve({ sweep: null });
        return $.evolve({
          sweep: null,
          rowActions: (current) => ({
            ...current,
            ...Object.fromEntries(rows.map((row) => [pullRequestRefKey(row), "close" as const])),
          }),
        }).run(CloseBatch.make({ references: rows.map(entryRef) }));
      },
      SucceededCloseBatch: ($, { closed, failures, batch }) => {
        const m = messagesFor($.reads.i18n.locale);
        const total = batch.length;
        const done = $.evolve({
          rowActions: (rows) => withoutKeys(rows, batch.map(pullRequestRefKey)),
          overrides: overridesAfter(closed, "close"),
        });
        return done.send(
          Toast.Owner,
          Toast.add(
            failures.length > 0
              ? {
                  id: "pr-close-batch",
                  variant: "error",
                  title: m(
                    msg`${plural({ total }, { one: part`Closed ${{ closed: closed.length }} of ${{ total }} pull request`, other: part`Closed ${{ closed: closed.length }} of ${{ total }} pull requests` })}`,
                  ),
                  description: failures
                    .slice(0, 3)
                    .map(
                      (failure) =>
                        `#${failure.number}: ${failure.reason ?? m(QUICK_ACTION_HINT.close)}`,
                    )
                    .join("\n"),
                }
              : {
                  id: "pr-close-batch",
                  variant: "success",
                  title: m(
                    msg`${plural({ closed: closed.length }, { one: part`Closed ${{ closed: closed.length }} pull request`, other: part`Closed ${{ closed: closed.length }} pull requests` })}`,
                  ),
                },
          ),
        );
      },
      RequestedStackLayerFromDetail: ($, { number }) => {
        if (selectedOf(routeOf($).search) === null) return $;
        const { localRoute, activeViewId, commands } = navigate($, { number });
        return $.evolve({ localRoute, activeViewId }).run(...commands);
      },
      RequestedCheckoutFromDetail: ($, input) =>
        $.emit(PullRequestsEvents.RequestedCheckoutThread(input)),
      ResolvedPanelCopy: ($, { url }) => $.emit(PullRequestsEvents.ChangedPanelCopy({ url })),
    },
    subscriptions: ({ props, model, queries }) => {
      const copyUrl = panelCopyUrl({ props, model }, queries);
      return [
        Subscription.make(
          `panel-copy:${copyUrl}`,
          Stream.succeed(PullRequestsMessage.ResolvedPanelCopy({ url: copyUrl })),
        ),
        // apps/web's read of a connecting machine runs again once its connection moves on.
        waitedMachines(queries.list).length > 0 &&
          Subscription.make(
            "pr-list-waiting",
            waitedMachines(queries.list).map(
              ({ environmentId, phase, attempt }) => `${environmentId} ${phase} ${attempt}`,
            ),
            () =>
              Stream.unwrap(
                Effect.map(Environments.Environments, (environments) =>
                  environments.entries.pipe(
                    Stream.filter((entries) =>
                      waitedMachinesMoved(waitedMachines(queries.list), entries),
                    ),
                    Stream.take(1),
                    Stream.as(PullRequestsMessage.PressedRetryList()),
                  ),
                ),
              ),
          ),
        // apps/web re-reads each environment's list when its server refreshed pull request data.
        ...(props.environments ?? []).map(({ environmentId }) =>
          Subscription.make(
            `pr-list-refreshes:${environmentId}`,
            EnvironmentServices.streamInEnvironment(environmentId)(
              Stream.unwrap(
                Effect.map(SourceControlApi.SourceControlApi, (api) => api.pullRequestRefreshes),
              ),
            ).pipe(
              Stream.map(() => PullRequestsMessage.ReceivedRefreshSignal()),
              Stream.catch(() => Stream.empty),
            ),
          ),
        ),
        publishPagePanelOpen(
          "PullRequests",
          selectedOf(routeOf({ props, model }).search) !== null && model.panelOpen,
        ),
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
        // apps/web's speed mode follows Shift held alone; a running sweep ends on Escape first.
        HtmlSubscription.onDocument(
          "keydown",
          (press) => {
            if (model.sweep !== null && press.key === "Escape")
              return PullRequestsMessage.CancelledCloseSweep();
            // As apps/web's editable-ignoring modifier state: Shift typed into a field is text.
            const on = !press.editable && press.shift && !press.meta && !press.ctrl && !press.alt;
            return on === model.speedMode
              ? undefined
              : PullRequestsMessage.ChangedSpeedMode({ on });
          },
          { capture: true, preventDefault: true },
        ),
        model.speedMode &&
          HtmlSubscription.onDocument("keyup", (press) =>
            press.shift ? undefined : PullRequestsMessage.ChangedSpeedMode({ on: false }),
          ),
        // A missed Shift release would leave immediate actions live until the next key.
        model.speedMode &&
          HtmlSubscription.onDocument(
            "mousedown",
            (pointer) =>
              pointer.shift ? undefined : PullRequestsMessage.ChangedSpeedMode({ on: false }),
            { capture: true },
          ),
        model.speedMode &&
          HtmlSubscription.onWindow("blur", () =>
            PullRequestsMessage.ChangedSpeedMode({ on: false }),
          ),
        model.sweep !== null &&
          HtmlSubscription.onDocument("pointerup", () => PullRequestsMessage.ReleasedCloseSweep()),
        model.sweep !== null &&
          HtmlSubscription.onDocument("pointercancel", () =>
            PullRequestsMessage.CancelledCloseSweep(),
          ),
      ];
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const nowMs = appClockMs(h.reads.now);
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
        baselineRows(h.queries.baseline),
      );
      // apps/web's isPending: a read still waiting on a connecting machine keeps the list loading.
      const loading =
        AsyncResult.isWaiting(listResult) ||
        AsyncResult.isInitial(listResult) ||
        data.waiting.length > 0;
      const queryError = AsyncResult.isFailure(listResult)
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
      const hostEntries = pullRequestHostEntries(data, h.props.expectedHosts ?? [], search.host);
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
      const environments = h.props.environments ?? [];
      const filterCount = activeFilterCount(search, environments.length > 1);
      const environmentLabels = new Map(
        environments.map((environment) => [environment.environmentId, environment.label]),
      );
      const primaryLabel = environments.find((environment) => environment.primary)?.label ?? null;
      // A list across environments names the one each row came from.
      const environmentLabelOf = (entry: SourceControlApi.ListedPullRequest) =>
        environmentLabels.get(entry.environmentId) ?? primaryLabel;
      // apps/web's listError: the first machine whose read failed, named by its label.
      const failedRead = (failed: SourceControlApi.ListReadFailure) =>
        `${environmentLabels.get(failed.environmentId) || m(msg("Environment"))}: ${
          failed.message ??
          (failed.phase === "offline"
            ? m(msg`Environment ${{ environmentId: failed.environmentId }} is offline.`)
            : failed.phase === "blocked"
              ? m(msg`Environment ${{ environmentId: failed.environmentId }} is blocked.`)
              : m(msg`Environment ${{ environmentId: failed.environmentId }} is not connected.`))
        }`;
      const listError = queryError ?? (data.failed === null ? null : failedRead(data.failed));
      // apps/web: a host that needs its credentials links to them.
      const openSettings = (size: "xs" | "sm") =>
        queryError === null && data.failed?.opensSettings === true
          ? LinkButton(h, {
              size,
              variant: "outline",
              href: AppRoute.print(
                AppRoute.SettingsSection({
                  params: { section: "source-control" },
                  search: { machine: data.failed.environmentId },
                }),
              ),
            }).children(m(msg("Open settings")))
          : null;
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
      const shownMenu = shownMenuFilters(search);
      // apps/web's pullRequestAuthorChoices / pullRequestLabelChoices: the loaded rows' values
      // that match what was typed in the submenu, then the hosts' answers not among them.
      const hosted = hostedOptions(h.queries.options);
      const optionMatcher = (group: string) =>
        filterQueryMatcher(model.optionSearch.group === group ? model.optionSearch.typed : "");
      const authorMatches = optionMatcher("author");
      const labelMatches = optionMatcher("labels");
      const author = shownMenu.author;
      const authorKey = author?.toLowerCase();
      const pickedAuthor = facets.authors.find((facet) => facet.login.toLowerCase() === authorKey);
      const matchedAuthors = [
        ...facets.authors.filter(
          (facet) => facet.login.toLowerCase() !== authorKey && authorMatches(facet.login),
        ),
        ...hosted.authors
          .filter(
            (actor) =>
              actor.login.toLowerCase() !== authorKey &&
              !facets.authors.some(
                (facet) => facet.login.toLowerCase() === actor.login.toLowerCase(),
              ),
          )
          .map((actor) => ({ login: actor.login, avatarUrl: actor.avatarUrl, mergedCount: 0 })),
      ];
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
        ...matchedAuthors,
      ].slice(0, 30);
      const pickedLabels = search.labels ?? [];
      const isPicked = (name: string) =>
        pickedLabels.some((picked) => picked.toLowerCase() === name.toLowerCase());
      const matchedLabels = [
        ...facets.labels.filter((facet) => !isPicked(facet.name) && labelMatches(facet.name)),
        ...hosted.labels
          .filter(
            (label) =>
              !isPicked(label.name) &&
              !facets.labels.some((facet) => facet.name.toLowerCase() === label.name.toLowerCase()),
          )
          .map((label) => ({ name: label.name, color: label.color, count: 0 })),
      ];
      const labelOptions = [
        ...pickedLabels.map(
          (name) =>
            facets.labels.find((facet) => facet.name.toLowerCase() === name.toLowerCase()) ?? {
              name,
              color: null,
              count: 0,
            },
        ),
        ...matchedLabels,
      ];
      const optionSearchOf = (group: "author" | "labels", matched: number) => ({
        query: model.optionSearch.group === group ? model.optionSearch.typed : "",
        placeholder: group === "author" ? m(msg("Search authors")) : m(msg("Search labels")),
        busy: hosted.busy,
        empty:
          matched > 0 || hosted.busy
            ? null
            : hosted.failed
              ? group === "author"
                ? m(msg("Couldn't search authors on the host"))
                : m(msg("Couldn't search labels on the host"))
              : group === "author"
                ? m(msg("No authors found"))
                : m(msg("No labels found")),
      });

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
          search: optionSearchOf("author", matchedAuthors.length),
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
          search: optionSearchOf("labels", matchedLabels.length),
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
          value: shownMenu.draft,
          options: [
            { value: "all", label: all, icon: Layers },
            { value: "only", label: m(msg("Drafts only")), icon: GitPullRequestDraft },
            { value: "hide", label: m(msg("Hide drafts")), icon: EyeOff },
          ],
        },
        {
          id: "review",
          label: m(msg({ context: "pull request filter" })`Review`),
          value: shownMenu.review,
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
          value: shownMenu.checks,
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

      const views = viewSelection({ props: h.props, model });
      const actionsOf = hostActionsOf(data.providers);
      const swept = new Set(
        model.sweep === null
          ? []
          : sweptCloseRows({ groups, data }, model.sweep, model.rowActions).map(pullRequestRefKey),
      );
      const quickActionGroup = (entry: SourceControlApi.ListedPullRequest, key: string) => {
        const actions = quickActions(entry, actionsOf(entry));
        const running = model.rowActions[key] !== undefined;
        const sweeping = swept.has(key);
        if (actions.length === 0 || !(model.speedMode || running || sweeping)) return null;
        const busy = running || sweeping;
        const term = changeRequestTerm(entry.provider);
        return h.div
          .class("flex shrink-0 items-center gap-1 pr-3")
          .attr("role", "group")
          .attr(
            "aria-label",
            m(
              msg`Quick actions for ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })} #${{ number: entry.number }}`,
            ),
          )
          .children(
            actions.map((action) => {
              // A stacked Merge stays hoverable, unlike a disabled button, so its tooltip shows.
              const stackTooltip =
                action === "merge" && entry.stack !== undefined
                  ? m(
                      msg`Open this ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })} to merge its stack`,
                    )
                  : undefined;
              return Tooltip.Trigger(h, {
                key: `quick:${key}:${action}`,
                label:
                  stackTooltip ??
                  (action === "close"
                    ? m(msg("Close immediately, or drag across rows to close several"))
                    : m(QUICK_ACTION_IMMEDIATE[action])),
                render: (trigger) =>
                  trigger(
                    Button(h, {
                      variant: action === "close" ? "destructive-outline" : "outline",
                      size: "xs",
                      disabled: busy || stackTooltip !== undefined,
                      focusableWhenDisabled: !busy && stackTooltip !== undefined,
                      onPress: PullRequestsMessage.PressedQuickAction({
                        reference: entryRef(entry),
                        action,
                        provider: entry.provider,
                      }),
                    }),
                  )
                    .attr("aria-description", stackTooltip)
                    .attr("aria-label", m(quickActionNumbered(action, entry.number)))
                    .on("pointerdown", ({ button, shift, meta, ctrl, alt }) =>
                      action === "close" && button === 0 && shift && !meta && !ctrl && !alt
                        ? PullRequestsMessage.StartedCloseSweep({ key })
                        : undefined,
                    )
                    .children(
                      busy
                        ? Spinner(h, { size: 12, resolve: m })
                        : PullRequestStateGlyph(
                            h,
                            {
                              state:
                                action === "close"
                                  ? "closed"
                                  : action === "merge"
                                    ? "merged"
                                    : "open",
                              isDraft: false,
                            },
                            m,
                            12,
                          ),
                      m(QUICK_ACTION_LABEL[action]),
                    ),
              });
            }),
          );
      };

      // apps/web's metaStatus: what the pull request waits on, right of the second line.
      const rowStatusAndTime = (entry: SourceControlApi.ListedPullRequest) => {
        const time = h.span
          .class("shrink-0 whitespace-nowrap tabular-nums")
          .children(formatRelativeTimeLabel(entry.updatedAt, m, nowMs));
        const status = PullRequestRowStatus(h, entry, m, (checksState, label) =>
          h.span
            .attr("data-pull-request-row-status", "")
            .class("flex min-w-0")
            .children(
              ChecksPopover(h, {
                key: `checks:${pullRequestRefKey(entry)}`,
                checksState,
                reference: entryRef(entry),
                label,
              }),
            ),
        );
        return status === null
          ? time.class("ml-auto")
          : h.span
              .class(
                "ml-auto flex min-w-0 max-w-3/5 shrink-0 items-center gap-2 pl-2 @max-md/pr-list:ml-0 @max-md/pr-list:max-w-none @max-md/pr-list:basis-full @max-md/pr-list:justify-between @max-md/pr-list:pl-0",
              )
              .children(status, time);
      };

      const row = (entry: SourceControlApi.ListedPullRequest) => {
        const key = pullRequestRefKey(entry);
        const isSelected = key === selectedKey;
        const environmentLabel = environments.length > 1 ? environmentLabelOf(entry) : null;
        return h.div
          .class(
            "flex items-center rounded-md",
            isSelected
              ? "bg-accent forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
              : "hover:bg-accent/60",
          )
          .on("pointerenter", () =>
            model.sweep === null ? undefined : PullRequestsMessage.SweptToRow({ key }),
          )
          .children(
            PlainButton(h, {
              onPress: PullRequestsMessage.SelectedPullRequest({ reference: entryRef(entry) }),
            })
              .attr("aria-current", isSelected ? "true" : undefined)
              .attr("aria-label", `#${entry.number} ${entry.title}`)
              .class(
                "group/pr-row flex w-full min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-3 py-2.5 pr-1 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
              )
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
                  // apps/web's page rows: the title first, the number after it; a narrow list
                  // gives the title its own line or two.
                  h.span
                    .class(
                      "flex min-w-0 items-center gap-1.5 @max-md/pr-list:flex-wrap @max-md/pr-list:gap-y-1",
                    )
                    .children(
                      h.span
                        .attr("dir", textDirection(entry.title))
                        .class(
                          "min-w-0 truncate text-sm @max-md/pr-list:w-full @max-md/pr-list:line-clamp-2 @max-md/pr-list:whitespace-normal @max-md/pr-list:wrap-anywhere",
                        )
                        .children(entry.title),
                      h.span
                        .class("shrink-0 font-mono text-xs tabular-nums text-muted-foreground")
                        .on(
                          "contextmenu",
                          ({ x, y }) =>
                            PullRequestsMessage.OpenedRowMenu({
                              key,
                              x,
                              y,
                              provider: entry.provider,
                            }),
                          { preventDefault: true },
                        )
                        .children(`#${entry.number}`),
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
                          DiffStat(h, m, entry, "shrink-0 font-mono"),
                        ),
                    ),
                  h.span
                    .class(
                      `@container/pr-row-meta container-unskipped flex min-w-0 items-center gap-1.5 overflow-hidden ${TEXT_2XS} text-muted-foreground`,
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
                        ? h.span
                            .attr("dir", "auto")
                            .class("min-w-0 max-w-32 truncate")
                            .children(environmentLabel)
                        : null,
                      RowLabels(h, entry.labels),
                      rowStatusAndTime(entry),
                    ),
                ),
              ),
            quickActionGroup(entry, key),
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
            gap: index === 0 && header.length === 0 ? lead : "",
            // apps/web separates a group's rows with a rule.
            separated: index > 0,
            entry,
          })),
        ];
      });

      const typedQuery = (search.q ?? "").trim();
      const shownQuery = typedQuery.length > 48 ? `${typedQuery.slice(0, 48)}…` : typedQuery;
      const searching = typedQuery.length > 0 && (loading || !answered);
      const topbarSearchExpanded = model.topbarSearchOpen || (search.q ?? "").length > 0;
      const canLoadMore = data.truncated && more !== null && more._tag !== "End";
      const loadingMore = more?._tag === "Loading";
      const loadMoreButton = canLoadMore
        ? Button(h, {
            size: "sm",
            variant: "outline",
            disabled: loadingMore,
            onPress: PullRequestsMessage.PressedLoadMore(),
          }).children(loadingMore ? m(msg("Loading...")) : m(msg("Load more pull requests")))
        : null;
      const checkAgain = Button(h, {
        size: "sm",
        variant: "outline",
        disabled: loading,
        onPress: PullRequestsMessage.PressedRefresh(),
      }).children(
        LucideIcon(h, RefreshCw, { size: 14 }),
        loading ? m(msg("Checking...")) : m(msg("Check again")),
      );

      // A host that refused the list or the search is not one that found nothing.
      const projectError = data.errors[0];
      const otherErrorCount = data.errors.length - 1;
      const errorDetail =
        projectError === undefined || otherErrorCount === 0
          ? projectError
          : m(
              msg`${{ error: projectError }} ${plural(
                { count: otherErrorCount },
                {
                  one: part`${{ count: otherErrorCount }} more project could not be searched.`,
                  other: part`${{ count: otherErrorCount }} more projects could not be searched.`,
                },
              )}`,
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
                title:
                  projectError === undefined
                    ? m(msg`Nothing matches “${{ query: shownQuery }}”`)
                    : m(msg`Could not finish searching for “${{ query: shownQuery }}”`),
                description:
                  errorDetail === undefined
                    ? canLoadMore
                      ? m(
                          msg(
                            "Nothing loaded so far matches it. Load more pull requests to search older ones, or try fewer words.",
                          ),
                        )
                      : m(
                          msg(
                            "The hosts were searched for it. Try fewer words, or search by number, author or branch.",
                          ),
                        )
                    : errorDetail,
                children: [
                  h.div.class("flex flex-wrap justify-center gap-2").children(
                    Button(h, {
                      size: "sm",
                      variant: "outline",
                      onPress: PullRequestsMessage.UpdatedQuery({ query: "" }),
                    }).children(LucideIcon(h, Search, { size: 14 }), m(msg("Clear search"))),
                    loadMoreButton,
                    checkAgain,
                  ),
                ],
              })
            : Empty(h, {
                title:
                  projectError !== undefined
                    ? m(msg("Could not load pull requests"))
                    : filtered
                      ? m(msg("Nothing under these filters"))
                      : m(msg("No pull requests")),
                description:
                  errorDetail ??
                  (filtered
                    ? m(msg("Widen the state, involvement or project filter to see more."))
                    : m(msg("Pull requests from every project in this workspace appear here."))),
                children: [
                  h.div
                    .class("flex flex-wrap justify-center gap-2")
                    .children(loadMoreButton, checkAgain),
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
            ? listError !== null
              ? Empty(h, {
                  icon: LucideIcon(h, GitPullRequestArrow, { size: 18 }),
                  title: m(msg("Could not load pull requests")),
                  description: listError,
                  children: [
                    openSettings("sm"),
                    Button(h, {
                      size: "sm",
                      variant: "outline",
                      disabled: loading,
                      onPress: PullRequestsMessage.PressedRetryList(),
                    }).children(LucideIcon(h, RefreshCw, { size: 14 }), m(msg("Retry"))),
                  ],
                })
              : emptyState()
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
                            item.kind === "header"
                              ? groupHeader(item.group)
                              : item.separated
                                ? [Separator(h), row(item.entry)]
                                : row(item.entry),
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
                        h.div.class("flex shrink-0 items-center gap-2").children(
                          openSettings("xs"),
                          Button(h, {
                            size: "xs",
                            variant: "outline",
                            onPress: PullRequestsMessage.PressedRetryList(),
                          }).children(m(msg("Retry"))),
                        ),
                      )
                  : null,
                listFooter,
              ];

      return h.section
        .class("flex min-h-0 flex-1 overflow-hidden bg-background text-foreground")
        .on("pointermove", ({ shift }) =>
          model.speedMode && !shift
            ? PullRequestsMessage.ChangedSpeedMode({ on: false })
            : undefined,
        )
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
                  model.condensed
                    ? CondensedScope(h, {
                        searchExpanded: topbarSearchExpanded,
                        state: filterGroups.find((group) => group.id === "state"),
                        involvement: filterGroups.find((group) => group.id === "involvement"),
                        hostOptions,
                        host: search.host ?? ALL,
                        menu: model.menu,
                        m,
                      })
                    : h.nav
                        .attr("aria-label", m(msg("Pull requests breadcrumb")))
                        .class("min-w-0")
                        .children(
                          h.ol
                            .class(
                              "m-0 flex min-w-0 list-none items-center gap-2 p-0 text-sm sm:gap-3",
                            )
                            .children(
                              h.li
                                .attr("aria-current", "page")
                                .class("flex min-w-0 items-center font-medium text-foreground")
                                .children(h.h1.class("truncate").children(m(msg("Pull requests")))),
                            ),
                        ),
                  h.div.class("min-w-0 flex-1"),
                  model.condensed
                    ? h.div.class("flex shrink items-center gap-1.5").children(
                        topbarSearchExpanded
                          ? h.div
                              .class("w-56 min-w-24 shrink")
                              .on("focusout", () =>
                                (search.q ?? "").length === 0
                                  ? PullRequestsMessage.LeftTopbarSearch()
                                  : undefined,
                              )
                              .children(
                                SearchInput(h, {
                                  label: m(msg("Search pull requests")),
                                  placeholder: m(msg("Search pull requests, or label:bug")),
                                  value: search.q ?? "",
                                  busy: searching,
                                  clearOnEscape: true,
                                  autoFocus: model.topbarSearchOpen,
                                  resolve: m,
                                  onUpdate: (query) => PullRequestsMessage.UpdatedQuery({ query }),
                                  onPaste: (query) => PullRequestsMessage.PastedQuery({ query }),
                                  onEnter: PullRequestsMessage.PressedSearchEnter(),
                                  height: "toolbar",
                                }),
                              )
                          : Button(h, {
                              size: "icon-sm",
                              variant: "ghost",
                              onPress: PullRequestsMessage.PressedTopbarSearch(),
                            })
                              .attr("aria-label", m(msg("Search pull requests")))
                              .children(LucideIcon(h, Search, { size: 16 })),
                        Button(h, {
                          size: "icon-sm",
                          variant: "ghost",
                          disabled: loading,
                          onPress: PullRequestsMessage.PressedRefresh(),
                        })
                          .attr("aria-label", m(msg("Refresh pull requests")))
                          .children(LucideIcon(h, RefreshCw, { size: 16 })),
                      )
                    : null,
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
                  model.sweep !== null &&
                    h.div
                      .key("sweep-sides")
                      .class("hidden")
                      .onMount(
                        TrackSweepSides({}).pipe(
                          Mount.map((outside) =>
                            PullRequestsMessage.MovedCloseSweepSideways({ outside }),
                          ),
                        ),
                      ),
                  h.div
                    .class(
                      "mx-auto flex min-h-full w-full max-w-6xl flex-col gap-4 px-5 pt-6 pb-12 sm:px-6",
                    )
                    .children(
                      h.div.class("flex flex-wrap items-center gap-2").children(
                        h.div
                          .class(
                            "min-w-0 basis-full @lg/pr-list:min-w-48 @lg/pr-list:basis-0 @lg/pr-list:flex-1",
                          )
                          .children(
                            SearchInput(h, {
                              label: m(msg("Search pull requests")),
                              placeholder: m(msg("Search pull requests, or label:bug")),
                              value: search.q ?? "",
                              busy: searching,
                              clearOnEscape: true,
                              resolve: m,
                              onUpdate: (query) => PullRequestsMessage.UpdatedQuery({ query }),
                              onPaste: (query) => PullRequestsMessage.PastedQuery({ query }),
                              onEnter: PullRequestsMessage.PressedSearchEnter(),
                              inputRef: PullRequestSearchInput,
                              height: "toolbar",
                            }),
                          ),
                        // The controls wrap as one group, so the search keeps its width.
                        h.div.class("flex flex-wrap items-center gap-2").children(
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
                            onQuery: (group, query) =>
                              PullRequestsMessage.UpdatedOptionQuery({ group, query }),
                            m,
                          }),
                          SavedViewsMenu(h, {
                            key: "pr-views",
                            state: model.menu,
                            views: model.savedViews,
                            selectedId: views.selected?.id ?? null,
                            modified: views.modified,
                            list: "pullRequest",
                            onOpen: PullRequestsMessage.RequestedOpenMenu({ menu: "views" }),
                            onClose: PullRequestsMessage.RequestedCloseMenu(),
                            onPick: (id) => PullRequestsMessage.PickedSavedView({ id }),
                            onStartNaming: PullRequestsMessage.PressedSaveView(),
                            onUpdate: PullRequestsMessage.PressedUpdateView(),
                            onRename: PullRequestsMessage.PressedRenameView(),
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
                          // Kept while condensed, hidden, so the controls never reflow.
                          h.div.class("flex", model.condensed ? "invisible" : "").children(
                            Button(h, {
                              variant: "outline",
                              size: "icon",
                              disabled: loading,
                              onPress: PullRequestsMessage.PressedRefresh(),
                            })
                              .attr("aria-label", m(msg("Refresh pull requests")))
                              .children(LucideIcon(h, RefreshCw, { size: 16 })),
                          ),
                        ),
                      ),
                      h.div
                        .attr("aria-hidden", "true")
                        .class("-mt-4 h-px w-full")
                        .onMount(
                          ObserveInView({}).pipe(
                            Mount.map((inView: boolean) =>
                              PullRequestsMessage.ChangedToolbarInView({ inView }),
                            ),
                          ),
                        ),
                      model.notice
                        ? Alert(h, { variant: "success", size: "sm" }).children(model.notice)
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
                onMeasured: (room) => PullRequestsMessage.MeasuredPanel({ room }),
                m,
                children: [
                  PanelTabStrip(h, {
                    tabs: [
                      {
                        id: pullRequestRefKey(selected),
                        title: `#${selected.number}`,
                        icon:
                          selectedEntry === undefined
                            ? LucideIcon(h, GitPullRequestArrow, { size: 12 })
                            : PullRequestStateGlyph(h, selectedEntry, m, 12),
                      },
                    ],
                    activeId: pullRequestRefKey(selected),
                    maximized: model.panelMaximized,
                    onClose: () => PullRequestsMessage.ClosedPanelTab(),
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
                        ...(model.panelReveal?.key === pullRequestRefKey(selected)
                          ? {
                              revealRequest: {
                                seq: model.panelReveal.seq,
                                url: model.panelReveal.url,
                              },
                            }
                          : {}),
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
                                  ...(event.observed === undefined
                                    ? {}
                                    : { observed: event.observed }),
                                  ...(event.unreportedCheck === undefined
                                    ? {}
                                    : { unreportedCheck: event.unreportedCheck }),
                                });
                        }
                      },
                    }),
                  ),
                ],
              }),
          model.viewEditor !== null
            ? SaveViewDialog(h, {
                list: "pullRequest",
                editor: model.viewEditor,
                views: model.savedViews,
                placeholder: SAVED_VIEW_PLACEHOLDER,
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
                items: rowMenuItems(model.rowMenu.provider, m),
                onPick: (value) => PullRequestsMessage.PickedRowMenuItem({ value }),
                onClose: () => PullRequestsMessage.DismissedRowMenu(),
              })
            : null,
        );
    },
  })
  .pipe(
    Component.provide(GetPullRequestStats.layer),
    Component.provide(GetPullRequestFilterOptions.layer),
    Component.provide(RememberClosedViews.layer),
    Component.provide(RefreshPullRequests.layer),
    Component.provide(ReloadPullRequestList.layer),
    Component.provide(RetryPullRequestList.layer),
    Component.provide(CopyToClipboard.layer),
    Component.provide(PrefetchPullRequest.layer),
    Component.provide(RunQuickAction.layer),
    Component.provide(ResolvePullRequestLink.layer),
    Component.provide(CloseBatch.layer),
  );
