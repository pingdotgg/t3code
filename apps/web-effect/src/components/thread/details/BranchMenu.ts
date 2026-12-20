import { Command, Component, Mount, Query, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { VcsRef } from "@t3tools/contracts";
import { sanitizeNewRefName } from "@t3tools/shared/git";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AsyncResult } from "effect/reactivity";
import { msg, plural, part } from "gt-i18n";
import { ChevronDown, GitBranch, Plus } from "lucide";

import { I18n } from "../../../i18n/I18n.ts";
import { messagesFor } from "../../../i18n/messages.ts";
import * as ThreadApi from "../../../services/ThreadApi.ts";
import { LucideIcon, Menu, Skeleton, Spinner } from "../../../ui/index.ts";
import { STRIP_CONTROL } from "../../newThread/contextStripLabels.ts";
import { Icons } from "../../Icons.ts";
import { icon, LABEL, ROW } from "../detailsStyles.ts";

// apps/web BranchToolbarBranchSelector's panel row and BranchPicker: the checkout's refs, searched
// on the server, with their badges, a "Showing N of M" status, more as the list scrolls to its
// end, and a new ref from the typed name.

const RefsPage = Schema.Struct({
  refs: Schema.Array(VcsRef),
  totalCount: Schema.Number,
  /** Where the next page starts; null once every ref is listed. */
  nextCursor: Schema.NullOr(Schema.Number),
});

class ListRefs extends Query.Service<ListRefs>()("t3/thread/details/ListRefs", {
  args: { cwd: Schema.String, query: Schema.String },
  success: RefsPage,
  error: Schema.String,
  staleTime: "30 seconds",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return (args) =>
        api.vcsRefs(args).pipe(
          Effect.map(({ refs, totalCount, nextCursor }) => ({ refs, totalCount, nextCursor })),
          Effect.mapError((error) => error.message),
        );
    }),
  );
}

/** apps/web BranchPicker's onEndReached: the page after `cursor`, for the same search. */
export class LoadMoreRefs extends Command.Service<LoadMoreRefs>()(
  "t3/thread/details/LoadMoreRefs",
  {
    args: { cwd: Schema.String, query: Schema.String, cursor: Schema.Number },
    success: Schema.NullOr(RefsPage),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ cwd, query, cursor }) =>
        api.vcsRefs({ cwd, query, cursor }).pipe(
          Effect.map(({ refs, totalCount, nextCursor }) => ({ refs, totalCount, nextCursor })),
          Effect.orElseSucceed(() => null),
        );
    }),
  );
}

/** The list's end scrolled into view. */
export const ObserveRefsEnd = Mount.makeStream(
  "ObserveRefsEnd",
  { args: {} },
  (node: HTMLElement) =>
    Stream.callback<void>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          if (typeof IntersectionObserver === "undefined") return () => {};
          const observer = new IntersectionObserver((entries) => {
            if (entries.at(-1)?.isIntersecting === true) Queue.offerUnsafe(queue, undefined);
          });
          observer.observe(node);
          return () => observer.disconnect();
        }),
        (cleanup) => Effect.sync(cleanup),
      ),
    ),
);

const CREATE_PREFIX = "\u0000create:";

const BranchMenuProps = Schema.Struct({
  cwd: Schema.String,
  /** The checked-out branch; null while unknown or detached. */
  branch: Schema.NullOr(Schema.String),
  trigger: Schema.Literals(["name", "loading", "blank", "detached"]),
  /** Named instead of the checkout: a draft's new worktree base, as apps/web's resolveBranchTriggerLabel. */
  label: Schema.optional(Schema.String),
  /** apps/web's toolbar display: a control in the composer's context strip, opening upward. */
  strip: Schema.optional(Schema.Boolean),
});

export const BranchMenuMessage = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
  UpdatedQuery: { query: Schema.String },
  Picked: { value: Schema.String },
  ReachedRefsEnd: {},
  LoadedMoreRefs: { query: Schema.String, page: Schema.NullOr(RefsPage) },
});

/** Pages loaded past the query's first, for the search they were read for. */
const MoreRefs = Schema.Struct({
  query: Schema.String,
  refs: Schema.Array(VcsRef),
  nextCursor: Schema.NullOr(Schema.Number),
  loading: Schema.Boolean,
});
type MoreRefs = typeof MoreRefs.Type;

/** The listed refs and where the next page starts: the first page, then the pages loaded after it. */
const listedRefs = (page: typeof RefsPage.Type | null, more: MoreRefs | null, query: string) => {
  const extra = more !== null && more.query === query ? more : null;
  return {
    refs: [...(page?.refs ?? []), ...(extra?.refs ?? [])],
    nextCursor: extra === null ? (page?.nextCursor ?? null) : extra.nextCursor,
    loadingMore: extra?.loading === true,
  };
};

export const BranchMenuEvents = UiSchema.TaggedEnum({
  /** The listed ref, whose `worktreePath` says it is checked out elsewhere. */
  Switched: { ref: VcsRef },
  Created: { refName: Schema.String },
});

/** apps/web BranchToolbarBranchSelector's panel row: the middle of a long name gives way. */
function branchName<M>(h: Html.H<M>, name: string) {
  const cut = name.length > 18 ? name.length - 6 : name.length;
  return h.span
    .class("flex min-w-0 flex-1", LABEL)
    .attr("title", name)
    .children(
      h.span.class("min-w-0 truncate").children(name.slice(0, cut)),
      cut < name.length && h.span.class("shrink-0").children(name.slice(cut)),
    );
}

export const BranchMenu = Html.component({
  name: "ThreadDetailsBranchMenu",
  props: BranchMenuProps,
  model: Schema.Struct({
    open: Schema.Boolean,
    query: Schema.String,
    more: Schema.NullOr(MoreRefs),
  }),
  message: BranchMenuMessage,
  events: BranchMenuEvents,
  reads: { i18n: I18n },
  queries: {
    refs: {
      query: ListRefs,
      // Asked only while open: the closed row names the branch from git status.
      args: ({ model, props }) =>
        model.open ? { cwd: props.cwd, query: model.query.trim() } : undefined,
      debounce: "150 millis",
    },
  },
  restore: (model) => ({ ...model, open: false, query: "", more: null }),
})
  .make({
    init: () => ({ open: false, query: "", more: null }),
    update: {
      RequestedOpen: ($) => $.evolve({ open: true }),
      RequestedClose: ($) => $.evolve({ open: false, query: "", more: null }),
      UpdatedQuery: ($, { query }) => $.evolve({ query, more: null }),
      ReachedRefsEnd: ($) => {
        const result = $.queries.refs;
        if (!AsyncResult.isSuccess(result)) return $;
        const query = $.model.query.trim();
        const listed = listedRefs(result.value, $.model.more, query);
        if (listed.nextCursor === null || listed.loadingMore) return $;
        const more = $.model.more?.query === query ? $.model.more : null;
        return $.evolve({
          more: {
            query,
            refs: more?.refs ?? [],
            nextCursor: listed.nextCursor,
            loading: true,
          },
        }).run(
          LoadMoreRefs.make({ cwd: $.props.cwd, query, cursor: listed.nextCursor }).pipe(
            Command.map((page) => BranchMenuMessage.LoadedMoreRefs({ query, page })),
          ),
        );
      },
      LoadedMoreRefs: ($, { query, page }) => {
        const more = $.model.more;
        if (more === null || more.query !== query) return $;
        // A failed page leaves the rest unlisted; scrolling back to the end asks again.
        return $.evolve({
          more:
            page === null
              ? { ...more, loading: false }
              : {
                  query,
                  refs: [...more.refs, ...page.refs],
                  nextCursor: page.nextCursor,
                  loading: false,
                },
        });
      },
      Picked: ($, { value }) => {
        const step = $.evolve({ open: false, query: "", more: null });
        if (value.startsWith(CREATE_PREFIX)) {
          return step.emit(
            BranchMenuEvents.Created({ refName: value.slice(CREATE_PREFIX.length) }),
          );
        }
        const result = $.queries.refs;
        const ref = AsyncResult.isSuccess(result)
          ? listedRefs(result.value, $.model.more, $.model.query.trim()).refs.find(
              (entry) => entry.name === value,
            )
          : undefined;
        return ref === undefined || value === $.props.branch
          ? step
          : step.emit(BranchMenuEvents.Switched({ ref }));
      },
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const props = h.props;
      const result = h.queries.refs;
      const page = AsyncResult.isSuccess(result) ? result.value : null;
      const typed = model.query.trim();
      const { refs, nextCursor, loadingMore } = listedRefs(page, model.more, typed);
      const newRefName = typed.length === 0 ? "" : sanitizeNewRefName(typed);
      const createValue =
        newRefName.length === 0 || refs.some((ref) => ref.name === newRefName)
          ? null
          : `${CREATE_PREFIX}${newRefName}`;
      const status = AsyncResult.isFailure(result)
        ? m(msg("Could not load refs."))
        : loadingMore
          ? m(msg("Loading more refs..."))
          : page !== null && nextCursor !== null
            ? m(
                msg`${plural({ total: page.totalCount }, { one: part`Showing ${{ shown: refs.length }} of ${{ total: page.totalCount }} refs`, other: part`Showing ${{ shown: refs.length }} of ${{ total: page.totalCount }} refs` })}`,
              )
            : null;
      const loadingRefs = page === null && !AsyncResult.isFailure(result);
      // apps/web BranchPickerRefItem's badge.
      const badge = (ref: VcsRef) =>
        ref.current
          ? m(msg({ context: "git ref badge, the checked-out branch" })`current`)
          : ref.worktreePath !== null && ref.worktreePath !== props.cwd
            ? m(msg({ context: "git ref badge, checked out in another worktree" })`worktree`)
            : ref.isRemote === true
              ? m(msg({ context: "git ref badge, a remote branch" })`remote`)
              : ref.isDefault
                ? m(msg({ context: "git ref badge, the default branch" })`default`)
                : null;
      const label =
        props.label ??
        props.branch ??
        (props.trigger === "detached" ? m(msg("Detached HEAD")) : "");
      return Menu.Root(h, {
        props: {
          open: model.open,
          items: [
            ...refs.map((ref) => ({ value: ref.name, label: ref.name })),
            ...(createValue === null ? [] : [{ value: createValue, label: newRefName }]),
          ],
          side: props.strip === true ? "top" : "bottom",
          align: props.strip === true ? "end" : "start",
          query: model.query,
          // The server filters by the query; the list shows what it returned.
          filter: null,
          autoHighlight: true,
        },
        onEmit: (event) =>
          event._tag === "RequestedQuery"
            ? BranchMenuMessage.UpdatedQuery({ query: event.query })
            : Menu.events(h, {
                onOpen: () => BranchMenuMessage.RequestedOpen(),
                onClose: () => BranchMenuMessage.RequestedClose(),
                onPick: (value) => BranchMenuMessage.Picked({ value }),
              })(event),
        view: (menu) =>
          h.div.class("contents").children(
            props.strip === true
              ? menu
                  .trigger({ element: h.button.attr("type", "button") })
                  .attr("aria-label", m(msg`Branch: ${{ branch: label }}`))
                  .class(STRIP_CONTROL, "min-w-0 max-w-full")
                  .children(
                    LucideIcon(h, GitBranch, { size: 12 }),
                    h.span
                      .attr("data-composer-label", "")
                      .class("min-w-0 max-w-[240px] truncate")
                      .attr("title", label)
                      .children(label),
                  )
              : menu
                  .trigger({ element: h.button })
                  .attr("aria-label", m(msg`Branch: ${{ branch: label }}`))
                  .class(ROW)
                  .children(
                    icon(h, GitBranch),
                    props.label !== undefined
                      ? branchName(h, label)
                      : props.trigger === "loading"
                        ? Skeleton(h).class("h-3.5 w-32")
                        : props.trigger === "blank"
                          ? h.span.class("flex-1")
                          : props.trigger === "detached"
                            ? h.span.class("min-w-0 flex-1 truncate", LABEL).children(label)
                            : branchName(h, label),
                    icon(h, ChevronDown),
                  ),
            Menu.Popup(h, menu, { minWidth: "264px", padding: "none" })
              .attr("aria-label", m(msg("Branches")))
              .class("flex flex-col", props.strip === true ? "w-80" : "w-(--anchor-width)")
              .children(
                h.div.class("px-3 pt-2").children(
                  h.div.class("flex items-center gap-2 border-b border-border").children(
                    h.span
                      .class("flex shrink-0 text-muted-foreground")
                      .children(Icons.search(h, 14)),
                    menu
                      .input(
                        h.input
                          .attr("aria-label", m(msg("Search refs...")))
                          .attr("placeholder", m(msg("Search refs...")))
                          .class(
                            "h-8 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground",
                          ),
                      )
                      .value(model.query),
                    (loadingRefs || loadingMore) &&
                      Spinner(h, { size: 14, tone: "muted", resolve: m }),
                  ),
                ),
                (page !== null || loadingRefs) &&
                  refs.length === 0 &&
                  createValue === null &&
                  h.div
                    .class("px-3 py-2 text-sm text-muted-foreground")
                    .children(loadingRefs ? m(msg("Loading refs...")) : m(msg("No refs found."))),
                menu
                  .list(
                    h.div.class("scrollbar-gutter-stable max-h-64 overflow-y-auto py-2 ps-1 pe-0"),
                  )
                  .children(
                    refs.map((ref) => {
                      const tag = badge(ref);
                      return Menu.Item(h, menu, { value: ref.name })
                        .key(ref.name)
                        .children(
                          h.span
                            .class("min-w-0 flex-1 truncate")
                            .attr("title", ref.name)
                            .children(ref.name),
                          tag !== null &&
                            h.span
                              .class("shrink-0 text-3xs text-muted-foreground/45")
                              .children(tag),
                        );
                    }),
                    nextCursor !== null &&
                      !loadingMore &&
                      h.div
                        .key("refs-end")
                        .attr("aria-hidden", "true")
                        .class("h-px")
                        .onMount(
                          ObserveRefsEnd({}).pipe(
                            Mount.map(() => BranchMenuMessage.ReachedRefsEnd()),
                          ),
                        ),
                    createValue !== null &&
                      Menu.Item(h, menu, { value: createValue })
                        .key("create")
                        .children(
                          icon(h, Plus),
                          h.span
                            .class("truncate")
                            .children(m(msg`Create new ref "${{ newRefName }}"`)),
                        ),
                  ),
                status !== null &&
                  h.div
                    .attr("role", "status")
                    .class("border-t border-border/60 px-3 py-2 text-xs text-muted-foreground")
                    .children(status),
              ),
          ),
      });
    },
  })
  .pipe(Component.provide([ListRefs.layer, LoadMoreRefs.layer]));
