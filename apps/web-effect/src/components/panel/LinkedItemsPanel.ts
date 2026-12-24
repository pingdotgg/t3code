import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiAtom from "effect/ui/UiAtom";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { planThreadPullRequestMutation } from "@t3tools/client-runtime/thread-pull-request-compatibility";
import {
  LINKED_PULL_REQUEST_SORTS,
  pullRequestListLines,
  resolveThreadPullRequestChains,
  sortPullRequestListLines,
} from "@t3tools/client-runtime/thread-pull-requests";
import { CommandId, EnvironmentId, ThreadId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { IssueTrackerKind, ThreadIssueLink } from "@t3tools/contracts/issue";
import { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  ArrowDownUp,
  ArrowUpRight,
  Hash,
  Link,
  Link2,
  MoreHorizontal,
  Plus,
  Unlink2,
  CircleDot,
} from "lucide";
import { msg, plural, part } from "gt-i18n";
import type { Marked } from "@t3tools/client-runtime/errors";
import type { M } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as ServerConfig from "../../services/ServerConfig.ts";
import * as T3Rpc from "../../services/T3Rpc.ts";

import { Button, ContextMenu, LucideIcon, Menu } from "../../ui/index.ts";
import { ChoiceMenu, OpenExternal } from "../pullRequest/listShared.ts";
import { SORT_OPTIONS } from "../pullRequest/listSort.ts";
import { storedAtom } from "../../lib/storage.ts";
import { isElectron } from "../../lib/desktop.ts";
import { nativeMenu, ShowNativeMenu } from "../desktop/menus/nativeMenu.ts";
import {
  ChecksStateGlyph,
  CopyToClipboard,
  PullRequestStateGlyph,
  ReviewDecisionGlyph,
} from "../pullRequest/presentation.ts";

export const LinkedItemsPanelProps = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  links: Schema.Array(ThreadPullRequestLink),
  issues: Schema.Array(ThreadIssueLink),
  /** Whether the environment reads issues, so a plain click opens one in its own tab. */
  issuesInPanel: Schema.optional(Schema.Boolean),
});
export type LinkedItemsPanelProps = typeof LinkedItemsPanelProps.Type;

const LinkedItemsPanelModel = Schema.Struct({
  /** The row whose actions menu is open, by its key; `context` opened at the pointer. */
  menu: Schema.NullOr(Schema.Struct({ key: Schema.String, context: Schema.Boolean })),
  sortMenuOpen: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
});

const LinkedSort = Schema.Literals(LINKED_PULL_REQUEST_SORTS);

/** apps/web's sort for a thread's linked pull requests, under its localStorage key. */
export const StoredLinkedPullRequestsSort = UiAtom.share(
  storedAtom("t3code.linkedPullRequestsSort", LinkedSort, (): typeof LinkedSort.Type => "updated"),
  { name: "StoredLinkedPullRequestsSort", schema: LinkedSort },
);

const [readySort, blockedSort, updatedSort] = SORT_OPTIONS;
const LINKED_SORT_OPTIONS = [
  readySort,
  blockedSort,
  updatedSort,
  {
    value: "number",
    label: msg({ context: "sort order, by pull request number" })`Number`,
    icon: Hash,
  },
] as const;

const LinkedItemsPanelMessage = UiSchema.TaggedEnum({
  RequestedMenu: { key: Schema.String, context: Schema.Boolean },
  ToggledSortMenu: { open: Schema.Boolean },
  PickedSort: { sort: Schema.String },
  RightClickedRow: { key: Schema.String, x: Schema.Number, y: Schema.Number },
  DismissedMenu: {},
  PickedAction: { key: Schema.String, action: Schema.String },
  PressedRow: { key: Schema.String },
  PressedIssue: { url: Schema.String, external: Schema.Boolean },
  PressedLink: {},
  CompletedUnlink: {},
  FailedUnlink: { message: Schema.String },
  Copied: {},
});
type LinkedItemsPanelMessage = typeof LinkedItemsPanelMessage.Type;

export const LinkedItemsPanelEvents = UiSchema.TaggedEnum({
  /** Opens the linked pull request in the panel's Pull request tab. */
  RequestedOpenPullRequest: {
    host: Schema.String,
    repository: Schema.String,
    number: Schema.Number,
  },
  /** apps/web's openIssue: the issue in its own tab. */
  RequestedOpenIssue: {
    issue: Schema.Struct({
      projectId: ProjectId,
      tracker: IssueTrackerKind,
      host: Schema.String,
      scope: Schema.String,
      key: Schema.String,
      url: Schema.optional(Schema.String),
    }),
  },
  RequestedLinkPullRequest: {},
});
export type LinkedItemsPanelEvents = typeof LinkedItemsPanelEvents.Type;

const linkKey = (link: Pick<ThreadPullRequestLink, "host" | "repository" | "number">) =>
  `${link.host.toLowerCase()}:${link.repository.toLowerCase()}#${link.number}`;

const errorText = (error: unknown) =>
  typeof error === "object" && error !== null && "message" in error
    ? String(error.message)
    : String(error);

class UnlinkPullRequest extends Command.Service<UnlinkPullRequest>()("t3/panel/UnlinkPullRequest", {
  args: { threadId: ThreadId, link: ThreadPullRequestLink },
  success: LinkedItemsPanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const rpc = yield* T3Rpc.T3Rpc;
      const config = yield* ServerConfig.ServerConfig;
      return ({ threadId, link }) =>
        Effect.gen(function* () {
          const current = Option.getOrUndefined(yield* Stream.runHead(config.config));
          const mutation = planThreadPullRequestMutation({
            capabilities: current?.environment.capabilities,
            threadId,
            reference: {
              host: link.host,
              repository: link.repository,
              number: link.number,
              url: link.url,
            },
            linked: false,
          });
          if (mutation?.type !== "thread.pull-request.unlink") {
            return yield* Effect.fail(
              msg("This environment does not support linking this pull request."),
            );
          }
          const client = yield* rpc.client.pipe(Effect.mapError(errorText));
          yield* client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
            ...mutation.input,
            type: mutation.type,
            // A client-generated command id.
            commandId: CommandId.make(SecureRandom.uuidV4Unsafe()),
          }).pipe(Effect.mapError(errorText));
        }).pipe(
          Effect.match({
            onSuccess: () => LinkedItemsPanelMessage.CompletedUnlink(),
            onFailure: (message) => LinkedItemsPanelMessage.FailedUnlink({ message }),
          }),
        );
    }),
  );
}

const ROW =
  "group relative flex min-h-11 w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent/60";

const SOURCE_LABELS: Record<ThreadPullRequestLink["source"], Marked> = {
  manual: msg("Linked by you"),
  created: msg("Created from this thread"),
  agent: msg("Linked by the agent"),
  stack: msg("Found in the stack"),
  "stack-dismissed": msg({ context: "pull request link source" })`Dismissed`,
};

const sourceLabel = (link: ThreadPullRequestLink, m: M) => m(SOURCE_LABELS[link.source]);

const linkActions = (link: ThreadPullRequestLink, m: M) => [
  { value: "copy" as const, label: m(msg("Copy link")) },
  { value: "open" as const, label: m(msg({ context: "verb, open a link" })`Open`) },
  {
    value: "unlink" as const,
    label: link.source === "stack" ? m(msg("Dismiss from thread")) : m(msg("Unlink from thread")),
  },
];

const LINK_ACTION_ICONS = { copy: Link, open: ArrowUpRight, unlink: Unlink2 } as const;

const linkActionContent = <Msg>(
  h: Html.H<Msg>,
  item: { readonly value: keyof typeof LINK_ACTION_ICONS; readonly label: string },
) => [LucideIcon(h, LINK_ACTION_ICONS[item.value], { size: 14 }), item.label];

/** apps/web ThreadPullRequestsPanel: the thread's linked issues and pull requests. */
export const LinkedItemsPanelNoDeps = Html.component({
  name: "LinkedItemsPanel",
  props: LinkedItemsPanelProps,
  model: LinkedItemsPanelModel,
  message: LinkedItemsPanelMessage,
  events: LinkedItemsPanelEvents,
  reads: { i18n: I18n, sort: StoredLinkedPullRequestsSort },
}).make({
  init: () => ({ menu: null, sortMenuOpen: false, error: null }),
  update: {
    RequestedMenu: ($, { key, context }) => $.evolve({ menu: { key, context } }),
    ToggledSortMenu: ($, { open }) => $.evolve({ sortMenuOpen: open }),
    PickedSort: ($, { sort }) => {
      const closed = $.evolve({ sortMenuOpen: false });
      const picked = LINKED_PULL_REQUEST_SORTS.find((value) => value === sort);
      return picked === undefined ? closed : closed.run(StoredLinkedPullRequestsSort.set(picked));
    },
    RightClickedRow: ($, { key, x, y }) => {
      const link = $.props.links.find((entry) => linkKey(entry) === key);
      if (link === undefined) return $;
      const items = linkActions(link, messagesFor($.reads.i18n.locale));
      return $.evolve({ menu: { key, context: true } }).run(
        ...nativeMenu(
          items.map((item) => ({ id: item.value, label: item.label })),
          { x, y },
          (action): LinkedItemsPanelMessage =>
            action === null
              ? LinkedItemsPanelMessage.DismissedMenu()
              : LinkedItemsPanelMessage.PickedAction({ key, action }),
        ),
      );
    },
    DismissedMenu: ($) => $.evolve({ menu: null }),
    PickedAction: ($, { key, action }) => {
      const link = $.props.links.find((entry) => linkKey(entry) === key);
      const step = $.evolve({ menu: null });
      if (link === undefined) return step;
      switch (action) {
        case "copy":
          return step.run(
            CopyToClipboard.make({ text: link.url, label: "" }).pipe(
              Command.map(() => LinkedItemsPanelMessage.Copied()),
            ),
          );
        case "open":
          return step.run(OpenExternal.make({ url: link.url }));
        case "unlink":
          return step
            .evolve({ error: null })
            .run(UnlinkPullRequest.make({ threadId: $.props.threadId, link }));
        default:
          return step;
      }
    },
    PressedRow: ($, { key }) => {
      const link = $.props.links.find((entry) => linkKey(entry) === key);
      return link === undefined
        ? $
        : $.emit(
            LinkedItemsPanelEvents.RequestedOpenPullRequest({
              host: link.host,
              repository: link.repository,
              number: link.number,
            }),
          );
    },
    PressedIssue: ($, { url, external }) => {
      const issue = $.props.issues.find((entry) => entry.url === url);
      return issue === undefined || external || $.props.issuesInPanel !== true
        ? $.run(OpenExternal.make({ url }))
        : $.emit(
            LinkedItemsPanelEvents.RequestedOpenIssue({
              issue: {
                projectId: issue.projectId,
                tracker: issue.tracker,
                host: issue.host,
                scope: issue.scope,
                key: issue.key,
                url: issue.url,
              },
            }),
          );
    },
    PressedLink: ($) => $.emit(LinkedItemsPanelEvents.RequestedLinkPullRequest()),
    CompletedUnlink: ($) => $,
    FailedUnlink: ($, { message }) =>
      $.evolve({ error: messagesFor($.reads.i18n.locale)(message) }),
    Copied: ($) => $,
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const { issues } = h.props;
    const sort = h.reads.sort;
    const chains = resolveThreadPullRequestChains(h.props.links);
    // "Recently updated" keeps the thread's order, the branch's pull request first.
    const links =
      sort === "updated"
        ? h.props.links
        : sortPullRequestListLines(pullRequestListLines(chains), sort).map((line) => line.link);
    const showRepository =
      new Set(links.map((link) => `${link.host.toLowerCase()}/${link.repository}`)).size > 1;
    const linkButton = (variant: "outline" | "ghost") =>
      Button(h, {
        variant,
        size: variant === "outline" ? "sm" : "xs",
        onPress: LinkedItemsPanelMessage.PressedLink(),
      }).children(
        LucideIcon(h, Plus, { size: 14 }).attr("class", "size-3.5"),
        variant === "outline"
          ? m(msg("Link pull request"))
          : m(msg({ context: "verb, button" })`Link pull request`),
      );

    if (links.length === 0 && issues.length === 0) {
      return h.div
        .class("flex h-full flex-col items-center justify-center gap-2 p-6 text-center")
        .children(
          LucideIcon(h, Link2, { size: 24 }).attr("class", "size-6 text-muted-foreground/60"),
          h.p.class("text-sm font-medium").children(m(msg("No linked pull requests"))),
          h.p
            .class("max-w-60 text-xs text-muted-foreground")
            .children(
              m(
                msg(
                  "Pull requests the agent opens from this thread land here. Link one yourself from a URL or a number.",
                ),
              ),
            ),
          linkButton("outline"),
        );
    }

    const actionsMenu = (link: ThreadPullRequestLink, key: string) =>
      Menu.Root(h, {
        key: `actions:${key}`,
        props: {
          open: model.menu?.key === key && !model.menu.context,
          items: linkActions(link, m),
          side: "bottom",
          align: "end",
        },
        onEmit: Menu.events(h, {
          onOpen: () => LinkedItemsPanelMessage.RequestedMenu({ key, context: false }),
          onClose: () => LinkedItemsPanelMessage.DismissedMenu(),
          onPick: (action) => LinkedItemsPanelMessage.PickedAction({ key, action }),
        }),
        view: (menu) =>
          h.div.class("contents").children(
            Button(h, {
              variant: "ghost",
              size: "icon-xs",
              element: menu.trigger({ element: h.button }),
            })
              .attr("aria-label", m(msg`Actions for #${{ number: link.number }}`))
              .class("shrink-0 opacity-0 group-hover:opacity-100 focus-visible:opacity-100")
              .children(LucideIcon(h, MoreHorizontal, { size: 14 })),
            Menu.Popup(h, menu).children(
              linkActions(link, m).map((item) =>
                Menu.Item(h, menu, { value: item.value })
                  .key(item.value)
                  .children(...linkActionContent(h, item)),
              ),
            ),
          ),
      });

    const row = (link: ThreadPullRequestLink) => {
      const key = linkKey(link);
      const snapshot = link.snapshot;
      const open = snapshot === null || snapshot.state === "open";
      const rowBody = (trigger: ReturnType<typeof h.div.attr>) =>
        trigger
          .attr("data-linked-pull-request", key)
          .class(ROW)
          .children(
            snapshot === null
              ? h.span
                  .attr("aria-label", m(msg("Waiting for host state")))
                  .class("size-4 shrink-0 rounded-full border border-dashed border-border")
              : PullRequestStateGlyph(h, snapshot, m),
            h.button
              .attr("type", "button")
              .class("flex min-w-0 flex-1 flex-col text-left")
              .attr("data-workspace-focus-default", issues.length === 0 ? "" : undefined)
              .on("click", () => LinkedItemsPanelMessage.PressedRow({ key }))
              .children(
                h.span.class("flex min-w-0 items-center gap-1.5").children(
                  // The number and the title share a baseline; its tooltip names the repository.
                  h.span
                    .attr(
                      "title",
                      [
                        link.repository,
                        sourceLabel(link, m),
                        m(
                          msg({
                            context: "followed by a relative time such as 5m ago or just now",
                          })`linked ${{ time: formatRelativeTimeLabel(link.linkedAt, m) }}`,
                        ),
                      ].join("\n"),
                    )
                    .class("shrink-0 self-baseline font-mono text-xs text-muted-foreground")
                    .children(
                      !showRepository && h.span.class("sr-only").children(`${link.repository} `),
                      `#${link.number}`,
                    ),
                  h.span
                    .class("min-w-0 self-baseline truncate text-sm")
                    .children(snapshot?.title ?? link.repository),
                ),
                (showRepository || snapshot !== null) &&
                  h.span
                    .class("flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground")
                    .children(
                      showRepository &&
                        h.span
                          .attr("title", link.repository)
                          .class("min-w-0 max-w-32 truncate font-mono")
                          .children(link.repository),
                      snapshot !== null &&
                        h.span
                          .class("flex min-w-0 items-center gap-1 font-mono")
                          .children(
                            h.span.class("min-w-0 truncate").children(snapshot.headBranch),
                            h.span.class("shrink-0").children("→"),
                            h.span
                              .class("max-w-[45%] shrink-0 truncate")
                              .children(snapshot.baseBranch),
                          ),
                    ),
              ),
            open && snapshot?.checksState ? ChecksStateGlyph(h, snapshot.checksState, m) : null,
            open && snapshot?.reviewDecision
              ? ReviewDecisionGlyph(h, snapshot.reviewDecision, m)
              : null,
            actionsMenu(link, key),
          );
      // The desktop app answers a right-click with the OS menu instead of the in-page one.
      if (isElectron) {
        return rowBody(
          h.div
            .key(`row:${key}`)
            .on(
              "contextmenu",
              ({ x, y }) => LinkedItemsPanelMessage.RightClickedRow({ key, x, y }),
              {
                preventDefault: true,
              },
            ),
        );
      }
      return ContextMenu.Root(h, {
        key: `row:${key}`,
        props: {
          open: model.menu?.key === key && model.menu.context,
          items: linkActions(link, m),
        },
        onEmit: Menu.events(h, {
          onOpen: () => LinkedItemsPanelMessage.RequestedMenu({ key, context: true }),
          onClose: () => LinkedItemsPanelMessage.DismissedMenu(),
          onPick: (action) => LinkedItemsPanelMessage.PickedAction({ key, action }),
        }),
        view: (contextMenu) =>
          h.div.class("contents").children(
            rowBody(contextMenu.trigger(h.div)),
            ContextMenu.Popup(h, contextMenu).children(
              linkActions(link, m).map((item) =>
                Menu.Item(h, contextMenu, { value: item.value })
                  .key(item.value)
                  .children(...linkActionContent(h, item)),
              ),
            ),
          ),
      });
    };

    // apps/web names a repository the links share once, in the heading, not on every row.
    const sharedRepository = showRepository ? null : (links[0]?.repository ?? null);
    const sharedRepositoryLabel =
      sharedRepository === null
        ? null
        : h.span
            .attr("title", sharedRepository)
            .class("min-w-0 truncate font-mono font-normal")
            .children(sharedRepository);
    const sortMenu =
      chains.length > 1
        ? h.div.class("shrink-0").children(
            ChoiceMenu(h, {
              key: "linked-sort",
              open: model.sortMenuOpen,
              label: m(msg("Sort pull requests")),
              triggerIcon: ArrowDownUp,
              triggerLabel: m(msg({ context: "verb, sort a list" })`Sort`),
              small: true,
              value: sort,
              options: LINKED_SORT_OPTIONS.map((option) => ({
                value: option.value,
                label: m(option.label),
                icon: option.icon,
              })),
              onOpen: LinkedItemsPanelMessage.ToggledSortMenu({ open: true }),
              onClose: LinkedItemsPanelMessage.ToggledSortMenu({ open: false }),
              onPick: (value) => LinkedItemsPanelMessage.PickedSort({ sort: value }),
              m,
            }),
          )
        : null;
    const openCount = links.filter(
      (link) => link.snapshot === null || link.snapshot.state === "open",
    ).length;
    const synced = links
      .flatMap((link) => (link.snapshot === null ? [] : [link.snapshot.syncedAt]))
      .toSorted()
      .at(-1);
    return h.div.class("flex h-full min-h-0 flex-col").children(
      h.div.class("min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5").children(
        issues.length > 0
          ? h.section
              .attr("aria-label", m(msg("Linked issues")))
              .class("flex flex-col")
              .children(
                h.h2
                  .class("px-2 py-1 text-xs font-medium text-muted-foreground")
                  .children(m(msg("Issues"))),
                issues.map((issue) =>
                  h.button
                    .key(issue.url)
                    .attr("type", "button")
                    .class(ROW)
                    .on("click", ({ meta, ctrl, shift, alt }) =>
                      LinkedItemsPanelMessage.PressedIssue({
                        url: issue.url,
                        external: meta || ctrl || shift || alt,
                      }),
                    )
                    .children(
                      // apps/web ThreadDetailsIssueRows' glyph, before the issue's state loads.
                      LucideIcon(h, CircleDot, { size: 16 }).attr(
                        "class",
                        "size-4 shrink-0 text-muted-foreground",
                      ),
                      h.span
                        .class("shrink-0 font-mono text-xs text-muted-foreground")
                        .children(issue.displayKey),
                      h.span.class("min-w-0 truncate text-sm").children(issue.title),
                    ),
                ),
              )
          : null,
        issues.length > 0 && links.length > 0
          ? h.div
              .class(
                "mt-2 flex min-w-0 items-center gap-2 border-t border-border/60 pr-1 pb-1 pl-3",
                sortMenu === null ? "pt-2" : "pt-1",
              )
              .children(
                h.h2
                  .class(
                    "flex min-w-0 flex-1 items-baseline justify-between gap-3 text-xs font-medium text-muted-foreground",
                  )
                  .children(
                    h.span.class("shrink-0").children(m(msg("Pull requests"))),
                    sharedRepositoryLabel,
                  ),
                sortMenu,
              )
          : sharedRepositoryLabel !== null || sortMenu !== null
            ? h.div
                .class(
                  "flex min-w-0 items-center justify-end gap-2 pr-1 pl-2",
                  sortMenu === null ? "pt-0.5 pb-1" : "pb-0.5",
                )
                .children(
                  sharedRepositoryLabel === null
                    ? null
                    : h.h2
                        .class("flex min-w-0 flex-1 text-xs text-muted-foreground")
                        .children(sharedRepositoryLabel),
                  sortMenu,
                )
            : null,
        links.map((link) => h.div.key(linkKey(link)).children(row(link))),
      ),
      model.error === null
        ? null
        : h.p
            .attr("role", "alert")
            .class("px-3 py-1 text-xs text-destructive")
            .children(model.error),
      h.footer
        .class(
          "flex items-center justify-between border-t border-border/60 px-2 py-1.5 text-2xs text-muted-foreground",
        )
        .children(
          // apps/web: linked, open and synced each in their own span, wrapping as a group.
          h.span
            .attr("data-linked-items-summary", "")
            .class("flex min-w-0 flex-wrap gap-x-2")
            .children(
              links.length > 0 &&
                h.span.children(
                  m(
                    msg`${plural({ count: links.length }, { one: part`${{ count: links.length }} linked`, other: part`${{ count: links.length }} linked` })}`,
                  ),
                ),
              links.length > 0 &&
                h.span.children(
                  m(
                    msg`${plural({ count: openCount }, { one: part`${{ count: openCount }} open`, other: part`${{ count: openCount }} open` })}`,
                  ),
                ),
              synced !== undefined &&
                h.span.children(m(msg`synced ${{ time: formatRelativeTimeLabel(synced, m) }}`)),
            ),
          linkButton("ghost"),
        ),
    );
  },
});

export const LinkedItemsPanel = LinkedItemsPanelNoDeps.pipe(
  Component.provide(UnlinkPullRequest.layer),
  Component.provide(ShowNativeMenu.layer),
  Component.provide(CopyToClipboard.layer),
);
