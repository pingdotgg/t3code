import { Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { resolvePullRequestPreviewTarget } from "@t3tools/client-runtime/change-request-links";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { textDirection } from "@t3tools/shared/textDirection";
import { EnvironmentId, ThreadId, type PullRequestActor } from "@t3tools/contracts";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { CircleCheck, CircleX, MessageSquare } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import type { ShellState } from "../../model.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { LinkUrlTooltip } from "../../lib/markdown/linkUrlTooltip.ts";
import { formatRelativeTimeLabel } from "../../lib/time.ts";
import { GetPullRequestActivity } from "../../queries/GetPullRequestActivity.ts";
import { GetPullRequestPreview } from "../../queries/GetPullRequestPreview.ts";
import { LiveShells } from "../../queries/LiveShells.ts";
import { Badge, LucideIcon, PreviewCard } from "../../ui/index.ts";
import { interleave, part as slot } from "../workflows/workflowUi.ts";
import { ActorAvatar, PullRequestStateGlyph, pullRequestStateLabel } from "./presentation.ts";
import {
  linkNamesSubject,
  type PullRequestLinkSubject,
  type PullRequestReviewOutcome,
  pullRequestLinkSubject,
  pullRequestReviewOutcome,
} from "./pullRequestLinkSubject.ts";

export const PullRequestLinkCardEvents = UiSchema.TaggedEnum({
  EnteredCard: {},
  LeftCard: {},
  RequestedClose: {},
});
export type PullRequestLinkCardEvents = typeof PullRequestLinkCardEvents.Type;

const Message = UiSchema.TaggedEnum({
  EnteredCard: {},
  LeftCard: {},
  RequestedClose: {},
});

const REVIEW_OUTCOME = {
  approved: {
    label: msg({ context: "review outcome" })`Approved`,
    icon: CircleCheck,
    variant: "success",
  },
  "changes-requested": { label: msg("Changes requested"), icon: CircleX, variant: "error" },
  dismissed: { label: msg("Review dismissed"), icon: MessageSquare, variant: "outline" },
} as const;

const actorLabel = (actor: PullRequestActor | null | undefined) => actor?.login ?? "ghost";

function OutcomeBadge<Msg>(h: Html.H<Msg>, outcome: PullRequestReviewOutcome, m: M) {
  const presentation = REVIEW_OUTCOME[outcome];
  return Badge(h, { variant: presentation.variant, size: "sm" })
    .class("shrink-0")
    .children(
      h.span
        .class("inline-flex items-baseline gap-1")
        .children(
          LucideIcon(h, presentation.icon, { size: 12 }).attr("class", "size-3 self-center"),
          h.span.children(m(presentation.label)),
        ),
    );
}

function LinkedComment<Msg>(
  h: Html.H<Msg>,
  subject: Extract<PullRequestLinkSubject, { kind: "comment" }>,
  m: M,
) {
  const outcome = pullRequestReviewOutcome(subject.reviewState);
  const author = h.span
    .class("min-w-0 truncate font-medium text-foreground")
    .children(actorLabel(subject.author));
  return h.div
    .class("mt-2 min-w-0")
    .children(
      h.div
        .class("flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground")
        .children(
          ActorAvatar(h, subject.author, 16),
          outcome === null
            ? interleave(m(msg`${{ name: slot("name") }} commented`), { name: author }).map(
                (piece) =>
                  typeof piece === "string" ? h.span.class("shrink-0").children(piece) : piece,
              )
            : [author, OutcomeBadge(h, outcome, m)],
          h.span.attr("aria-hidden", "true").children("·"),
          h.span
            .class("shrink-0")
            .children(formatRelativeTimeLabel(subject.createdAt, Date.now(), m)),
        ),
      subject.excerpt === null
        ? null
        : h.p
            .attr("dir", textDirection(subject.excerpt))
            .class("mt-1.5 line-clamp-4 text-xs leading-relaxed text-foreground text-pretty")
            .children(subject.excerpt),
    );
}

function LinkedCommit<Msg>(
  h: Html.H<Msg>,
  commit: Extract<PullRequestLinkSubject, { kind: "commit" }>["commit"],
  m: M,
) {
  const author = commit.authors?.[0];
  return h.div
    .class("mt-2 min-w-0")
    .children(
      h.p
        .class("text-sm font-medium leading-snug text-foreground text-pretty")
        .children(commit.messageHeadline),
      h.div
        .class("mt-1.5 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground")
        .children(
          h.code.class("shrink-0 font-mono").children(commit.oid.slice(0, 7)),
          author === undefined
            ? null
            : [
                h.span.attr("aria-hidden", "true").children("·"),
                ActorAvatar(h, author, 16),
                h.span.class("min-w-0 truncate").children(actorLabel(author)),
              ],
          h.span.attr("aria-hidden", "true").children("·"),
          h.span
            .class("shrink-0")
            .children(formatRelativeTimeLabel(commit.committedDate, Date.now(), m)),
        ),
    );
}

const Props = Schema.Struct({
  url: Schema.String,
  /** The hovered link's element id, which the card sits against. */
  anchorId: Schema.String,
  environmentId: EnvironmentId,
  /** The message's thread, whose project names a pull request on a host without a repository. */
  threadId: Schema.optional(ThreadId),
});

/**
 * apps/web's PullRequestLinkPreview: a pull request link's hover card, with its repository,
 * number, state and title, or the comment or commit the link names. It shows once the host
 * answers; a pull request no project can read, or whose preview failed, shows the link's URL.
 */
const PullRequestLinkCardBase = Html.component({
  name: "PullRequestLinkCard",
  props: Props,
  model: Schema.Struct({}),
  message: Message,
  events: PullRequestLinkCardEvents,
  reads: { i18n: I18n },
  queries: {
    shell: {
      query: LiveShells,
      args: ({ props }) => ({ environmentId: props.environmentId }),
      restore: false,
    },
    preview: {
      query: GetPullRequestPreview,
      args: ({ props, queries }) => {
        const target = targetOf(props, Option.getOrNull(AsyncResult.value(queries.shell)));
        return target === null
          ? undefined
          : { environmentId: target.environmentId, ...target.input };
      },
    },
    activity: {
      query: GetPullRequestActivity,
      args: ({ props, queries }) => {
        const target = linkNamesSubject(props.url)
          ? targetOf(props, Option.getOrNull(AsyncResult.value(queries.shell)))
          : null;
        return target === null
          ? undefined
          : { environmentId: target.environmentId, ...target.input };
      },
    },
  },
}).make({
  init: () => ({}),
  update: {
    EnteredCard: ($) => $.emit(PullRequestLinkCardEvents.EnteredCard()),
    LeftCard: ($) => $.emit(PullRequestLinkCardEvents.LeftCard()),
    RequestedClose: ($) => $.emit(PullRequestLinkCardEvents.RequestedClose()),
  },
  view: (h) => {
    const preview = Option.getOrNull(AsyncResult.value(h.queries.preview));
    if (preview === null) {
      const shell = Option.getOrNull(AsyncResult.value(h.queries.shell));
      // apps/web: a link no project can read, or whose preview failed, shows its URL instead.
      const unreadable =
        AsyncResult.isFailure(h.queries.preview) ||
        (shell !== null && targetOf(h.props, shell) === null);
      return unreadable
        ? LinkUrlTooltip(h, {
            url: h.props.url,
            anchorId: h.props.anchorId,
            onClose: Message.RequestedClose(),
          })
        : h.span.attr("hidden", "");
    }
    const m = messagesFor(h.reads.i18n.locale);
    const activity = Option.getOrNull(AsyncResult.value(h.queries.activity));
    const subject = activity === null ? null : pullRequestLinkSubject(h.props.url, activity);
    const author = preview.author;
    const authorLabel =
      author === null
        ? "ghost"
        : author.name && author.name !== author.login
          ? `${author.name} (@${author.login})`
          : author.login;
    return PreviewCard.Root(h, {
      key: `pull-request-link:${h.props.anchorId}`,
      props: { open: true, anchor: h.props.anchorId, side: "bottom", align: "center" },
      onEmit: (event) => (event._tag === "RequestedClose" ? Message.RequestedClose() : undefined),
      view: (previewCard) =>
        h.div.class("contents").children(
          PreviewCard.Content(h, previewCard, {
            popupClass: "w-80 max-w-[calc(100vw-2rem)]",
            children: [
              h.div
                .class("min-w-0")
                .on("pointerenter", Message.EnteredCard())
                .on("pointerleave", Message.LeftCard())
                .children(
                  h.div
                    .class("flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground")
                    .children(
                      h.span.class("min-w-0 truncate").children(preview.repository),
                      h.span.class("shrink-0").children(`#${preview.number}`),
                      h.span.attr("aria-hidden", "true").children("·"),
                      h.span
                        .class("inline-flex shrink-0 items-center gap-1")
                        .children(
                          PullRequestStateGlyph(h, preview, m, 12),
                          pullRequestStateLabel(preview.state, preview.isDraft, m),
                        ),
                    ),
                  subject?.kind === "comment"
                    ? LinkedComment(h, subject, m)
                    : subject?.kind === "commit"
                      ? LinkedCommit(h, subject.commit, m)
                      : h.p
                          .class(
                            "mt-1 text-sm font-medium leading-snug text-foreground text-pretty",
                          )
                          .children(preview.title),
                  subject !== null
                    ? null
                    : h.div
                        .class(
                          "mt-2 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground",
                        )
                        .children(
                          ActorAvatar(h, author, 16),
                          h.span.class("min-w-0 truncate").children(authorLabel),
                          h.span.attr("aria-hidden", "true").children("·"),
                          h.span
                            .class("shrink-0")
                            .children(
                              m(
                                msg`opened ${{ time: formatRelativeTimeLabel(preview.createdAt, Date.now(), m) }}`,
                              ),
                            ),
                        ),
                ),
            ],
          }),
        ),
    });
  },
});

function targetOf(props: typeof Props.Type, state: ShellState | null) {
  if (state === null) return null;
  const url = sourceControlClients.changeRequestUrlFromReferenceAutolink(props.url) ?? props.url;
  return resolvePullRequestPreviewTarget({
    environmentId: props.environmentId,
    projects: state.projects,
    pullRequestsEnabled: true,
    url,
    projectId: state.threads.find((thread) => thread.id === props.threadId)?.projectId,
  });
}

export const PullRequestLinkCard = PullRequestLinkCardBase.pipe(
  Component.provide(
    Layer.mergeAll(GetPullRequestPreview.layer, GetPullRequestActivity.layer, LiveShells.layer),
  ),
);
