import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import { textDirection } from "@t3tools/shared/textDirection";
import * as Html from "effect/ui/html/Html";
import { pullRequestAuthorPriority } from "@t3tools/client-runtime/thread-pull-requests";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2PendingBackgroundTask } from "@t3tools/contracts/orchestrationV2";
import { type PullRequestSummary } from "@t3tools/contracts/pullRequest";
import { type ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { pullRequestWatchTaskId } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, part, plural } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { CachedPullRequestSummary } from "../../queries/LivePullRequestSummary.ts";
import { LiveThreadRelations } from "../../queries/LiveThreadRelations.ts";
import { InlineButton, PlainButton, Tooltip } from "../../ui/index.ts";
import { PanelAsk } from "../panel/panelRequest.ts";
import {
  DiffStat,
  PullRequestStateGlyph,
  pullRequestStateLabel,
  reviewDecisionPresentation,
} from "../pullRequest/presentation.ts";
import { ChecksPopover } from "../pullRequest/PullRequestChecksPopover.ts";
import { INLINE_META, INLINE_PRIMARY, LABEL, SPLIT } from "./detailsStyles.ts";

// apps/web WatchedPullRequests: the pull requests the thread watches, in Background work's
// Details, those blocked on their author first.

const WATCH_PREVIEW_LIMIT = 3;

const WatchedPullRequestsMessage = UiSchema.TaggedEnum({
  PressedToggle: {},
  PressedOpen: { url: Schema.String, ask: Schema.NullOr(PanelAsk), external: Schema.Boolean },
});

export const WatchedPullRequestsEvents = UiSchema.TaggedEnum({
  RequestedOpenChangeRequest: {
    url: Schema.String,
    ask: Schema.NullOr(PanelAsk),
    external: Schema.Boolean,
  },
});

/** apps/web watchDetails: the host's summary over the link's snapshot. */
function watchDetails(link: ThreadPullRequestLink, summary: PullRequestSummary | null) {
  const snapshot = link.snapshot;
  return {
    title: summary?.title ?? snapshot?.title,
    author: (summary?.author !== undefined ? summary.author : snapshot?.author)?.login,
    headBranch: summary?.headBranch ?? snapshot?.headBranch,
    baseBranch: summary?.baseBranch ?? snapshot?.baseBranch,
    additions: summary?.additions ?? snapshot?.additions,
    deletions: summary?.deletions ?? snapshot?.deletions,
    state: summary?.state ?? snapshot?.state ?? "open",
    isDraft: summary?.isDraft ?? snapshot?.isDraft ?? false,
    mergeability: summary?.mergeability ?? snapshot?.mergeability,
    checksState: summary?.checksState !== undefined ? summary.checksState : snapshot?.checksState,
    reviewDecision:
      summary?.reviewDecision !== undefined ? summary.reviewDecision : snapshot?.reviewDecision,
  };
}

export const WatchedPullRequests = Html.component({
  name: "WatchedPullRequests",
  props: Schema.Struct({
    environmentId: EnvironmentId,
    threadId: ThreadId,
    tasks: Schema.Array(OrchestrationV2PendingBackgroundTask),
  }),
  model: Schema.Struct({ expanded: Schema.Boolean }),
  message: WatchedPullRequestsMessage,
  events: WatchedPullRequestsEvents,
  reads: { i18n: I18n },
  queries: {
    relations: {
      query: LiveThreadRelations,
      args: ({ props }) => ({ environmentId: props.environmentId, threadId: props.threadId }),
      restore: false,
    },
    // What the app already holds for each, as apps/web's sharedPullRequestSummaryAtom; the link's
    // snapshot stands in until then.
    summaries: {
      queryMany: CachedPullRequestSummary,
      args: ({ props, queries }) => {
        const relations = Option.getOrNull(AsyncResult.value(queries.relations));
        if (relations === null) return [];
        return linksOf(relations).map((link) => ({
          environmentId: props.environmentId,
          projectId: relations.projectId,
          host: link.host,
          repository: link.repository,
          number: link.number,
        }));
      },
      restore: false,
    },
  },
})
  .make({
    init: () => ({ expanded: true }),
    update: {
      PressedToggle: ($) => $.evolve({ expanded: !$.model.expanded }),
      PressedOpen: ($, event) =>
        $.emit(WatchedPullRequestsEvents.RequestedOpenChangeRequest(event)),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const relations = Option.getOrNull(AsyncResult.value(h.queries.relations));
      const links = new Map(
        (relations === null ? [] : linksOf(relations)).map((link) => [
          pullRequestWatchTaskId(link),
          link,
        ]),
      );
      const summaryOf = (link: ThreadPullRequestLink) =>
        relations === null
          ? null
          : Option.match(
              h.queries.summaries.get({
                environmentId: h.props.environmentId,
                projectId: relations.projectId,
                host: link.host,
                repository: link.repository,
                number: link.number,
              }),
              {
                onNone: () => null,
                onSome: (entry) => Option.getOrNull(AsyncResult.value(entry.result)),
              },
            );
      const ranked = h.props.tasks
        .map((task) => {
          const link = links.get(task.taskId);
          const pr = link === undefined ? null : watchDetails(link, summaryOf(link));
          return {
            task,
            link,
            pr,
            priority: pr === null ? Infinity : pullRequestAuthorPriority(pr),
          };
        })
        .toSorted((left, right) => left.priority - right.priority);
      const count = h.props.tasks.length;
      const remaining = count - WATCH_PREVIEW_LIMIT;
      const showRepository = new Set(ranked.map((row) => row.link?.repository)).size > 1;
      const visible = model.expanded ? ranked : ranked.slice(0, WATCH_PREVIEW_LIMIT);
      return h.section.children(
        h.div.class("flex min-h-7 items-center justify-between gap-2 px-2").children(
          h.h3.class("text-sm font-bold").children(
            m(
              msg`${plural(
                { count },
                {
                  one: part`Watching ${{ count }} pull request`,
                  other: part`Watching ${{ count }} pull requests`,
                },
              )}`,
            ),
          ),
          remaining > 0 &&
            h.span.class("shrink-0 text-xs").children(
              InlineButton(h, {
                tone: "muted",
                onPress: WatchedPullRequestsMessage.PressedToggle(),
              })
                .attr("aria-expanded", model.expanded ? "true" : "false")
                .children(
                  model.expanded ? m(msg("Show less")) : m(msg`Show ${{ count: remaining }} more`),
                ),
            ),
        ),
        visible.map(({ task, link, pr }) => {
          if (link === undefined || pr === null) {
            return h.div.key(task.taskId).class("px-2 py-1.5 text-sm").children(task.description);
          }
          const title = pr.title ?? `${link.repository} #${link.number}`;
          const stateLabel = pullRequestStateLabel(pr.state, pr.isDraft, m);
          const review =
            pr.reviewDecision === null || pr.reviewDecision === undefined
              ? null
              : reviewDecisionPresentation(pr.reviewDecision);
          const status =
            pr.state !== "open"
              ? null
              : pr.mergeability === "conflicting" && pr.baseBranch !== undefined
                ? h.span
                    .class("text-destructive-foreground")
                    .children(m(msg`Conflicts with ${{ baseBranch: pr.baseBranch }}`))
                : review === null
                  ? null
                  : h.span.class(review.tone).children(m(review.label));
          const ask = PanelAsk.OpenPullRequest({
            host: link.host,
            repository: link.repository,
            number: link.number,
          });
          const reference =
            relations === null || pr.state !== "open" || pr.checksState == null
              ? null
              : {
                  environmentId: h.props.environmentId,
                  projectId: relations.projectId,
                  host: link.host,
                  repository: link.repository,
                  number: link.number,
                };
          const row = Tooltip.Trigger(h, {
            key: task.taskId,
            side: "top",
            align: "center",
            sideOffset: 4,
            variant: "glass",
            popupClass: "max-w-80",
            label: h.div
              .class("grid gap-1 text-left text-xs [overflow-wrap:anywhere] whitespace-normal")
              .children(
                h.span.class("font-medium").children(title),
                h.span
                  .class("text-muted-foreground")
                  .children(
                    `${link.repository} #${link.number}`,
                    pr.title === undefined ? null : ` · ${stateLabel}`,
                  ),
                pr.baseBranch !== undefined &&
                  pr.headBranch !== undefined &&
                  h.span.children(`${pr.baseBranch} ← ${pr.headBranch}`),
                pr.author !== undefined &&
                  h.span.class("text-muted-foreground").children(`@${pr.author}`),
              ),
            render: (trigger) =>
              PlainButton(h, { element: trigger(h.button) })
                .on("click", ({ meta, ctrl, shift, alt }) =>
                  WatchedPullRequestsMessage.PressedOpen({
                    url: link.url,
                    ask,
                    external: meta || ctrl || shift || alt,
                  }),
                )
                .attr("aria-description", stateLabel)
                .class(INLINE_PRIMARY)
                .children(
                  PullRequestStateGlyph(h, pr, m),
                  h.span
                    .class(
                      "flex min-w-0 flex-1 items-center gap-x-3 max-sm:flex-col max-sm:items-start max-sm:gap-y-0.5",
                    )
                    .children(
                      h.span
                        .class("flex min-w-0 items-baseline gap-2 max-sm:w-full sm:flex-1")
                        .children(
                          h.span
                            .class(
                              `min-w-0 max-sm:line-clamp-2 max-sm:leading-4 max-sm:[overflow-wrap:anywhere] max-sm:whitespace-normal sm:truncate ${LABEL}`,
                            )
                            .attr("dir", textDirection(title))
                            .children(title),
                          showRepository &&
                            pr.title !== undefined &&
                            h.span
                              .class(
                                "max-w-1/3 shrink-0 truncate text-xs font-normal text-muted-foreground",
                              )
                              .children(link.repository),
                        ),
                      h.span
                        .class(
                          "flex max-w-full items-center gap-3 text-xs font-normal text-muted-foreground empty:hidden sm:max-w-1/2",
                        )
                        .children(
                          pr.additions !== undefined &&
                            pr.deletions !== undefined &&
                            DiffStat(
                              h,
                              m,
                              { additions: pr.additions, deletions: pr.deletions },
                              "shrink-0 font-mono sm:order-last",
                            ),
                          status !== null && h.span.class("truncate").children(status),
                        ),
                    ),
                ),
          });
          return h.div
            .key(task.taskId)
            .class(SPLIT)
            .children(
              row,
              reference !== null &&
                pr.checksState != null &&
                ChecksPopover(h, {
                  key: `checks:${task.taskId}`,
                  checksState: pr.checksState,
                  reference,
                  variant: "count",
                  align: "end",
                  triggerClass: INLINE_META,
                }),
            );
        }),
      );
    },
  })
  .pipe(Component.provide([LiveThreadRelations.layer, CachedPullRequestSummary.layer]));

const linksOf = (relations: {
  readonly current: ThreadPullRequestLink | null;
  readonly others: ReadonlyArray<ThreadPullRequestLink>;
}) => (relations.current === null ? relations.others : [relations.current, ...relations.others]);
