import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as Query from "effect/ui/Query";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { scheduledTaskWorktreeBaseRef } from "@t3tools/client-runtime/scheduled-task-worktree";
import { msg, plural, part } from "gt-i18n";
import { ChevronDown, GitBranch, RefreshCw } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as SettingsDataApi from "../../services/SettingsDataApi.ts";
import { Button, LucideIcon, Menu, Spinner, Switch } from "../../ui/index.ts";
import { Icons } from "../Icons.ts";
import { ObserveRefsEnd } from "../ObserveRefsEnd.ts";

// apps/web's WorktreeBaseBranchPicker: a searchable list of the checkout's branches, with the
// "Start from remote" switch in the popup's footer.

const Branch = Schema.Struct({
  name: Schema.String,
  isRemote: Schema.Boolean,
  isDefault: Schema.Boolean,
  current: Schema.Boolean,
  worktreePath: Schema.NullOr(Schema.String),
});

const BranchPage = Schema.Struct({
  refs: Schema.Array(Branch),
  totalCount: Schema.Number,
  /** Where the next page starts; null once every ref is listed. */
  nextCursor: Schema.NullOr(Schema.Number),
});
type BranchPage = typeof BranchPage.Type;

/** A checkout's branches for a search. A failed read is asked again while watched, as apps/web's. */
export class ListBranches extends Query.Service<ListBranches>()("settingsData/ListBranches", {
  args: { cwd: Schema.String, query: Schema.String },
  success: BranchPage,
  error: Schema.String,
  staleTime: "30 seconds",
  refetchInterval: (result) => (result._tag === "Failure" ? "5 seconds" : undefined),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsDataApi.SettingsDataApi;
      return (args) => api.listBranches(args).pipe(Effect.mapError(SettingsDataApi.dataErrorText));
    }),
  );
}

/** apps/web BranchPicker's onEndReached: the page after `cursor`, for the same search. */
export class LoadMoreBranches extends Command.Service<LoadMoreBranches>()(
  "settingsData/LoadMoreBranches",
  {
    args: { cwd: Schema.String, query: Schema.String, cursor: Schema.Number },
    success: Schema.NullOr(BranchPage),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsDataApi.SettingsDataApi;
      return (args) => api.listBranches(args).pipe(Effect.orElseSucceed(() => null));
    }),
  );
}

/** Pages loaded past the query's first, for the search they were read for. */
const MoreBranches = Schema.Struct({
  query: Schema.String,
  refs: Schema.Array(Branch),
  nextCursor: Schema.NullOr(Schema.Number),
  loading: Schema.Boolean,
  /** The last page asked for failed; scrolling back to the end asks again. */
  failed: Schema.Boolean,
});
type MoreBranches = typeof MoreBranches.Type;

/** The first page, then the pages loaded after it, and where the next page starts. */
const listedBranches = (page: BranchPage | null, more: MoreBranches | null, query: string) => {
  const extra = more !== null && more.query === query ? more : null;
  return {
    branches: [...(page?.refs ?? []), ...(extra?.refs ?? [])],
    nextCursor: extra === null ? (page?.nextCursor ?? null) : extra.nextCursor,
    loadingMore: extra?.loading === true,
    moreFailed: extra?.failed === true,
  };
};

const DataBranchPickerProps = Schema.Struct({
  label: Schema.String,
  /** The checkout whose branches are offered; null leaves the picker disabled. */
  cwd: Schema.NullOr(Schema.String),
  value: Schema.String,
  startFromOrigin: Schema.Boolean,
  disabled: Schema.optional(Schema.Boolean),
});

export const DataBranchPickerMessage = UiSchema.TaggedEnum({
  RequestedOpenMenu: {},
  RequestedCloseMenu: {},
  UpdatedQuery: { query: Schema.String },
  PickedBranch: { name: Schema.String },
  ToggledStartFromOrigin: {},
  ReachedBranchesEnd: {},
  LoadedMoreBranches: { query: Schema.String, page: Schema.NullOr(BranchPage) },
});

export const DataBranchPickerEvents = UiSchema.TaggedEnum({
  Picked: { name: Schema.String },
  Toggled: { startFromOrigin: Schema.Boolean },
});

export const DataBranchPicker = Html.component({
  name: "DataBranchPicker",
  props: DataBranchPickerProps,
  model: Schema.Struct({
    open: Schema.Boolean,
    query: Schema.String,
    more: Schema.NullOr(MoreBranches),
  }),
  message: DataBranchPickerMessage,
  events: DataBranchPickerEvents,
  reads: { i18n: I18n },
  queries: {
    branches: {
      query: ListBranches,
      // Also read while closed: with no ref picked, the trigger names the default one.
      args: ({ model, props }) =>
        props.cwd !== null ? { cwd: props.cwd, query: model.query.trim() } : undefined,
      debounce: "150 millis",
    },
  },
  restore: (model) => ({ ...model, open: false, query: "", more: null }),
})
  .make({
    init: () => ({ open: false, query: "", more: null }),
    update: {
      RequestedOpenMenu: ($) =>
        $.props.disabled === true || $.props.cwd === null ? $.model : $.evolve({ open: true }),
      RequestedCloseMenu: ($) => $.evolve({ open: false, query: "", more: null }),
      UpdatedQuery: ($, { query }) => $.evolve({ query, more: null }),
      PickedBranch: ($, { name }) =>
        $.evolve({ open: false, query: "", more: null }).emit(
          DataBranchPickerEvents.Picked({ name }),
        ),
      ReachedBranchesEnd: ($) => {
        const result = $.queries.branches;
        const cwd = $.props.cwd;
        if (cwd === null || !AsyncResult.isSuccess(result)) return $;
        const query = $.model.query.trim();
        const listed = listedBranches(result.value, $.model.more, query);
        if (listed.nextCursor === null || listed.loadingMore) return $;
        const more = $.model.more?.query === query ? $.model.more : null;
        return $.evolve({
          more: {
            query,
            refs: more?.refs ?? [],
            nextCursor: listed.nextCursor,
            loading: true,
            failed: false,
          },
        }).run(
          LoadMoreBranches.make({ cwd, query, cursor: listed.nextCursor }).pipe(
            Command.map((page) => DataBranchPickerMessage.LoadedMoreBranches({ query, page })),
          ),
        );
      },
      LoadedMoreBranches: ($, { query, page }) => {
        const more = $.model.more;
        if (more === null || more.query !== query) return $;
        // A failed page leaves the rest unlisted; scrolling back to the end asks again.
        return $.evolve({
          more:
            page === null
              ? { ...more, loading: false, failed: true }
              : {
                  query,
                  refs: [...more.refs, ...page.refs],
                  nextCursor: page.nextCursor,
                  loading: false,
                  failed: false,
                },
        });
      },
      ToggledStartFromOrigin: ($) =>
        $.emit(DataBranchPickerEvents.Toggled({ startFromOrigin: !$.props.startFromOrigin })),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const result = h.queries.branches;
      const page = AsyncResult.isSuccess(result) ? result.value : null;
      const { branches, nextCursor, loadingMore, moreFailed } = listedBranches(
        page,
        model.more,
        model.query.trim(),
      );
      const loading = h.props.value === "" && !AsyncResult.isSuccess(result);
      const value = loading ? "" : scheduledTaskWorktreeBaseRef(h.props.value, branches);
      const selected = branches.find((branch) => branch.name === value);
      // apps/web's resolveBranchTriggerLabel for a new worktree.
      const label =
        value === ""
          ? m(msg("Select ref"))
          : h.props.startFromOrigin && selected?.isRemote === false
            ? m(msg`From ${{ branch: value }} (remote)`)
            : m(msg`From ${{ branch: value }}`);
      // apps/web: a failed page names the failure instead of the count.
      const status =
        AsyncResult.isFailure(result) || moreFailed
          ? m(msg("Could not load refs."))
          : loadingMore
            ? m(msg("Loading more refs..."))
            : page !== null && nextCursor !== null
              ? m(
                  msg`${plural({ total: page.totalCount }, { one: part`Showing ${{ shown: branches.length }} of ${{ total: page.totalCount }} refs`, other: part`Showing ${{ shown: branches.length }} of ${{ total: page.totalCount }} refs` })}`,
                )
              : null;
      const loadingRefs = page === null && !AsyncResult.isFailure(result);
      // apps/web's BranchPickerRefItem badge.
      const badge = (branch: (typeof branches)[number]) =>
        branch.current
          ? m(msg({ context: "git ref badge, the checked-out branch" })`current`)
          : branch.worktreePath !== null && branch.worktreePath !== h.props.cwd
            ? m(msg({ context: "git ref badge, checked out in another worktree" })`worktree`)
            : branch.isRemote
              ? m(msg({ context: "git ref badge, a remote branch" })`remote`)
              : branch.isDefault
                ? m(msg({ context: "git ref badge, the default branch" })`default`)
                : null;
      return Menu.Root(h, {
        props: {
          open: model.open,
          items: branches.map((branch) => ({ value: branch.name, label: branch.name })),
          side: "bottom",
          align: "start",
          query: model.query,
          // The server filters by the query; the list shows what it returned.
          filter: null,
          autoHighlight: true,
        },
        onEmit: (event) =>
          event._tag === "RequestedQuery"
            ? DataBranchPickerMessage.UpdatedQuery({ query: event.query })
            : Menu.events(h, {
                onOpen: () => DataBranchPickerMessage.RequestedOpenMenu(),
                onClose: () => DataBranchPickerMessage.RequestedCloseMenu(),
                onPick: (name) => DataBranchPickerMessage.PickedBranch({ name }),
              })(event),
        view: (menu) =>
          h.div.class("contents").children(
            Button(h, {
              variant: "outline",
              size: "sm",
              align: "between",
              disabled: h.props.disabled === true || h.props.cwd === null,
              element: menu.trigger({ element: h.button }),
            })
              // apps/web's ref picker is a combobox: a trigger that opens a searchable list.
              .attr("role", "combobox")
              .attr("aria-label", h.props.label)
              .class("w-full")
              .children(
                LucideIcon(h, GitBranch, { size: 14 }).attr(
                  "class",
                  "size-3.5 shrink-0 text-muted-foreground",
                ),
                h.span.class("min-w-0 flex-1 truncate text-left").children(label),
                LucideIcon(h, ChevronDown, { size: 14 }).attr(
                  "class",
                  "size-3.5 shrink-0 text-muted-foreground",
                ),
              ),
            Menu.Popup(h, menu, { padding: "none" })
              .attr("aria-label", h.props.label)
              .class("flex w-(--anchor-width) flex-col")
              .children(
                h.div.class("px-3 pt-2").children(
                  h.div.class("flex items-center gap-2 border-b border-border").children(
                    h.span
                      .class("flex shrink-0 text-muted-foreground")
                      .children(Icons.search(h, 14)),
                    menu
                      .input(
                        h.input
                          .attr("dir", "ltr")
                          .attr("aria-label", m(msg("Search refs...")))
                          .attr("placeholder", m(msg("Search refs...")))
                          .class(
                            "h-8 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground",
                          )
                          .onMount(Menu.KeepEscapeInMenu({})),
                      )
                      .value(model.query),
                    loadingRefs || loadingMore
                      ? Spinner(h, { size: 14, tone: "muted", resolve: m })
                      : null,
                  ),
                ),
                (page !== null || loadingRefs) && branches.length === 0
                  ? h.div
                      .class("px-3 py-2 text-sm text-muted-foreground")
                      .children(loadingRefs ? m(msg("Loading refs...")) : m(msg("No refs found.")))
                  : null,
                menu
                  .list(
                    h.div.class("scrollbar-gutter-stable max-h-56 overflow-y-auto py-2 ps-1 pe-0"),
                  )
                  .children(
                    branches.map((branch) => {
                      const tag = badge(branch);
                      return Menu.Item(h, menu, { value: branch.name })
                        .key(branch.name)
                        .children(
                          h.span.class("min-w-0 flex-1 truncate").children(branch.name),
                          tag === null
                            ? null
                            : h.span
                                .class("shrink-0 text-3xs text-muted-foreground/45")
                                .children(tag),
                        );
                    }),
                    nextCursor !== null && !loadingMore
                      ? h.div
                          .key("refs-end")
                          .attr("aria-hidden", "true")
                          .class("h-px")
                          .onMount(
                            ObserveRefsEnd({}).pipe(
                              Mount.map(() => DataBranchPickerMessage.ReachedBranchesEnd()),
                            ),
                          )
                      : null,
                  ),
                h.div
                  .class(
                    "flex items-center justify-between gap-3 border-t border-border/60 px-3 py-2 text-xs",
                  )
                  .children(
                    h.span
                      .class("flex min-w-0 items-center gap-1.5 font-medium text-muted-foreground")
                      .children(
                        LucideIcon(h, RefreshCw, { size: 12 }).attr("class", "size-3 shrink-0"),
                        h.span.class("truncate").children(m(msg("Start from remote"))),
                      ),
                    Switch(h, {
                      checked: h.props.startFromOrigin,
                      size: "sm",
                      label: m(msg("Start worktree from remote")),
                      onToggle: DataBranchPickerMessage.ToggledStartFromOrigin(),
                    }),
                  ),
                status === null
                  ? null
                  : h.div
                      .attr("role", "status")
                      .class("px-3 pb-2 text-xs text-muted-foreground")
                      .children(status),
              ),
          ),
      });
    },
  })
  .pipe(Component.provide([ListBranches.layer, LoadMoreBranches.layer]));
