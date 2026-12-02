import { Command, Component, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { PullRequestReviewGuideResult } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { msg, plural, part } from "gt-i18n";
import * as Schema from "effect/Schema";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { MountWordsMarkdown } from "../../lib/wordsMarkdown.ts";
import * as SourceControlApi from "../../services/SourceControlApi.ts";
import { Alert, Badge, Button, Empty, Spinner } from "../../ui/index.ts";
import { CARD_CLASS, formatShortDate, MUTED, SECTION_TITLE_CLASS } from "./presentation.ts";
import { PullRequestRefArgs, toPullRequestRef } from "./pullRequestRef.ts";

export const PullRequestGuideTabProps = Schema.Struct({
  reference: PullRequestRefArgs,
  theme: Schema.Literals(["dark", "light"]),
  headSha: Schema.NullOr(Schema.String),
  title: Schema.String,
  url: Schema.String,
});
export type PullRequestGuideTabProps = typeof PullRequestGuideTabProps.Type;

export const PullRequestGuideTabModel = Schema.Struct({
  loading: Schema.Boolean,
  writing: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  result: Schema.NullOr(PullRequestReviewGuideResult),
});
export type PullRequestGuideTabModel = typeof PullRequestGuideTabModel.Type;

export const PullRequestGuideTabMessage = UiSchema.TaggedEnum({
  SucceededLoadGuide: { result: PullRequestReviewGuideResult },
  FailedLoadGuide: { message: Schema.String },
  PressedWriteGuide: {},
  PressedRefreshGuide: {},
  PressedAskQuestion: { question: Schema.String },
});
export type PullRequestGuideTabMessage = typeof PullRequestGuideTabMessage.Type;

export const PullRequestGuideTabEvents = UiSchema.TaggedEnum({
  RequestedAsk: { prompt: Schema.String },
});
export type PullRequestGuideTabEvents = typeof PullRequestGuideTabEvents.Type;

const GUIDE_POLL = "3 seconds";

class LoadGuide extends Command.Service<LoadGuide>()("pullRequests/LoadGuide", {
  args: {
    reference: PullRequestRefArgs,
    write: Schema.Boolean,
    /** Waits first, to check on a guide the server is still writing. */
    poll: Schema.Boolean,
  },
  success: PullRequestGuideTabMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ reference, write, poll }) => {
        const ref = toPullRequestRef(reference);
        const read = write
          ? api.generatePullRequestReviewGuide(ref)
          : api.pullRequestReviewGuide(ref);
        return (poll ? Effect.sleep(GUIDE_POLL).pipe(Effect.andThen(read)) : read).pipe(
          Effect.match({
            onSuccess: (result) => PullRequestGuideTabMessage.SucceededLoadGuide({ result }),
            onFailure: (error) =>
              PullRequestGuideTabMessage.FailedLoadGuide({
                message: SourceControlApi.describeSourceControlError(error),
              }),
          }),
        );
      };
    }),
  );
}

const ATTENTION_LABEL = {
  tradeoff: msg("A tradeoff to weigh"),
  contract: msg("A contract to check"),
  product: msg("A product call"),
  risk: msg("A risk to judge"),
  accessibility: msg("An accessibility call"),
} as const;

export const PullRequestGuideTab = Html.component({
  name: "PullRequestGuideTab",
  props: PullRequestGuideTabProps,
  model: PullRequestGuideTabModel,
  message: PullRequestGuideTabMessage,
  events: PullRequestGuideTabEvents,
  reads: { i18n: { owner: I18n, optional: true } },
})
  .make({
    init: ($) =>
      $.set({ loading: true, writing: false, error: null, result: null }).run(
        LoadGuide.make({ reference: $.props.reference, write: false, poll: false }),
      ),
    update: {
      SucceededLoadGuide: ($, { result }) => {
        const running = result.run?._tag === "Running";
        const step = $.evolve({ loading: false, writing: running, error: null, result });
        return running
          ? step.run(LoadGuide.make({ reference: $.props.reference, write: false, poll: true }))
          : step;
      },
      FailedLoadGuide: ($, { message }) =>
        $.evolve({ loading: false, writing: false, error: message }),
      PressedWriteGuide: ($) =>
        $.evolve({ writing: true, error: null }).run(
          LoadGuide.make({ reference: $.props.reference, write: true, poll: false }),
        ),
      PressedRefreshGuide: ($) =>
        $.evolve({ loading: true, error: null }).run(
          LoadGuide.make({ reference: $.props.reference, write: false, poll: false }),
        ),
      PressedAskQuestion: ($, { question }) =>
        $.emit(
          PullRequestGuideTabEvents.RequestedAsk({
            prompt: `About pull request #${$.props.reference.number} (${$.props.title}, ${$.props.url}): ${question}`,
          }),
        ),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n?.locale);
      if (model.loading && model.result === null) {
        return h.div
          .class(`flex items-center justify-center gap-2 py-16 text-xs ${MUTED}`)
          .children(Spinner(h));
      }
      const result = model.result;
      const guide = result?.guide ?? null;
      const failed = result?.run?._tag === "Failed" ? result.run.detail : null;
      const stale = guide !== null && h.props.headSha !== null && guide.headSha !== h.props.headSha;
      const writeButton = Button(h, {
        variant: guide === null ? "default" : "outline",
        size: "compact",
        disabled: model.writing,
        onPress: PullRequestGuideTabMessage.PressedWriteGuide(),
      }).children(
        model.writing
          ? m(msg("Writing guide..."))
          : guide === null
            ? m(msg("Write guide"))
            : m(msg("Rewrite guide")),
      );

      return h.div.class("flex flex-col gap-4").children(
        model.error ? Alert(h, { variant: "error", size: "sm" }).children(model.error) : null,
        failed
          ? Alert(h, { variant: "error", size: "sm" }).children(
              m(msg`${{ title: m(msg("Could not write a review guide")) }}. ${{ detail: failed }}`),
            )
          : null,
        guide === null
          ? Empty(h, {
              title: model.writing
                ? m(msg("Writing a review guide"))
                : m(msg("No review guide yet")),
              description: model.writing
                ? m(
                    msg(
                      "An agent is reading the change. A large one takes a few minutes. You can leave; you will be told when it is ready.",
                    ),
                  )
                : m(
                    msg(
                      "A guide is a tour of the change: stops through the code in reading order, with the calls only a maintainer can make.",
                    ),
                  ),
              children: [writeButton],
            })
          : [
              h.div.class("flex flex-wrap items-center justify-between gap-2").children(
                h.span
                  .class(`text-[11px] ${MUTED}`)
                  .children(
                    m(
                      msg`${plural({ count: guide.stops.length }, { one: part`${{ count: guide.stops.length }} stop`, other: part`${{ count: guide.stops.length }} stops` })}, written ${{ date: formatShortDate(guide.generatedAt) }} for ${{ sha: guide.headSha.slice(0, 7) }}`,
                    ),
                  ),
                h.div.class("flex items-center gap-2").children(
                  Button(h, {
                    variant: "ghost-muted",
                    size: "micro",
                    disabled: model.loading,
                    onPress: PullRequestGuideTabMessage.PressedRefreshGuide(),
                  }).children(m(msg("Refresh"))),
                  writeButton,
                ),
              ),
              stale
                ? Alert(h, { variant: "warning", size: "sm" }).children(
                    m(msg("Written before the latest push.")),
                  )
                : null,
              h.ol.class("flex flex-col gap-3").children(
                guide.stops.map((stop, index) =>
                  h.li
                    .key(`${index}:${stop.title}`)
                    .class(`${CARD_CLASS} flex flex-col gap-2 p-4`)
                    .children(
                      h.div.class("flex items-start gap-2").children(
                        Badge(h, { variant: "secondary", size: "sm" }).children(String(index + 1)),
                        h.h3
                          .class("min-w-0 flex-1 text-sm font-medium text-foreground")
                          .children(stop.title),
                        stop.attention
                          ? Badge(h, {
                              variant: stop.attention.kind === "risk" ? "warning" : "info",
                              size: "sm",
                            })
                              .attr("title", stop.attention.note)
                              .children(m(ATTENTION_LABEL[stop.attention.kind]))
                          : null,
                      ),
                      h.div
                        .key(`guide:${index}:${h.props.theme}`)
                        .class(
                          "t3-words-markdown t3-chat-markdown w-full min-w-0 [word-break:break-word]",
                        )
                        .onMount(
                          MountWordsMarkdown({ markdown: stop.summary, theme: h.props.theme }),
                        )
                        .children(stop.summary),
                      stop.attention
                        ? h.p.class("text-[11px] text-warning").children(stop.attention.note)
                        : null,
                      stop.files.length > 0
                        ? h.div.class("flex flex-col gap-0.5").children(
                            h.span.class(SECTION_TITLE_CLASS).children(m(msg("Files"))),
                            stop.files.map((file) =>
                              h.p
                                .key(file.path)
                                .class("text-[11px]")
                                .children(
                                  h.code.class("font-mono text-foreground").children(file.path),
                                  file.note ? h.span.class(MUTED).children(` ${file.note}`) : null,
                                ),
                            ),
                          )
                        : null,
                      stop.excerpts.length > 0
                        ? h.div.class("flex flex-col gap-0.5").children(
                            h.span.class(SECTION_TITLE_CLASS).children(m(msg("Look at"))),
                            stop.excerpts.map((excerpt, excerptIndex) =>
                              h.p
                                .key(`${excerpt.path}:${excerptIndex}`)
                                .class("text-[11px]")
                                .children(
                                  h.code
                                    .class("font-mono text-foreground")
                                    .children(
                                      excerpt.side === "old"
                                        ? m(
                                            msg`${{ location: `${excerpt.path}:${excerpt.start}${excerpt.end > excerpt.start ? `-${excerpt.end}` : ""}` }} (old)`,
                                          )
                                        : `${excerpt.path}:${excerpt.start}${excerpt.end > excerpt.start ? `-${excerpt.end}` : ""}`,
                                    ),
                                  excerpt.caption
                                    ? h.span.class(MUTED).children(` ${excerpt.caption}`)
                                    : null,
                                ),
                            ),
                          )
                        : null,
                      stop.questions.length > 0
                        ? h.div.class("flex flex-col gap-1").children(
                            h.span
                              .class(SECTION_TITLE_CLASS)
                              .children(m(msg("Questions to consider"))),
                            stop.questions.map((question) =>
                              h.div
                                .key(question)
                                .class("flex items-center justify-between gap-2 text-xs")
                                .children(
                                  h.span.class("text-foreground").children(question),
                                  Button(h, {
                                    variant: "ghost-muted",
                                    size: "micro",
                                    onPress: PullRequestGuideTabMessage.PressedAskQuestion({
                                      question,
                                    }),
                                  })
                                    .attr("aria-label", `${m(msg("Ask an agent: "))}${question}`)
                                    .children(m(msg("Ask"))),
                                ),
                            ),
                          )
                        : null,
                    ),
                ),
              ),
            ],
      );
    },
  })
  .pipe(Component.provide(LoadGuide.layer));
