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
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Router from "effect/ui/Router";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import { textDirection } from "@t3tools/shared/textDirection";
import { closedViewKey, RememberClosedViews } from "./panel/closedViews.ts";
import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import { projectKey } from "@t3tools/client-runtime/state/entities";
import { issueTrackerDetailText } from "@t3tools/client-runtime/state/issue-trackers";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type IssueTrackerSummary } from "@t3tools/contracts/issue";
import { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";
import {
  ArrowDownUp,
  AtSign,
  CalendarArrowDown,
  CircleCheck,
  CircleDot,
  Clock,
  FolderGit2,
  Layers,
  MessageSquare,
  PenLine,
  Plug2,
  RefreshCw,
  Tag,
  User,
  UserCheck,
  Users,
} from "lucide";

import { I18n } from "../i18n/I18n.ts";
import { localeOf, messagesFor } from "../i18n/messages.ts";

import { storedJson } from "../lib/storage.ts";
import { ProjectItem, projectRefOf } from "../model.ts";
import { LiveServerConfig } from "../queries/LiveServerConfig.ts";
import * as SourceControlApi from "../services/SourceControlApi.ts";
import {
  Alert,
  Button,
  Empty,
  LucideIcon,
  PlainButton,
  SearchInput,
  Separator,
  VirtualList,
} from "../ui/index.ts";
import { IssueDetailPanel, PaletteLinkedThreads } from "./issue/IssueDetailPanel.ts";
import {
  activeFilterCount,
  assigneeSearchQuery,
  CLEAR_FILTERS,
  entryRef,
  listArgsOf,
  listDataOf,
  GetIssueCandidates,
  issueFilterChoices,
  ListIssues,
  pickFilter,
  RefreshIssues,
  SearchIssueAssignees,
  selectedOf,
  selectPatch,
  visibleIssues,
  type IssueSearchPatch,
  type ListPage,
} from "./issue/issueList.ts";
import { IssueRefArgs, issueRefKey } from "./issue/issueRef.ts";
import { labelColor } from "./pullRequest/pullRequestList.ts";
import {
  IssueListPreferences,
  issueListPreferencesStore,
  issuePreferencesKey,
  issueSearchPatchOfPreferences,
  preferencesOfIssueSearch,
} from "./issue/issueListPreferences.ts";
import { savedViewNameError } from "@t3tools/client-runtime/saved-views";
import { IssuesRoutes, type IssuesRoute, type IssuesSearch } from "./issue/issuesRoute.ts";
import {
  ChoiceMenu,
  FiltersMenu,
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
  listPanelShortcuts,
} from "./pullRequest/listShared.ts";
import { publishPagePanelOpen } from "./threadShortcutContext.ts";
import {
  ActorAvatar,
  ActorLabel,
  CopyToClipboard,
  IssueStateGlyph,
  ListGhost,
  listNavigationStep,
  MUTED,
  HostMark,
  providerPresentation,
  RowLabels,
  TEXT_2XS,
} from "./pullRequest/presentation.ts";
import { AppClock, appClockMs } from "../lib/appClock.ts";

const SavedView = savedViewSchema(IssueListPreferences);
type SavedView = typeof SavedView.Type;
/** apps/web's ISSUE_SAVED_VIEWS: the same key and shape, so both apps list the same views. */
const savedViewsStore = storedJson("t3.issues.savedViews", Schema.Array(SavedView));
const panelWidthStore = storedJson("t3code:issue-panel-width", StoredPanelWidth);
const persistViews = (views: ReadonlyArray<SavedView>) => savedViewsStore.save(views);

export const IssuesProps = Schema.Struct({
  theme: Schema.Literals(["dark", "light"]),
  projects: Schema.optional(Schema.Array(ProjectItem)),
  /** Several environments are connected, so project names carry theirs. */
  labelEnvironments: Schema.optional(Schema.Boolean),
  /** The connected environments, whose trackers the list reads. */
  connected: Schema.optional(Schema.Array(EnvironmentId)),
  /** The page's route; its search holds the filters and the open issue. */
  route: Schema.optional(IssuesRoutes),
  /** The shell's pending find, by `seq`: the page focuses its search and emits `HandledFindRequest`. */
  findRequest: Schema.optional(Schema.NullOr(Schema.Number)),
  /** The primary server's keymap, for the right-panel keys this page owns. */
  keybindings: Schema.optional(ResolvedKeybindingsConfig),
});
export type IssuesProps = typeof IssuesProps.Type;

const DetailOverride = Schema.Struct({
  stateName: Schema.String,
  stateCategory: Schema.Literals(["open", "closed"]),
  title: Schema.String,
  commentCount: Schema.Number,
  url: Schema.NullOr(Schema.String),
});

export const IssuesModel = Schema.Struct({
  /** The search while no route is passed in, as in tests and embeddings without a Router. */
  localRoute: IssuesRoutes,
  menu: ListMenuState,
  /** apps/web's panel tabs: each issue opened here, in order; the search names the active one. */
  tabs: Schema.Array(IssueRefArgs),
  /** What was typed in the Labels or Assignee submenu's search field. */
  optionSearch: Schema.Struct({ group: Schema.String, typed: Schema.String }),
  /** apps/web's right panel: hiding it keeps the picked issue for the toggle to reopen. */
  panelOpen: Schema.Boolean,
  /** The latest Cmd+Shift+C for the issue in the right panel, which copies its link. */
  copyRequest: Schema.NullOr(Schema.Struct({ seq: Schema.Number, issueKey: Schema.String })),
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
  activeViewId: Schema.String,
  viewEditor: Schema.NullOr(ViewEditor),
  rowMenu: Schema.NullOr(Schema.Struct({ key: Schema.String, x: Schema.Number, y: Schema.Number })),
  notice: Schema.NullOr(Schema.String),
});
export type IssuesModel = typeof IssuesModel.Type;

export const IssuesMessage = UiSchema.TaggedEnum({
  PressedListKey: { key: Schema.String },
  OpenedRowMenu: { key: Schema.String, x: Schema.Number, y: Schema.Number },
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
  PickedFilter: { group: Schema.String, value: Schema.String },
  RequestedOpenMenu: { menu: Schema.Literals(["filters", "views", "sort", "host"]) },
  RequestedCloseMenu: {},
  OpenedFilterSubmenu: { id: Schema.String },
  UpdatedOptionQuery: { group: Schema.String, query: Schema.String },
  ClosedFilterSubmenu: {},
  PressedClearFilters: {},
  PressedShowAllProjects: {},
  UpdatedQuery: { query: Schema.String },
  ReceivedFindRequest: { seq: Schema.Number },
  CompletedWaitBeforeSearch: { query: Schema.String },
  PressedRefresh: {},
  PressedLoadMore: {},
  SelectedIssue: { reference: IssueRefArgs },
  ToggledPanelMaximized: {},
  ResizedPanel: { width: Schema.Number },
  MeasuredPanel: { room: PanelRoom },
  ClosedPanelTab: {},
  PressedPanelTab: { key: Schema.String },
  ClosedIssueTab: { key: Schema.String },
  MovedIssueTab: { key: Schema.String, toIndex: Schema.Number },
  ToggledRightPanel: {},
  PressedCopyReference: {},
  RequestedOpenCommandPaletteFromDetail: {
    query: Schema.String,
    linkedThreads: PaletteLinkedThreads,
  },
  ChangedIssueDetail: {
    reference: IssueRefArgs,
    stateName: Schema.String,
    stateCategory: Schema.Literals(["open", "closed"]),
    title: Schema.String,
    commentCount: Schema.Number,
    url: Schema.NullOr(Schema.String),
  },
  RequestedOpenThreadFromDetail: { thread: ScopedThreadRef },
  /** The link the right panel copies changed, keyed into a subscription that reports it. */
  ResolvedPanelCopy: { url: Schema.NullOr(Schema.String) },
});
export type IssuesMessage = typeof IssuesMessage.Type;

export const IssuesEvents = UiSchema.TaggedEnum({
  RequestedLaunchThread: {
    project: ScopedProjectRef,
    prompt: Schema.String,
  },
  RequestedOpenThread: { thread: ScopedThreadRef },
  /** The page focused its search for `findRequest`. */
  HandledFindRequest: { seq: Schema.Number },
  RequestedOpenCommandPalette: { query: Schema.String, linkedThreads: PaletteLinkedThreads },
  /** The right panel's issue link, which the palette's copy row copies; null while none. */
  ChangedPanelCopy: { url: Schema.NullOr(Schema.String) },
});
export type IssuesEvents = typeof IssuesEvents.Type;

const ALL = "all";
const CLOSED_MENU = { open: null, submenu: null };

/** apps/web's SEARCH_DEBOUNCE_MS: the typed query filters the rows at once, the hosts after. */
const WaitBeforeSearch = Command.make(
  "WaitBeforeSearch",
  { args: { query: Schema.String }, mode: "switch" },
  () => Effect.sleep("250 millis"),
);

const ROW_MENU_ITEMS = [
  { value: "open", label: msg("Open on host") },
  { value: "thread", label: msg("Start thread") },
  { value: "copy-link", label: msg("Copy link"), separatorBefore: true },
  { value: "copy-key", label: msg("Copy issue key") },
] as const;

type Current = { readonly props: IssuesProps; readonly model: IssuesModel };

/**
 * apps/web's hostOptionsFor: one option per host (a configured tracker wins), a remembered host no
 * project is on any more kept so the filter can be taken off, and an unavailable one disabled.
 */
function trackerHostOptions(
  trackers: ReadonlyArray<IssueTrackerSummary>,
  chosen: string | undefined,
  m: M,
) {
  const hosts = new Map<string, IssueTrackerSummary>();
  for (const tracker of trackers.toSorted((a, b) =>
    `${a.tracker}:${a.host}`.localeCompare(`${b.tracker}:${b.host}`),
  )) {
    const existing = hosts.get(tracker.host);
    if (existing === undefined || (!existing.configured && tracker.configured))
      hosts.set(tracker.host, tracker);
  }
  return [
    ...(chosen !== undefined && !hosts.has(chosen)
      ? [{ value: chosen, label: chosen, icon: Plug2 }]
      : []),
    ...[...hosts.values()].map((tracker) => {
      const provider = providerPresentation(tracker.tracker);
      return {
        value: tracker.host,
        label:
          hosts.size > 1 && provider.name === tracker.host
            ? tracker.host
            : `${provider.name} (${tracker.host})`,
        icon: provider.icon,
        ...(tracker.configured
          ? {}
          : {
              unavailable:
                tracker.detail === null
                  ? m(msg("Unavailable"))
                  : issueTrackerDetailText(tracker.detail, m),
            }),
      };
    }),
  ];
}

const routeOf = ($: Current): IssuesRoute => $.props.route ?? $.model.localRoute;

/** The panel's tabs: those opened here, then the one the address names if it isn't among them. */
const openTabs = ($: Current): ReadonlyArray<IssueRefArgs> =>
  withTab($.model.tabs, selectedOf(routeOf($).search));

const withTab = (tabs: ReadonlyArray<IssueRefArgs>, ref: IssueRefArgs | null) =>
  ref === null || tabs.some((tab) => issueRefKey(tab) === issueRefKey(ref)) ? tabs : [...tabs, ref];

const SAVED_VIEW_PLACEHOLDER = msg("Issues Assigned to Me");

const currentPreferences = ($: Current) =>
  preferencesOfIssueSearch(routeOf($).search, $.props.projects ?? []);

/** The saved view the menu shows, and whether the list has moved away from it. */
const viewSelection = ($: Current) => {
  const current = issuePreferencesKey(currentPreferences($));
  return savedViewSelection(
    $.model.savedViews,
    $.model.activeViewId,
    (view) => issuePreferencesKey(view.preferences) === current,
  );
};

/** Writes the search through the Router when the page has a route, else into the local route. */
function navigate($: Current, patch: IssueSearchPatch) {
  const route = $.props.route;
  const search: Record<string, unknown> = { ...(route ?? $.model.localRoute).search };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete search[key];
    else search[key] = value;
  }
  const next = IssuesRoutes.make({ _tag: "Issues", params: {}, search });
  // As apps/web, the list's controls (not the picked issue) are remembered for the next visit.
  const projects = $.props.projects ?? [];
  const preferences = preferencesOfIssueSearch(next.search, projects);
  const remember =
    JSON.stringify(preferences) === JSON.stringify(currentPreferences($))
      ? []
      : [issueListPreferencesStore.save(preferences)];
  // As apps/web, the view the menu shows stays chosen, so a change away from it reads as modified.
  const activeViewId = viewSelection($).selected?.id ?? "";
  if (route !== undefined) {
    return {
      activeViewId,
      localRoute: $.model.localRoute,
      commands: [Router.patchSearch(IssuesRoutes, route, patch).pipe(Command.asNoop), ...remember],
    };
  }
  return { activeViewId, localRoute: next, commands: remember };
}

interface HeldList {
  readonly items: ReadonlyArray<SourceControlApi.ListedIssue>;
  readonly pages: ReadonlyArray<ListPage>;
}

const answers = (held: Option.Option<HeldList>, search: IssuesSearch) =>
  Option.exists(held, ({ pages }) => pages[0]?.query === listArgsOf(search).query);

function listState($: Current, held: Option.Option<HeldList>) {
  const search = routeOf($).search;
  const overrides = $.model.overrides;
  const data = Option.match(held, {
    onNone: () => listDataOf([], []),
    onSome: ({ pages, items }) =>
      listDataOf(
        pages,
        items.map((entry) => {
          const override = overrides[issueRefKey(entry)];
          return override === undefined
            ? entry
            : {
                ...entry,
                state: {
                  ...entry.state,
                  name: override.stateName,
                  category: override.stateCategory,
                },
                title: override.title,
                commentCount: override.commentCount,
              };
        }),
      ),
  });
  return { search, data, ...visibleIssues(data, search.q ?? "", answers(held, search)) };
}

/** What the right panel's issue copies: its link once the list or its read has one. */
function panelCopyUrl($: Current, held: Option.Option<HeldList>) {
  const selected = selectedOf(routeOf($).search);
  if (selected === null || !$.model.panelOpen) return null;
  const key = issueRefKey(selected);
  const listed = Option.match(held, {
    onNone: () => undefined,
    onSome: ({ items }) => items.find((entry) => issueRefKey(entry) === key),
  });
  return $.model.overrides[key]?.url ?? listed?.url ?? null;
}

function copy(text: string, label: string) {
  return CopyToClipboard.make({ text, label }).pipe(
    Command.map((result) => IssuesMessage.SucceededCopy(result)),
  );
}

const IssueSearchInput = Html.ref("IssuesSearch", "input");
const focusSearch = [
  HtmlCommand.focus(IssueSearchInput, () => Component.noop),
  HtmlCommand.select(IssueSearchInput, () => Component.noop),
] as const;

/** Remembers closed issue tabs, the last newest. */
const rememberIssueTabs = (refs: ReadonlyArray<IssueRefArgs>) =>
  RememberClosedViews.make({
    views: refs.map((ref) => ({
      _tag: "IssueTab" as const,
      ref,
      id: closedViewKey({ _tag: "IssueTab", ref }),
    })),
  });

export const IssuesView = Html.component({
  name: "IssuesView",
  props: IssuesProps,
  model: IssuesModel,
  message: IssuesMessage,
  events: IssuesEvents,
  reads: { now: AppClock, i18n: I18n },
  queries: {
    list: {
      query: ListIssues,
      args: ($) => ({
        filters: listArgsOf(
          { ...routeOf($).search, q: $.model.sentQuery },
          $.props.connected ?? [],
        ),
      }),
    },
    // apps/web reads each tracker scope's labels and people once Filters opens.
    candidates: {
      queryMany: GetIssueCandidates,
      args: ($) =>
        $.model.menu.open !== "filters"
          ? []
          : Option.match(AsyncResult.value($.queries.list), {
              onNone: () => [],
              onSome: ({ pages }) => pages.find((page) => page.scopes.length > 0)?.scopes ?? [],
            }),
      restore: false,
    },
    // apps/web asks the trackers that search people for the typed text, once typing pauses.
    peopleSearch: {
      queryMany: SearchIssueAssignees,
      debounce: "250 millis",
      args: ($) => {
        const query =
          $.model.optionSearch.group === "assignee"
            ? assigneeSearchQuery($.model.optionSearch.typed)
            : "";
        if (query.length === 0) return [];
        return $.queries.candidates.flatMap(({ args, result }) =>
          AsyncResult.isSuccess(result) && result.value.assigneeSearch === true
            ? [{ ...args, query }]
            : [],
        );
      },
      restore: false,
    },
    // apps/web's issuesSupportedAtom reads each environment's server config.
    configs: {
      queryMany: LiveServerConfig,
      args: ($) =>
        [...new Set(($.props.projects ?? []).map((project) => project.environmentId))].map(
          (environmentId) => ({ environmentId }),
        ),
      restore: false,
    },
  },
})
  .make({
    init: ($) => ({
      localRoute: IssuesRoutes.make({ _tag: "Issues", params: {}, search: {} }),
      menu: CLOSED_MENU,
      tabs: [],
      optionSearch: { group: "", typed: "" },
      panelOpen: true,
      copyRequest: null,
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
    }),
    update: {
      ReceivedFindRequest: ($, { seq }) =>
        $.run(...focusSearch).emit(IssuesEvents.HandledFindRequest({ seq })),
      PressedListKey: ($, { key }) => {
        const delta = listNavigationStep(key);
        if (delta === null) return $;
        const { visible, search } = listState($, AsyncResult.value($.queries.list));
        if (visible.length === 0) return $;
        const selected = selectedOf(search);
        const selectedKey = selected === null ? null : issueRefKey(selected);
        const at = visible.findIndex((issue) => issueRefKey(issue) === selectedKey);
        const next = visible[Math.min(visible.length - 1, Math.max(0, at + delta))];
        if (next === undefined) return $;
        const { localRoute, activeViewId, commands } = navigate($, selectPatch(entryRef(next)));
        return $.evolve({
          localRoute,
          activeViewId,
          tabs: withTab(openTabs($), entryRef(next)),
          scrollRequest: (count) => count + 1,
        }).run(...commands);
      },
      OpenedRowMenu: ($, { key, x, y }) => $.evolve({ rowMenu: { key, x, y } }),
      DismissedRowMenu: ($) => $.evolve({ rowMenu: null }),
      PickedRowMenuItem: ($, { value }) => {
        const m = messagesFor($.reads.i18n.locale);
        const items = Option.match(AsyncResult.value($.queries.list), {
          onNone: () => [],
          onSome: ({ items }) => items,
        });
        const issue = items.find((e) => issueRefKey(e) === $.model.rowMenu?.key);
        const step = $.evolve({ rowMenu: null });
        if (!issue) return step;
        switch (value) {
          case "open":
            return step.run(OpenExternal.make({ url: issue.url }));
          case "thread":
            return step.emit(
              IssuesEvents.RequestedLaunchThread({
                project: { environmentId: issue.environmentId, projectId: issue.projectId },
                prompt: `Work on issue ${issue.displayKey} (${issue.title}): ${issue.url}`,
              }),
            );
          case "copy-link":
            return step.run(copy(issue.url, m(msg("Copied"))));
          case "copy-key":
            return step.run(copy(issue.displayKey, m(msg("Copied"))));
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
        const { localRoute, commands } = navigate(
          $,
          issueSearchPatchOfPreferences(view.preferences),
        );
        return $.evolve({
          localRoute,
          activeViewId: id,
          sentQuery: (view.preferences.q ?? "").trim(),
        }).run(...commands);
      },
      PressedSaveView: ($) => {
        const suggested =
          routeOf($).search.who === "assigned"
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
        const views = [...$.model.savedViews, { id, name, preferences: currentPreferences($) }];
        return $.evolve({ savedViews: views, activeViewId: id, viewEditor: null }).run(
          persistViews(views),
        );
      },
      PressedUpdateView: ($) => {
        const { selected } = viewSelection($);
        if (selected === undefined) return $;
        const preferences = currentPreferences($);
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
      PickedFilter: ($, { group, value }) => {
        const patch = pickFilter(routeOf($).search, group, value);
        // Checkbox submenus stay open for the next pick.
        const menu = group === "projects" || group === "label" ? $.model.menu : CLOSED_MENU;
        if (patch === null) return $.evolve({ menu });
        const { localRoute, activeViewId, commands } = navigate($, patch);
        return $.evolve({ localRoute, activeViewId, menu }).run(...commands);
      },
      RequestedOpenMenu: ($, { menu }) => $.evolve({ menu: { open: menu, submenu: null } }),
      RequestedCloseMenu: ($) => $.evolve({ menu: CLOSED_MENU }),
      OpenedFilterSubmenu: ($, { id }) =>
        $.evolve({
          menu: (menu) => ({ open: menu.open, submenu: id }),
          optionSearch: { group: "", typed: "" },
        }),
      ClosedFilterSubmenu: ($) =>
        $.evolve({
          menu: (menu) => ({ open: menu.open, submenu: null }),
          optionSearch: { group: "", typed: "" },
        }),
      UpdatedOptionQuery: ($, { group, query }) =>
        $.evolve({ optionSearch: { group, typed: query } }),
      PressedClearFilters: ($) => {
        const { localRoute, activeViewId, commands } = navigate($, CLEAR_FILTERS);
        return $.evolve({ localRoute, activeViewId, sentQuery: "" }).run(...commands);
      },
      PressedShowAllProjects: ($) => {
        const { localRoute, activeViewId, commands } = navigate($, { hideProjects: undefined });
        return $.evolve({ localRoute, activeViewId }).run(...commands);
      },
      UpdatedQuery: ($, { query }) => {
        const { localRoute, activeViewId, commands } = navigate($, {
          q: query.length === 0 ? undefined : query,
        });
        return $.evolve({ localRoute, activeViewId }).run(
          ...commands,
          WaitBeforeSearch.make({ query: query.trim() }).pipe(
            Command.map(() => IssuesMessage.CompletedWaitBeforeSearch({ query: query.trim() })),
          ),
        );
      },
      CompletedWaitBeforeSearch: ($, { query }) => $.evolve({ sentQuery: query }),
      PressedRefresh: ($) => $.run(RefreshIssues.make({})),
      PressedLoadMore: ($) => $.loadMore("list"),
      SelectedIssue: ($, { reference }) => {
        const { localRoute, activeViewId, commands } = navigate($, selectPatch(reference));
        return $.evolve({
          localRoute,
          activeViewId,
          panelOpen: true,
          tabs: withTab(openTabs($), reference),
        }).run(...commands);
      },
      PressedPanelTab: ($, { key }) => {
        const tab = openTabs($).find((ref) => issueRefKey(ref) === key);
        if (tab === undefined) return $;
        const { localRoute, activeViewId, commands } = navigate($, selectPatch(tab));
        return $.evolve({ localRoute, activeViewId, tabs: openTabs($) }).run(...commands);
      },
      // apps/web closes a tab; closing the shown one shows its neighbour, the last closes the panel.
      ClosedIssueTab: ($, { key }) => {
        const tabs = openTabs($);
        const at = tabs.findIndex((ref) => issueRefKey(ref) === key);
        const closing = tabs[at];
        if (closing === undefined) return $;
        // apps/web remembers the closed tab, which Reopen Closed Tab brings back.
        const remember = rememberIssueTabs([closing]);
        const rest = tabs.filter((_, index) => index !== at);
        const selected = selectedOf(routeOf($).search);
        if (selected !== null && issueRefKey(selected) !== key) {
          return $.evolve({ tabs: rest }).run(remember);
        }
        const next = rest[Math.min(at, rest.length - 1)] ?? null;
        const { localRoute, activeViewId, commands } = navigate($, selectPatch(next));
        return $.evolve({
          localRoute,
          activeViewId,
          tabs: rest,
          ...(next === null ? { panelMaximized: false } : {}),
        }).run(remember, ...commands);
      },
      MovedIssueTab: ($, { key, toIndex }) => {
        const tabs = openTabs($);
        const moving = tabs.find((ref) => issueRefKey(ref) === key);
        if (moving === undefined) return $;
        const rest = tabs.filter((ref) => issueRefKey(ref) !== key);
        return $.evolve({
          tabs: [...rest.slice(0, toIndex), moving, ...rest.slice(toIndex)],
        });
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
      // The close-panel key closes every tab, as apps/web's.
      ClosedPanelTab: ($) => {
        const { localRoute, activeViewId, commands } = navigate($, selectPatch(null));
        // apps/web remembers each closed tab, the one in front last so it reopens first.
        const tabs = openTabs($);
        const selected = selectedOf(routeOf($).search);
        const front = selected === null ? null : issueRefKey(selected);
        const ordered = [
          ...tabs.filter((ref) => issueRefKey(ref) !== front),
          ...tabs.filter((ref) => issueRefKey(ref) === front),
        ];
        return $.evolve({ localRoute, activeViewId, panelMaximized: false, tabs: [] }).run(
          ...(ordered.length === 0 ? [] : [rememberIssueTabs(ordered)]),
          ...commands,
        );
      },
      PressedCopyReference: ($) => {
        const selected = selectedOf(routeOf($).search);
        return selected === null
          ? $
          : $.evolve({
              copyRequest: {
                seq: ($.model.copyRequest?.seq ?? 0) + 1,
                issueKey: issueRefKey(selected),
              },
            });
      },
      ToggledRightPanel: ($) =>
        selectedOf(routeOf($).search) === null ? $ : $.evolve({ panelOpen: (open) => !open }),
      RequestedOpenCommandPaletteFromDetail: ($, { query, linkedThreads }) =>
        $.emit(IssuesEvents.RequestedOpenCommandPalette({ query, linkedThreads })),
      ChangedIssueDetail: ($, { reference, ...change }) =>
        $.evolve({
          overrides: (overrides) => ({ ...overrides, [issueRefKey(reference)]: change }),
        }),
      RequestedOpenThreadFromDetail: ($, { thread }) =>
        $.emit(IssuesEvents.RequestedOpenThread({ thread })),
      ResolvedPanelCopy: ($, { url }) => $.emit(IssuesEvents.ChangedPanelCopy({ url })),
    },
    subscriptions: ({ props, model, queries }) => {
      const copyUrl = panelCopyUrl({ props, model }, AsyncResult.value(queries.list));
      return [
        Subscription.make(
          `panel-copy:${copyUrl}`,
          Stream.succeed(IssuesMessage.ResolvedPanelCopy({ url: copyUrl })),
        ),
        publishPagePanelOpen(
          "Issues",
          selectedOf(routeOf({ props, model }).search) !== null && model.panelOpen,
        ),
        listPanelShortcuts({
          keybindings: props.keybindings,
          picked: selectedOf(routeOf({ props, model }).search) !== null,
          panelShows: selectedOf(routeOf({ props, model }).search) !== null && model.panelOpen,
          toggled: IssuesMessage.ToggledRightPanel(),
          closed: IssuesMessage.ClosedPanelTab(),
          copied: IssuesMessage.PressedCopyReference(),
        }),
        props.findRequest != null &&
          Subscription.make(
            `find:${props.findRequest}`,
            Stream.succeed(IssuesMessage.ReceivedFindRequest({ seq: props.findRequest })),
          ),
      ];
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const views = viewSelection({ props: h.props, model });
      const listResult = h.queries.list;
      const held = AsyncResult.value(listResult);
      const current = { props: h.props, model };
      const { search, data, needle, groups, visible } = listState(current, held);
      const showTracker = groups.filter((group) => group.tracker !== null).length > 1;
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
      const hosts = [...new Set(data.trackers.map((tracker) => tracker.host))];
      // The trackers' candidates, with the loaded rows' values while they are read.
      const candidateAnswers = h.queries.candidates.flatMap(({ result }) =>
        AsyncResult.isSuccess(result) ? [result.value] : [],
      );
      const candidatesBusy = h.queries.candidates.some(
        ({ result }) => AsyncResult.isWaiting(result) || AsyncResult.isInitial(result),
      );
      const candidatesFailed =
        h.queries.candidates.length > 0 &&
        h.queries.candidates.every(({ result }) => AsyncResult.isFailure(result));
      const uniqueBy = <A>(items: ReadonlyArray<A>, keyOf: (item: A) => string) => [
        ...new Map(items.map((item) => [keyOf(item), item])).values(),
      ];
      const knownLabels = uniqueBy(
        [
          ...candidateAnswers.flatMap((answer) =>
            answer.labels.map((label) => ({
              name: label.name,
              color: label.color ?? null,
              description: label.description ?? null,
            })),
          ),
          ...data.entries.flatMap((entry) =>
            entry.labels.map((label) => ({
              name: label.name,
              color: label.color ?? null,
              description: null,
            })),
          ),
        ],
        (label) => label.name,
      );
      const knownPeople = uniqueBy(
        [
          ...candidateAnswers.flatMap((answer) =>
            answer.assignees.map((actor) => ({ login: actor.login, name: actor.name ?? null })),
          ),
          ...data.entries.flatMap((entry) =>
            entry.assignees.map((actor) => ({ login: actor.login, name: null })),
          ),
        ],
        (actor) => actor.login,
      );
      const typedIn = (group: string) =>
        model.optionSearch.group === group ? model.optionSearch.typed : "";
      const peopleQuery = assigneeSearchQuery(typedIn("assignee"));
      const peopleSearch = h.queries.peopleSearch.filter(({ args }) => args.query === peopleQuery);
      const searchedPeople = uniqueBy(
        peopleSearch.flatMap(({ result }) =>
          AsyncResult.isSuccess(result)
            ? result.value.assignees.map((actor) => ({
                login: actor.login,
                name: actor.name ?? null,
              }))
            : [],
        ),
        (actor) => actor.login,
      );
      const peopleSearching = peopleSearch.some(
        ({ result }) => AsyncResult.isWaiting(result) || AsyncResult.isInitial(result),
      );
      const peopleSearchFailed =
        peopleSearch.length > 0 &&
        peopleSearch.every(({ result }) => AsyncResult.isFailure(result));
      const pickedLabels = search.label ?? [];
      const labelChoices = issueFilterChoices(
        knownLabels,
        pickedLabels,
        typedIn("label"),
        (label) => label.name,
        (label) => [label.name, label.description],
        (name) => ({ name, color: null, description: null }),
      );
      const peopleChoices = issueFilterChoices(
        knownPeople,
        search.assignee === undefined ? [] : [search.assignee],
        typedIn("assignee"),
        (actor) => actor.login,
        (actor) => [actor.login, actor.name],
        (login) => ({ login, name: null }),
        searchedPeople,
      );
      const peopleBusy = candidatesBusy || peopleSearching;
      const peopleTruncated = candidateAnswers.some((answer) => answer.truncated);
      const filterCount = activeFilterCount(search);
      const filtered = filterCount > 0 || needle.length > 0;
      const selected = selectedOf(search);
      const selectedKey = selected ? issueRefKey(selected) : null;
      const showPanel = selected !== null && model.panelOpen;
      const selectedEntry = data.entries.find((entry) => issueRefKey(entry) === selectedKey);
      const allProjects = h.props.projects ?? [];
      const hiddenSet = new Set(search.hideProjects ?? []);
      const everyProjectHidden =
        allProjects.length > 0 && allProjects.every((project) => hiddenSet.has(project.id));
      const scopesByGroup = new Map(
        groups.map((group) => [
          group.key,
          new Set(group.entries.map((entry) => entry.scope.toLowerCase())).size,
        ]),
      );

      const projectsByKey = new Map(
        allProjects.map((project) => [projectKey(projectRefOf(project)), project]),
      );
      const environmentLabelOf = (issue: SourceControlApi.ListedIssue) =>
        h.props.labelEnvironments === true
          ? (projectsByKey.get(
              projectKey({ environmentId: issue.environmentId, projectId: issue.projectId }),
            )?.environmentLabel ?? null)
          : null;
      const nowMs = appClockMs(h.reads.now);

      const row = (issue: SourceControlApi.ListedIssue, showScope: boolean) => {
        const key = issueRefKey(issue);
        const isSelected = key === selectedKey;
        const environmentLabel = environmentLabelOf(issue);
        return h.div
          .class(
            "flex items-center rounded-md",
            isSelected
              ? "bg-accent forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
              : "hover:bg-accent/60",
          )
          .children(
            PlainButton(h, {
              onPress: IssuesMessage.SelectedIssue({ reference: entryRef(issue) }),
            })
              .attr("aria-current", isSelected ? "true" : undefined)
              .attr("aria-label", `${issue.displayKey} ${issue.title}`)
              .class(
                "flex w-full min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-3 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
              )
              .on("contextmenu", ({ x, y }) => IssuesMessage.OpenedRowMenu({ key, x, y }), {
                preventDefault: true,
              })
              .children(
                IssueStateGlyph(h, issue.state),
                h.span.class("min-w-0 flex-1").children(
                  // apps/web's page rows: the title first, the key after it; a narrow list
                  // gives the title its own line or two.
                  h.span
                    .class(
                      "flex min-w-0 items-center gap-1.5 @max-md/issue-list:flex-wrap @max-md/issue-list:gap-y-1",
                    )
                    .children(
                      h.span
                        .attr("dir", textDirection(issue.title))
                        .class(
                          "min-w-0 truncate text-sm @max-md/issue-list:w-full @max-md/issue-list:line-clamp-2 @max-md/issue-list:whitespace-normal @max-md/issue-list:wrap-anywhere",
                        )
                        .children(issue.title),
                      h.span
                        .class("shrink-0 font-mono text-xs tabular-nums text-muted-foreground")
                        .children(issue.displayKey),
                      h.span
                        .class(`ml-auto flex shrink-0 items-center gap-1.5 ${TEXT_2XS} ${MUTED}`)
                        .children(
                          issue.assignees.length > 0
                            ? h.span
                                .class("flex items-center -space-x-1")
                                .children(
                                  issue.assignees
                                    .slice(0, 3)
                                    .map((assignee) =>
                                      ActorAvatar(h, assignee)
                                        .key(assignee.login)
                                        .class("ring-1 ring-background"),
                                    ),
                                )
                            : null,
                          issue.commentCount > 0
                            ? h.span
                                .class("inline-flex items-center gap-0.5 tabular-nums")
                                .attr(
                                  "aria-label",
                                  m(
                                    msg`${plural({ count: issue.commentCount }, { one: part`${{ formatted: issue.commentCount.toLocaleString(localeOf(m)) }} comment`, other: part`${{ formatted: issue.commentCount.toLocaleString(localeOf(m)) }} comments` })}`,
                                  ),
                                )
                                .children(
                                  LucideIcon(h, MessageSquare, { size: 12 }),
                                  issue.commentCount.toLocaleString(localeOf(m)),
                                )
                            : null,
                        ),
                    ),
                  h.span
                    .class(
                      `@container/pr-row-meta container-unskipped flex min-w-0 items-center gap-1.5 overflow-hidden ${TEXT_2XS} ${MUTED}`,
                    )
                    .children(
                      ActorLabel(h, issue.author),
                      showTracker
                        ? h.span
                            .class("inline-flex shrink-0 items-center gap-1")
                            .children(
                              HostMark(h, issue.tracker, "size-3"),
                              h.span
                                .class("sr-only")
                                .children(providerPresentation(issue.tracker).name),
                            )
                        : null,
                      showScope ? h.span.class("truncate").children(issue.scope) : null,
                      environmentLabel !== null
                        ? h.span
                            .attr("dir", "auto")
                            .class("min-w-0 max-w-32 truncate")
                            .children(environmentLabel)
                        : null,
                      // apps/web's issue rows show labels only once the row is wide enough.
                      issue.labels.length > 0
                        ? h.span
                            .class("hidden min-w-0 @xl/pr-row-meta:flex")
                            .children(RowLabels(h, issue.labels))
                        : null,
                      h.span
                        .class("ml-auto shrink-0 whitespace-nowrap tabular-nums")
                        .children(formatRelativeTimeLabel(issue.updatedAt, m, nowMs)),
                    ),
                ),
              ),
          );
      };

      const hiddenProjects = search.hideProjects ?? [];
      const filterProjects = h.props.projects ?? [];
      const filterGroups: ReadonlyArray<FilterGroup> = [
        {
          id: "state",
          label: m(msg({ context: "issue state filter" })`State`),
          value: search.status,
          options: [
            { value: "open", label: m(msg({ context: "issue state" })`Open`), icon: CircleDot },
            {
              value: "closed",
              label: m(msg({ context: "issue state" })`Closed`),
              icon: CircleCheck,
            },
            { value: "all", label: m(msg({ context: "issue filter" })`All`), icon: Layers },
          ],
        },
        {
          id: "involvement",
          label: m(msg("Involvement")),
          value: search.who,
          options: [
            { value: "all", label: m(msg({ context: "issue filter" })`Everyone`), icon: Users },
            { value: "assigned", label: m(msg("Assigned to me")), icon: UserCheck },
            { value: "authored", label: m(msg("Opened by me")), icon: PenLine },
            { value: "mentioned", label: m(msg("Mentioning me")), icon: AtSign },
          ],
        },
        ...(filterProjects.length > 0 || hiddenProjects.length > 0
          ? [
              {
                id: "projects",
                label: m(msg("Projects")),
                value: "",
                icon: FolderGit2,
                summary:
                  hiddenProjects.length === 0
                    ? m(msg("All projects"))
                    : m(
                        msg`${plural(
                          { hidden: hiddenProjects.length },
                          {
                            one: part`${{ hidden: hiddenProjects.length }} hidden`,
                            other: part`${{ hidden: hiddenProjects.length }} hidden`,
                          },
                        )}`,
                      ),
                checked: [
                  ...(hiddenProjects.length === 0 ? [ALL] : []),
                  ...filterProjects
                    .filter((project) => !hiddenProjects.includes(project.id))
                    .map((project) => project.id),
                ],
                options: [
                  { value: ALL, label: m(msg("Show all")), icon: Layers },
                  ...filterProjects.map((project) => ({
                    value: project.id,
                    label:
                      project.environmentLabel && h.props.labelEnvironments === true
                        ? `${project.title} · ${project.environmentLabel}`
                        : project.title,
                    icon: FolderGit2,
                  })),
                ],
              },
            ]
          : []),
        {
          id: "label",
          label: m(msg("Labels")),
          value: "",
          icon: Tag,
          separatorBefore: true,
          summary:
            pickedLabels.length === 0
              ? m(msg({ context: "no label filter" })`Any`)
              : pickedLabels.length === 1
                ? (pickedLabels[0] ?? "")
                : m(
                    msg`${plural({ count: pickedLabels.length }, { one: part`${{ count: pickedLabels.length }} label`, other: part`${{ count: pickedLabels.length }} labels` })}`,
                  ),
          checked: pickedLabels,
          search: {
            query: typedIn("label"),
            placeholder: m(msg("Search labels")),
            busy: candidatesBusy,
            empty:
              labelChoices.length > 0 || candidatesBusy
                ? null
                : candidatesFailed
                  ? m(msg("The labels could not be read"))
                  : m(msg("No labels found")),
          },
          options: labelChoices.map((label) => ({
            value: label.name,
            label: label.name,
            dot: labelColor(label.color),
          })),
        },
        {
          id: "assignee",
          label: m(msg("Assignee")),
          value: search.assignee ?? ALL,
          icon: User,
          summary: search.assignee ?? m(msg({ context: "no assignee filter" })`Anyone`),
          search: {
            query: typedIn("assignee"),
            placeholder: m(msg("Search people")),
            busy: peopleBusy,
            empty:
              peopleChoices.length === 0 && !peopleBusy && (candidatesFailed || peopleSearchFailed)
                ? m(msg("The people could not be read"))
                : peopleTruncated
                  ? m(msg("More people exist than are listed here."))
                  : null,
          },
          options: [
            {
              value: ALL,
              label: m(msg({ context: "no assignee filter" })`Anyone`),
              icon: Layers,
            },
            ...peopleChoices.map((actor) => ({
              value: actor.login,
              label: actor.name === null ? actor.login : `${actor.login} · ${actor.name}`,
            })),
          ],
        },
      ];

      const groupHeader = (tracker: IssueTrackerSummary) => {
        const provider = providerPresentation(tracker.tracker);
        return h.h2
          .class("flex items-center gap-1.5 px-3 text-xs font-medium text-muted-foreground")
          .children(
            HostMark(h, tracker.tracker, "size-3.5"),
            provider.name,
            provider.name.toLowerCase() !== tracker.host
              ? h.span.class("font-normal").children(`· ${tracker.host}`)
              : null,
            h.span
              .class("font-normal")
              .children(
                "· ",
                m(
                  msg`${plural({ count: tracker.projectCount }, { one: part`${{ count: tracker.projectCount }} project`, other: part`${{ count: tracker.projectCount }} projects` })}`,
                ),
              ),
          );
      };
      const note = (text: string) => h.p.class("px-3 text-sm text-muted-foreground").children(text);

      // One flat list of tracker headers, notes and rows, spaced as apps/web's gap-6 sections of gap-1 rows.
      type ListItem =
        | { readonly kind: "header"; readonly key: string; readonly tracker: IssueTrackerSummary }
        | { readonly kind: "note"; readonly key: string; readonly text: string }
        | {
            readonly kind: "row";
            readonly key: string;
            readonly issue: SourceControlApi.ListedIssue;
            readonly showScope: boolean;
            /** apps/web separates a group's rows with a rule. */
            readonly separated: boolean;
          };
      const listItems = groups.flatMap((group, groupIndex) => {
        const tracker = group.tracker;
        const items: Array<ListItem> = [];
        if (tracker !== null) items.push({ kind: "header", key: `group:${group.key}`, tracker });
        if (tracker !== null && !tracker.configured)
          items.push({
            kind: "note",
            key: `unconfigured:${group.key}`,
            text:
              tracker.detail === null
                ? m(msg("This tracker cannot be read right now."))
                : tracker.detail,
          });
        if ((tracker === null || tracker.configured) && group.entries.length === 0)
          items.push({
            kind: "note",
            key: `empty:${group.key}`,
            text:
              needle.length > 0
                ? m(msg("Nothing matches that."))
                : m(msg("No issues under these filters.")),
          });
        const showScope = (scopesByGroup.get(group.key) ?? 0) > 1;
        for (const [index, issue] of group.entries.entries())
          items.push({
            kind: "row",
            key: issueRefKey(issue),
            issue,
            showScope,
            separated: index > 0,
          });
        return items.map((item, index) => ({
          item,
          gap: index > 0 ? "pt-1" : groupIndex > 0 ? "pt-6" : "",
        }));
      });

      const loadingMore = more?._tag === "Loading";
      const configs = h.queries.configs.flatMap((entry) =>
        AsyncResult.isSuccess(entry.result) ? [entry.result.value] : [],
      );
      const issuesUnsupported =
        configs.length > 0 &&
        !configs.some((config) => config.environment.capabilities.issues === true);
      const listBody = issuesUnsupported
        ? Empty(h, {
            icon: LucideIcon(h, CircleDot, { size: 18 }),
            title: m(msg("Issues unavailable")),
            description: m(msg("Update this environment's T3 Code server to browse issues.")),
          })
        : Option.isNone(held) && loading
          ? ListGhost(h, { label: m(msg("Loading issues")) })
          : Option.isNone(held) && listError !== null
            ? Empty(h, {
                icon: LucideIcon(h, CircleDot, { size: 18 }),
                title: m(msg("Could not load issues")),
                description: listError,
                children: [
                  Button(h, {
                    size: "sm",
                    variant: "outline",
                    disabled: loading,
                    onPress: IssuesMessage.PressedRefresh(),
                  }).children(LucideIcon(h, RefreshCw, { size: 14 }), m(msg("Retry"))),
                ],
              })
            : everyProjectHidden
              ? Empty(h, {
                  icon: LucideIcon(h, CircleDot, { size: 18 }),
                  title: m(msg("Every project is hidden")),
                  children: [
                    Button(h, {
                      variant: "outline",
                      onPress: IssuesMessage.PressedShowAllProjects(),
                    }).children(m(msg("Show all projects"))),
                  ],
                })
              : data.trackers.length === 0 && data.entries.length === 0
                ? Empty(h, {
                    icon: LucideIcon(h, CircleDot, { size: 18 }),
                    title: m(msg("No trackers to read")),
                    description: m(msg("Add a project whose remote is on a supported tracker.")),
                  })
                : h.div.class("flex flex-col gap-6").children(
                    listError !== null
                      ? h.div
                          .class(
                            "flex items-center justify-between gap-3 rounded-lg border border-warning/30 bg-warning-surface px-3 py-2 text-xs",
                          )
                          .children(
                            h.span.children(
                              m(msg`${{ error: listError }} Showing the issues that loaded.`),
                            ),
                            Button(h, {
                              size: "xs",
                              variant: "outline",
                              onPress: IssuesMessage.PressedRefresh(),
                            }).children(m(msg("Retry"))),
                          )
                      : null,
                    VirtualList.Root(h, {
                      key: "rows",
                      props: {
                        keys: listItems.map(({ item }) => item.key),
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
                            const { item, gap } = listItems[index]!;
                            return VirtualList.Item(h, virtualList, { index, key: item.key })
                              .class(gap)
                              .children(
                                item.kind === "header"
                                  ? groupHeader(item.tracker)
                                  : item.kind === "note"
                                    ? note(item.text)
                                    : item.separated
                                      ? [
                                          Separator(h).class("mb-1"),
                                          row(item.issue, item.showScope),
                                        ]
                                      : row(item.issue, item.showScope),
                              );
                          }),
                        ),
                    }),
                    more !== null && more._tag !== "End"
                      ? Button(h, {
                          variant: "ghost-muted",
                          size: "sm",
                          disabled: loadingMore,
                          onPress: IssuesMessage.PressedLoadMore(),
                        })
                          .class("self-start")
                          .children(
                            loadingMore
                              ? m(msg("Loading…"))
                              : more._tag === "Failed"
                                ? m(msg("Retry"))
                                : m(msg("Load more")),
                          )
                      : null,
                  );

      return h.section
        .class("flex min-h-0 flex-1 overflow-hidden bg-background text-foreground")
        .children(
          h.div
            .class(
              "@container/issue-list flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden",
              showPanel && model.panelMaximized ? "hidden" : "",
            )
            .children(
              h.header
                .class(
                  "workspace-titlebar relative flex h-[52px] min-h-[52px] shrink-0 items-center gap-3 bg-background ps-5 pe-[13px]",
                )
                .children(
                  h.nav
                    .attr("aria-label", m(msg("Issues breadcrumb")))
                    .class("min-w-0")
                    .children(
                      h.ol
                        .class("m-0 flex min-w-0 list-none items-center gap-2 p-0 text-sm sm:gap-3")
                        .children(
                          h.li
                            .attr("aria-current", "page")
                            .class("flex min-w-0 items-center font-medium text-foreground")
                            .children(
                              h.h1
                                .class("truncate")
                                .children(
                                  m(msg({ context: "page title, list of issues" })`Issues`),
                                ),
                            ),
                        ),
                    ),
                  h.div.class("min-w-0 flex-1"),
                  showPanel
                    ? null
                    : h.span.class("order-last").children(
                        PanelToggle(h, {
                          pressed: false,
                          disabled: selected === null,
                          unavailableLabel: m(msg("Select an issue first")),
                          onToggle: IssuesMessage.ToggledRightPanel(),
                          m,
                        }),
                      ),
                ),
              h.div
                .attr("role", "listbox")
                .attr("aria-label", m(msg("Issues")))
                .attr("tabindex", "-1")
                .attr("aria-keyshortcuts", "j k ArrowDown ArrowUp")
                .class(
                  "topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto outline-none",
                )
                .on("keydown", ({ key, editable }) =>
                  !editable && listNavigationStep(key) !== null
                    ? IssuesMessage.PressedListKey({ key })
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
                          .class(
                            "min-w-0 basis-full @lg/issue-list:min-w-48 @lg/issue-list:basis-0 @lg/issue-list:flex-1",
                          )
                          .children(
                            SearchInput(h, {
                              label: m(msg("Search issues")),
                              placeholder: m(msg("Search issues")),
                              value: search.q ?? "",
                              onUpdate: (query) => IssuesMessage.UpdatedQuery({ query }),
                              inputRef: IssueSearchInput,
                              height: "toolbar",
                            }),
                          ),
                        ChoiceMenu(h, {
                          key: "issue-sort",
                          open: model.menu.open === "sort",
                          label: m(msg("Sort issues")),
                          triggerIcon: ArrowDownUp,
                          triggerLabel: m(msg({ context: "verb, button that sorts a list" })`Sort`),
                          value: search.order,
                          options: [
                            { value: "updated", label: m(msg("Recently updated")), icon: Clock },
                            {
                              value: "created",
                              label: m(msg({ context: "sort order" })`Newest`),
                              icon: CalendarArrowDown,
                            },
                          ],
                          onOpen: IssuesMessage.RequestedOpenMenu({ menu: "sort" }),
                          onClose: IssuesMessage.RequestedCloseMenu(),
                          onPick: (value) => IssuesMessage.PickedFilter({ group: "sort", value }),
                          m,
                        }),
                        FiltersMenu(h, {
                          key: "issue-filters",
                          state: model.menu,
                          count: filterCount,
                          groups: filterGroups,
                          onOpen: IssuesMessage.RequestedOpenMenu({ menu: "filters" }),
                          onClose: IssuesMessage.RequestedCloseMenu(),
                          onOpenSubmenu: (id) => IssuesMessage.OpenedFilterSubmenu({ id }),
                          onCloseSubmenu: IssuesMessage.ClosedFilterSubmenu(),
                          onPick: (group, value) => IssuesMessage.PickedFilter({ group, value }),
                          onQuery: (group, query) =>
                            IssuesMessage.UpdatedOptionQuery({ group, query }),
                          m,
                        }),
                        SavedViewsMenu(h, {
                          key: "issue-views",
                          state: model.menu,
                          views: model.savedViews,
                          selectedId: views.selected?.id ?? null,
                          modified: views.modified,
                          list: "issue",
                          onOpen: IssuesMessage.RequestedOpenMenu({ menu: "views" }),
                          onClose: IssuesMessage.RequestedCloseMenu(),
                          onPick: (id) => IssuesMessage.PickedSavedView({ id }),
                          onStartNaming: IssuesMessage.PressedSaveView(),
                          onUpdate: IssuesMessage.PressedUpdateView(),
                          onRename: IssuesMessage.PressedRenameView(),
                          onDelete: IssuesMessage.PressedDeleteView(),
                          m,
                        }),
                        hosts.length > 0
                          ? ChoiceMenu(h, {
                              key: "issue-host",
                              open: model.menu.open === "host",
                              label: m(msg("Filter by tracker")),
                              triggerIcon: Plug2,
                              triggerLabel: m(msg({ context: "issue filter" })`All`),
                              iconOnly: search.host !== undefined,
                              value: search.host ?? ALL,
                              options: [
                                {
                                  value: ALL,
                                  label: m(msg({ context: "issue filter" })`All`),
                                  icon: Plug2,
                                },
                                ...trackerHostOptions(data.trackers, search.host, m),
                              ],
                              onOpen: IssuesMessage.RequestedOpenMenu({ menu: "host" }),
                              onClose: IssuesMessage.RequestedCloseMenu(),
                              onPick: (value) =>
                                IssuesMessage.PickedFilter({ group: "host", value }),
                              m,
                            })
                          : null,
                        Button(h, {
                          variant: "outline",
                          size: "icon",
                          disabled: loading,
                          onPress: IssuesMessage.PressedRefresh(),
                        })
                          .attr("aria-label", m(msg("Refresh issues")))
                          .children(LucideIcon(h, RefreshCw, { size: 16 })),
                      ),
                      model.notice
                        ? Alert(h, { variant: "success", size: "sm" }).children(model.notice)
                        : null,
                      data.errors.map((message, index) =>
                        h.p
                          .key(`err:${index}`)
                          .class("px-3 text-xs text-destructive")
                          .children(message),
                      ),
                      filtered && visible.length === 0 && !loading
                        ? h.div.class("px-3").children(
                            Button(h, {
                              variant: "outline",
                              size: "sm",
                              onPress: IssuesMessage.PressedClearFilters(),
                            }).children(m(msg("Clear filters"))),
                          )
                        : null,
                      listBody,
                    ),
                ),
            ),
          selected === null || !showPanel
            ? null
            : ListPanel(h, {
                label: m(msg("Issue")),
                width: model.panelWidth,
                maximized: model.panelMaximized,
                onResize: (width) => IssuesMessage.ResizedPanel({ width }),
                onMeasured: (room) => IssuesMessage.MeasuredPanel({ room }),
                m,
                children: [
                  PanelTabStrip(h, {
                    tabs: openTabs({ props: h.props, model }).map((tab) => {
                      const entry = data.entries.find(
                        (issue) => issueRefKey(issue) === issueRefKey(tab),
                      );
                      return {
                        id: issueRefKey(tab),
                        title: entry?.displayKey ?? tab.key,
                        icon:
                          entry === undefined
                            ? LucideIcon(h, CircleDot, { size: 12 })
                            : IssueStateGlyph(h, entry.state, 12),
                      };
                    }),
                    activeId: issueRefKey(selected),
                    maximized: model.panelMaximized,
                    onSelect: (key) => IssuesMessage.PressedPanelTab({ key }),
                    onClose: (key) => IssuesMessage.ClosedIssueTab({ key }),
                    onReorder: (key, toIndex) => IssuesMessage.MovedIssueTab({ key, toIndex }),
                    onToggleMaximized: IssuesMessage.ToggledPanelMaximized(),
                    onTogglePanel: IssuesMessage.ToggledRightPanel(),
                    m,
                  }),
                  h.div.class("min-h-0 flex-1").children(
                    IssueDetailPanel(h, {
                      key: issueRefKey(selected),
                      props: {
                        reference: selected,
                        theme: h.props.theme,
                        seed: selectedEntry ?? null,
                        ...(model.copyRequest?.issueKey === issueRefKey(selected)
                          ? { copyRequest: model.copyRequest.seq }
                          : {}),
                      },
                      onEmit: (event) => {
                        const reference = selected;
                        switch (event._tag) {
                          case "RequestedOpenThread":
                            return IssuesMessage.RequestedOpenThreadFromDetail(event);
                          case "RequestedOpenCommandPalette":
                            return IssuesMessage.RequestedOpenCommandPaletteFromDetail(event);
                          case "Changed":
                            return reference === null
                              ? undefined
                              : IssuesMessage.ChangedIssueDetail({ reference, ...event });
                        }
                      },
                    }),
                  ),
                ],
              }),
          model.viewEditor !== null
            ? SaveViewDialog(h, {
                list: "issue",
                editor: model.viewEditor,
                views: model.savedViews,
                placeholder: SAVED_VIEW_PLACEHOLDER,
                onUpdateName: (value) => IssuesMessage.UpdatedViewName({ value }),
                onSave: IssuesMessage.ConfirmedSaveView(),
                onCancel: IssuesMessage.CancelledSaveView(),
                m,
              })
            : null,
          model.rowMenu !== null
            ? RowContextMenu(h, {
                key: `issue-row-menu:${model.rowMenu.key}`,
                label: m(msg("Issue actions")),
                x: model.rowMenu.x,
                y: model.rowMenu.y,
                items: ROW_MENU_ITEMS.map((item) => ({ ...item, label: m(item.label) })),
                onPick: (value) => IssuesMessage.PickedRowMenuItem({ value }),
                onClose: () => IssuesMessage.DismissedRowMenu(),
              })
            : null,
        );
    },
  })
  .pipe(
    Component.provide(RefreshIssues.layer),
    Component.provide(GetIssueCandidates.layer),
    Component.provide(SearchIssueAssignees.layer),
    Component.provide(LiveServerConfig.layer),
    Component.provide(CopyToClipboard.layer),
    Component.provide(RememberClosedViews.layer),
  );
