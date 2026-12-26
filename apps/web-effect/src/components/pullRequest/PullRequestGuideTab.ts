import { textDirection } from "@t3tools/shared/textDirection";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlSubscription from "effect/ui/html/HtmlSubscription";
import {
  letterStopNotes,
  stepTourPosition,
  stopFilePaths,
  stopSubline,
} from "@t3tools/client-runtime/review-guide-tour";
import {
  PullRequestReviewGuideResult,
  PullRequestReviewGuideStop,
} from "@t3tools/contracts/pullRequestReviewGuide";
import * as Effect from "effect/Effect";
import { msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";
import * as Schema from "effect/Schema";
import {
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Eye,
  File,
  MessageCircleQuestion,
  MessageSquare,
  ScrollText,
  TriangleAlert,
} from "lucide";

import { PatchFile, splitPatchByFile } from "../../domain/patch.ts";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import {
  patchReviewComment,
  RenderReviewDiff,
  type ReviewLineEvent,
} from "../../lib/pierreDiff.ts";
import { ReviewCommentContext } from "../panel/reviewCommentContext.ts";
import { WordsMarkdown } from "../../lib/wordsMarkdown.ts";
import * as SourceControlApi from "../../services/SourceControlApi.ts";
import {
  Alert,
  Badge,
  Button,
  Kbd,
  LucideIcon,
  PlainButton,
  Spinner,
  Toast,
  Tooltip,
} from "../../ui/index.ts";
import {
  excerptPatch,
  GuideProgress,
  guideProgressKey,
  ReadGuideProgress,
  SaveGuideProgress,
} from "./guideTour.ts";
import { interleave, part as slot } from "../workflows/workflowUi.ts";
import { DiffStat, MUTED } from "./presentation.ts";
import { toReviewComment } from "./PullRequestCodeTab.ts";
import { findReviewPosition } from "./pullRequestRef.ts";
import { PullRequestMarkdownTextarea } from "./PullRequestMarkdownTextarea.ts";
import { PendingReviewComment } from "./pullRequestDetailSchema.ts";
import {
  PullRequestCompletionScope,
  PullRequestRefArgs,
  toPullRequestRef,
} from "./pullRequestRef.ts";

export const PullRequestGuideTabProps = Schema.Struct({
  reference: PullRequestRefArgs,
  theme: Schema.Literals(["dark", "light"]),
  headSha: Schema.NullOr(Schema.String),
  title: Schema.String,
  url: Schema.String,
  /** The viewer may submit a review, so the last stop offers Finish review. */
  canFinishReview: Schema.optional(Schema.Boolean),
  /** apps/web's ExcerptCommenting: the viewer may comment on lines, and on line ranges. */
  canInlineComment: Schema.optional(Schema.Boolean),
  canRangeComment: Schema.optional(Schema.Boolean),
  /** What `@`, `#` and `!` complete in its comment box; null completes nothing. */
  completionScope: Schema.optional(Schema.NullOr(PullRequestCompletionScope)),
  /** How many comments the review holds, for a new comment's id. */
  pendingCount: Schema.optional(Schema.Number),
});
export type PullRequestGuideTabProps = typeof PullRequestGuideTabProps.Type;

export const PullRequestGuideTabModel = Schema.Struct({
  loading: Schema.Boolean,
  writing: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  result: Schema.NullOr(PullRequestReviewGuideResult),
  /** apps/web's tour progress: the stop shown and the stops read. */
  position: Schema.Number,
  seen: Schema.Array(Schema.Number),
  /** The tour whose saved progress was read, so a reload of the same one keeps the reader's place. */
  restoredKey: Schema.NullOr(Schema.String),
  /** The stop list on a narrow panel, where the rail folds under the stop header. */
  railOpen: Schema.Boolean,
  /** The guide's files read from the pull request's diff so far, and where reading stopped. */
  diffFiles: Schema.Array(PatchFile),
  diffCursor: Schema.NullOr(Schema.String),
  diffDone: Schema.Boolean,
  diffLoading: Schema.Boolean,
  diffError: Schema.NullOr(Schema.String),
  /** "Also in this stop" files opened to their diff. */
  openFiles: Schema.Array(Schema.String),
  /** A comment being written on an excerpt's lines, in its stop. */
  draft: Schema.NullOr(
    Schema.Struct({
      excerpt: Schema.String,
      path: Schema.String,
      side: Schema.Literals(["left", "right"]),
      start: Schema.Number,
      end: Schema.Number,
      body: Schema.String,
    }),
  ),
  commentError: Schema.NullOr(Schema.String),
});
export type PullRequestGuideTabModel = typeof PullRequestGuideTabModel.Type;

export const PullRequestGuideTabMessage = UiSchema.TaggedEnum({
  SucceededLoadGuide: { result: PullRequestReviewGuideResult },
  PressedExcerptGutter: {
    excerpt: Schema.String,
    path: Schema.String,
    side: Schema.Literals(["left", "right"]),
    start: Schema.Number,
    end: Schema.Number,
    /** A finished line selection, which says why lines outside the diff take no comment. */
    selected: Schema.optionalKey(Schema.Boolean),
  },
  UpdatedDraftBody: { value: Schema.String },
  PressedCancelDraft: {},
  PressedAddToReview: {},
  PressedAskAgent: {},
  SucceededBuildLineComment: {
    comment: Schema.NullOr(ReviewCommentContext),
    request: Schema.String,
  },
  RestoredProgress: { key: Schema.String, progress: Schema.NullOr(GuideProgress) },
  FailedLoadGuide: { message: Schema.String },
  PressedWriteGuide: {},
  PressedRefreshGuide: {},
  PressedAskQuestion: { question: Schema.String },
  SelectedStop: { index: Schema.Number },
  PressedStep: { delta: Schema.Literals([1, -1]) },
  ToggledRail: {},
  ToggledFile: { path: Schema.String },
  PressedFinishReview: {},
  PressedOpenFile: { path: Schema.String },
  SucceededLoadGuideDiff: {
    files: Schema.Array(PatchFile),
    nextCursor: Schema.NullOr(Schema.String),
  },
  FailedLoadGuideDiff: { message: Schema.String },
});
export type PullRequestGuideTabMessage = typeof PullRequestGuideTabMessage.Type;

export const PullRequestGuideTabEvents = UiSchema.TaggedEnum({
  /** apps/web's onAskAboutStop: the reader's question at a stop, or none to write one there. */
  RequestedAskAboutStop: {
    index: Schema.Number,
    stop: PullRequestReviewGuideStop,
    question: Schema.String,
  },
  /** apps/web's onAskAboutLines: the reader's request about lines they selected in an excerpt. */
  RequestedAskAboutLines: { comment: ReviewCommentContext, request: Schema.String },
  /** The tour's last stop: open the review composer, as apps/web's Finish review does. */
  RequestedFinishReview: {},
  /** An excerpt or file asked to be read in the Code tab. */
  RequestedOpenFile: { path: Schema.String },
  /** A comment on an excerpt's lines joins the pending review, as the Code tab's do. */
  AddedPendingComment: { comment: PendingReviewComment },
});
export type PullRequestGuideTabEvents = typeof PullRequestGuideTabEvents.Type;

const GUIDE_POLL = "3 seconds";

/** apps/web's GuideCommentDraft ask: the selected lines as a review comment carrying the request. */
export class BuildGuideLineComment extends Command.Service<BuildGuideLineComment>()(
  "pullRequests/BuildGuideLineComment",
  {
    args: {
      path: Schema.String,
      patch: Schema.String,
      side: Schema.Literals(["left", "right"]),
      start: Schema.Number,
      end: Schema.Number,
      request: Schema.String,
    },
    success: PullRequestGuideTabMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ path, patch, side, start, end, request }) => {
      const lineSide = side === "left" ? "deletions" : "additions";
      return patchReviewComment({
        id: `pull-request-guide:${path}:${lineSide}:${start}:${lineSide}:${end}`,
        sectionId: `pull-request-guide:${path}`,
        // oxlint-disable-next-line t3code/no-untranslated-copy -- context title sent to the agent
        sectionTitle: "Review guide",
        filePath: path,
        patch,
        range: { start, side: lineSide, end, endSide: lineSide },
        text: request,
      }).pipe(
        Effect.map((comment) =>
          PullRequestGuideTabMessage.SucceededBuildLineComment({ comment, request }),
        ),
      );
    }),
  );
}

export class LoadGuide extends Command.Service<LoadGuide>()("pullRequests/LoadGuide", {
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

/** One page of the pull request's diff, for the files the tour's stops point at. */
export class LoadGuideDiff extends Command.Service<LoadGuideDiff>()("pullRequests/LoadGuideDiff", {
  args: { reference: PullRequestRefArgs, cursor: Schema.NullOr(Schema.String) },
  success: PullRequestGuideTabMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ reference, cursor }) =>
        api
          .pullRequestDiff({
            ...toPullRequestRef(reference),
            ...(cursor === null ? {} : { cursor }),
          })
          .pipe(
            Effect.match({
              onSuccess: (page) =>
                PullRequestGuideTabMessage.SucceededLoadGuideDiff({
                  files: splitPatchByFile(page.patch),
                  nextCursor: page.nextCursor,
                }),
              onFailure: (error) =>
                PullRequestGuideTabMessage.FailedLoadGuideDiff({
                  message: SourceControlApi.describeSourceControlError(error),
                }),
            }),
          );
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

type Model = PullRequestGuideTabModel;

const guideOf = (model: Model) => model.result?.guide ?? null;

/** Saves where the reader is in the tour, as apps/web's run store keeps it. */
const saveProgress = (model: Model) =>
  model.restoredKey === null
    ? []
    : [
        SaveGuideProgress.make({
          key: model.restoredKey,
          progress: { position: model.position, seen: model.seen },
        }),
      ];

/** The stop shown, kept inside the tour when it shrinks. */
const positionOf = (model: Model) => {
  const count = guideOf(model)?.stops.length ?? 0;
  return Math.max(Math.min(model.position, count - 1), 0);
};

/** Whether the shown stop still needs a file the diff hasn't answered yet. */
const missingPaths = (model: Model) => {
  const stop = guideOf(model)?.stops[positionOf(model)];
  if (stop === undefined) return false;
  const loaded = new Set(model.diffFiles.map((file) => file.path));
  return stopFilePaths(stop).some((path) => !loaded.has(path));
};

/** apps/web's useGuideDiffFiles: read pages until the stop's files are in, or the diff ends. */
const readMoreDiff = (model: Model, reference: PullRequestRefArgs) =>
  !model.diffDone && !model.diffLoading && missingPaths(model)
    ? LoadGuideDiff.make({ reference, cursor: model.diffCursor })
    : null;

const markdown = (
  h: Html.H<PullRequestGuideTabMessage>,
  key: string,
  text: string,
  theme: "dark" | "light",
  className = "",
) =>
  WordsMarkdown(h, {
    key: `${key}:${theme}`,
    props: {
      markdown: text,
      theme,
      className:
        `t3-words-markdown t3-chat-markdown w-full min-w-0 [word-break:break-word] ${className}`.trim(),
    },
  });

const diffView = (
  h: Html.H<PullRequestGuideTabMessage>,
  key: string,
  fileName: string,
  diffStr: string,
  theme: "dark" | "light",
  /** The excerpt's id while its lines take comments, as apps/web's ExcerptCommenting. */
  commentable: string | null = null,
) =>
  h.div.class("t3-pierre-diff min-w-0 overflow-hidden rounded-lg border border-border/60").children(
    h.div.key(`${key}:${theme}:${commentable !== null}`).onMount(
      RenderReviewDiff({
        fileName,
        diffStr,
        theme,
        diffStyle: "unified",
        wrap: true,
        commentable: commentable !== null,
      }).pipe(
        Mount.map(({ range, selected }: ReviewLineEvent) =>
          commentable === null
            ? Component.noop
            : PullRequestGuideTabMessage.PressedExcerptGutter({
                excerpt: commentable,
                path: fileName,
                side: range.side === "deletions" ? "left" : "right",
                start: range.start,
                end: range.end,
                selected,
              }),
        ),
      ),
    ),
  );

function GuideRail(h: Html.H<PullRequestGuideTabMessage>, model: Model, m: M) {
  const stops = guideOf(model)?.stops ?? [];
  const position = positionOf(model);
  const seen = new Set(model.seen);
  return h.nav
    .attr("aria-label", m(msg("Review tour")))
    .class("flex min-h-0 flex-col gap-4")
    .children(
      h.p
        .class(`text-xs tabular-nums ${MUTED} @max-[56rem]/guide:hidden`)
        .children(
          m(
            msg`${plural({ total: stops.length }, { one: part`${{ reviewed: seen.size }} of ${{ total: stops.length }} read`, other: part`${{ reviewed: seen.size }} of ${{ total: stops.length }} read` })}`,
          ),
        ),
      h.ol.class("flex flex-col gap-0.5").children(
        stops.map((stop, index) =>
          h.li.key(String(index)).children(
            PlainButton(h, { onPress: PullRequestGuideTabMessage.SelectedStop({ index }) })
              .attr("aria-current", position === index ? "step" : undefined)
              .class(
                "flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                position === index
                  ? "bg-accent text-accent-foreground forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2 forced-colors:focus-visible:outline-4 forced-colors:focus-visible:-outline-offset-4"
                  : "hover:bg-accent/50",
              )
              .children(
                h.span
                  .class(
                    "flex size-5 shrink-0 items-center justify-center rounded-full border text-2xs tabular-nums",
                    seen.has(index)
                      ? "border-success/40 text-success-foreground"
                      : "border-border text-muted-foreground",
                  )
                  .children(
                    seen.has(index)
                      ? LucideIcon(h, Check, {
                          size: 12,
                          label: m(msg`Stop ${{ number: index + 1 }}, read`),
                        })
                      : String(index + 1),
                  ),
                h.span
                  .class("flex min-w-0 flex-col gap-0.5")
                  .children(
                    h.span.class("text-sm text-foreground").children(stop.title),
                    h.span
                      .class(`flex flex-wrap items-center gap-1.5 text-xs ${MUTED}`)
                      .children(
                        stop.attention !== null
                          ? Badge(h, { size: "sm", variant: "warning" }).children(
                              m(msg("Look closely")),
                            )
                          : null,
                        h.span.children(stopSubline(stop, m)),
                      ),
                  ),
              ),
          ),
        ),
      ),
    );
}

function GuideNotes(
  h: Html.H<PullRequestGuideTabMessage>,
  notes: ReturnType<typeof letterStopNotes>["lettered"],
  theme: "dark" | "light",
  m: M,
  className: string,
) {
  if (notes.length === 0) return null;
  return h.section.class("flex min-w-0 flex-col gap-2", className).children(
    h.h4
      .class("flex items-baseline justify-between gap-2 text-xs font-medium text-foreground")
      .children(
        m(msg("Notes on this stop")),
        h.span
          .class(`font-normal tabular-nums ${MUTED}`)
          .children(
            m(
              msg`${plural({ count: notes.length }, { one: part`${{ count: notes.length }} note`, other: part`${{ count: notes.length }} notes` })}`,
            ),
          ),
      ),
    h.ol.class("flex flex-col gap-3").children(
      notes.map(({ marker, note }) =>
        h.li
          .key(marker)
          .class("flex min-w-0 gap-2")
          .children(
            h.span
              .attr("aria-hidden", "true")
              .class(
                "inline-flex size-4.5 shrink-0 items-center justify-center rounded-full bg-info/16 font-medium text-3xs text-info-foreground tabular-nums",
              )
              .children(marker),
            h.div
              .class("flex min-w-0 flex-col gap-0.5")
              .children(
                h.p
                  .class("flex flex-wrap items-baseline gap-x-2 text-xs")
                  .children(
                    h.span.class("font-medium text-foreground").children(note.title),
                    h.span
                      .class(`truncate font-mono text-2xs ${MUTED}`)
                      .children(`${note.path.split("/").at(-1)}:${note.line}`),
                  ),
                note.body.trim() !== ""
                  ? h.div
                      .class(`text-xs ${MUTED}`)
                      .children(markdown(h, `note:${marker}`, note.body, theme))
                  : null,
              ),
          ),
      ),
    ),
  );
}

/**
 * apps/web's GuideCommentDraft: the comment joins the pending review, or goes to an agent; without
 * the right to comment, the lines can only be asked about.
 */
function ExcerptDraftForm(
  h: Html.H<PullRequestGuideTabMessage>,
  body: string,
  error: string | null,
  canComment: boolean,
  completionScope: PullRequestCompletionScope | null,
  id: string,
  m: M,
) {
  const empty = body.trim().length === 0;
  const askAgent = (variant: "outline" | undefined) =>
    Button(h, {
      ...(variant === undefined ? {} : { variant }),
      size: "compact",
      disabled: empty,
      onPress: PullRequestGuideTabMessage.PressedAskAgent(),
    }).children(m(msg("Ask agent")));
  return h.div.class("flex flex-col gap-2 rounded-lg border border-border/60 p-2").children(
    PullRequestMarkdownTextarea(h, {
      key: "excerpt-draft",
      props: {
        id,
        value: body,
        scope: completionScope,
        label: m(msg("Comment")),
        placeholder: canComment
          ? m(msg("Leave a comment"))
          : m(msg("Ask the agent about these lines…")),
        rows: 3,
        size: "sm",
      },
      onEmit: (event) =>
        event._tag === "ChangedValue"
          ? PullRequestGuideTabMessage.UpdatedDraftBody({ value: event.value })
          : undefined,
    }),
    error === null ? null : Alert(h, { variant: "error", size: "sm" }).children(error),
    h.div.class("flex justify-end gap-2").children(
      Button(h, {
        variant: "outline",
        size: "compact",
        onPress: PullRequestGuideTabMessage.PressedCancelDraft(),
      }).children(m(msg("Cancel"))),
      canComment ? askAgent("outline") : null,
      canComment
        ? Button(h, {
            size: "compact",
            disabled: empty,
            onPress: PullRequestGuideTabMessage.PressedAddToReview(),
          }).children(m(msg("Add to review")))
        : askAgent(undefined),
    ),
  );
}

function GuideStop(
  h: Html.H<PullRequestGuideTabMessage>,
  model: Model,
  props: PullRequestGuideTabProps,
  stop: PullRequestReviewGuideStop,
  m: M,
) {
  const guide = guideOf(model);
  const stops = guide?.stops ?? [];
  const index = positionOf(model);
  const theme = props.theme;
  const { lettered } = letterStopNotes(stop);
  const files = new Map(model.diffFiles.map((file) => [file.path, file]));
  const excerptPaths = new Set(stop.excerpts.map((excerpt) => excerpt.path));
  const otherFiles = stop.files.filter((file) => !excerptPaths.has(file.path));
  const loading = model.diffLoading || (!model.diffDone && missingPaths(model));
  const nextTitle = stops[index + 1]?.title ?? null;
  const stopOf = m(msg`Stop ${{ number: index + 1 }} of ${{ count: stops.length }}`);
  return h.div
    .class(
      "grid gap-8",
      lettered.length > 0 ? "@min-[90rem]/guide:grid-cols-[minmax(0,1fr)_20rem]" : "",
    )
    .children(
      h.article.class("flex min-w-0 flex-col gap-5").children(
        h.header.class("flex items-center justify-between gap-2").children(
          h.p.class(`text-xs tabular-nums ${MUTED} @max-[56rem]/guide:hidden`).children(stopOf),
          Button(h, {
            size: "xs",
            variant: "ghost-muted",
            onPress: PullRequestGuideTabMessage.ToggledRail(),
          })
            .attr("aria-expanded", model.railOpen ? "true" : "false")
            .class("@min-[56rem]/guide:hidden")
            .children(
              h.span.class("tabular-nums").children(stopOf),
              h.span
                .class(model.railOpen ? "rotate-180" : "")
                .children(LucideIcon(h, ChevronDown, { size: 14 })),
            ),
          h.div.class("flex items-center gap-1").children(
            Button(h, {
              size: "icon-xs",
              variant: "outline",
              disabled: index === 0,
              onPress: PullRequestGuideTabMessage.PressedStep({ delta: -1 }),
            })
              .attr("aria-label", m(msg("Previous stop")))
              .children(LucideIcon(h, ChevronUp, { size: 14 })),
            Button(h, {
              size: "icon-xs",
              variant: "outline",
              disabled: index === stops.length - 1,
              onPress: PullRequestGuideTabMessage.PressedStep({ delta: 1 }),
            })
              .attr("aria-label", m(msg("Next stop")))
              .children(LucideIcon(h, ChevronDown, { size: 14 })),
            h.span
              .attr("aria-hidden", "true")
              .class("ml-1 flex items-center gap-0.5 @max-[30rem]/guide:hidden")
              .children(Kbd(h, {}).children("J"), Kbd(h, {}).children("K")),
          ),
        ),
        model.railOpen
          ? h.div.class("pt-3 @min-[56rem]/guide:hidden").children(GuideRail(h, model, m))
          : null,
        h.div
          .class("flex max-w-[60rem] flex-col gap-2")
          .children(
            h.h2.class("text-lg font-semibold text-foreground").children(stop.title),
            stop.summary.trim() !== ""
              ? h.div
                  .class(`text-sm ${MUTED}`)
                  .children(markdown(h, `summary:${index}`, stop.summary, theme))
              : null,
          ),
        stop.attention !== null
          ? Alert(h, { variant: "info" }).children(
              h.div
                .class("flex gap-2")
                .children(
                  LucideIcon(h, Eye, { size: 16 }),
                  h.div
                    .class("flex min-w-0 flex-col gap-1")
                    .children(
                      h.p.class("font-medium").children(m(ATTENTION_LABEL[stop.attention.kind])),
                      markdown(h, `attention:${index}`, stop.attention.note, theme),
                    ),
                ),
            )
          : null,
        stop.excerpts.length > 0
          ? h.div.class("flex min-w-0 flex-col gap-4").children(
              stop.excerpts.map((excerpt, excerptIndex) => {
                const file = files.get(excerpt.path);
                const patch = file === undefined ? "" : excerptPatch(file, excerpt);
                const excerptId = `${index}:${excerptIndex}`;
                const draft = model.draft?.excerpt === excerptId ? model.draft : null;
                return h.figure
                  .key(
                    `${excerpt.path}:${excerpt.side}:${excerpt.start}-${excerpt.end}:${excerptIndex}`,
                  )
                  .class("flex min-w-0 flex-col gap-1.5")
                  .children(
                    excerpt.caption.trim() !== ""
                      ? h.figcaption.class(`text-xs ${MUTED}`).children(excerpt.caption)
                      : null,
                    patch !== ""
                      ? diffView(
                          h,
                          `excerpt:${index}:${excerptIndex}`,
                          excerpt.path,
                          patch,
                          theme,
                          excerptId,
                        )
                      : loading
                        ? h.p
                            .class(`rounded-lg border border-border/60 px-3 py-2 text-xs ${MUTED}`)
                            .children(m(msg`Loading ${{ path: excerpt.path }}...`))
                        : h.div
                            .class(
                              `flex items-center justify-between gap-3 rounded-lg border border-border/60 px-3 py-2 text-xs ${MUTED}`,
                            )
                            .children(
                              h.span
                                .class("min-w-0 truncate")
                                .children(
                                  m(
                                    msg`${{ path: excerpt.path }} lines ${{ start: excerpt.start }}-${{ end: excerpt.end }} are not in the loaded diff.`,
                                  ),
                                ),
                              Button(h, {
                                size: "xs",
                                variant: "outline",
                                onPress: PullRequestGuideTabMessage.PressedOpenFile({
                                  path: excerpt.path,
                                }),
                              }).children(m(msg("Open in Code"))),
                            ),
                    draft === null
                      ? null
                      : ExcerptDraftForm(
                          h,
                          draft.body,
                          model.commentError,
                          props.canInlineComment === true,
                          props.canInlineComment === true ? (props.completionScope ?? null) : null,
                          `pr-guide-excerpt-draft-${props.reference.repository}-${props.reference.number}`,
                          m,
                        ),
                  );
              }),
            )
          : null,
        GuideNotes(h, lettered, theme, m, "@min-[90rem]/guide:hidden"),
        otherFiles.length > 0
          ? h.section.class("flex flex-col gap-1.5").children(
              h.h3
                .class(`text-xs font-medium ${MUTED}`)
                .children(
                  stop.excerpts.length > 0
                    ? m(msg("Also in this stop"))
                    : m(msg("Files in this stop")),
                ),
              h.ul
                .class("flex flex-col overflow-hidden rounded-lg border border-border/60")
                .children(
                  otherFiles.map((entry) => {
                    const file = files.get(entry.path);
                    const open = model.openFiles.includes(entry.path);
                    return h.li
                      .key(entry.path)
                      .class("border-border/60 not-first:border-t")
                      .children(
                        PlainButton(h, {
                          onPress: PullRequestGuideTabMessage.ToggledFile({ path: entry.path }),
                        })
                          .attr("aria-expanded", open ? "true" : "false")
                          .class(
                            "flex w-full min-w-0 items-center gap-2 px-3 py-2 text-left text-xs outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                            // apps/web: an open row shows the whole path and its note on a line of its own.
                            open ? "flex-wrap" : "",
                          )
                          .children(
                            h.span
                              .class(`${MUTED} ${open ? "rotate-90" : ""}`)
                              .children(LucideIcon(h, ChevronRight, { size: 14 })),
                            h.span.class(MUTED).children(LucideIcon(h, File, { size: 14 })),
                            h.span
                              .class(
                                "min-w-0 truncate font-mono text-foreground",
                                open ? "sr-only" : "",
                              )
                              .children(entry.path),
                            open
                              ? h.span
                                  .attr("aria-hidden", "true")
                                  .class("block min-w-0 flex-1 font-mono text-foreground")
                                  .children(Tooltip.Path(h, entry.path))
                              : null,
                            entry.note !== undefined && entry.note.trim() !== ""
                              ? h.span
                                  .attr("dir", textDirection(entry.note))
                                  .class(
                                    `ml-auto min-w-0 ${MUTED}`,
                                    open
                                      ? "order-last basis-full pl-11 whitespace-normal wrap-anywhere"
                                      : "truncate @max-[30rem]/guide:hidden",
                                  )
                                  .children(entry.note)
                              : null,
                            file !== undefined ? DiffStat(h, m, file, "shrink-0 font-mono") : null,
                          ),
                        open
                          ? file !== undefined
                            ? diffView(h, `file:${entry.path}`, entry.path, file.diffStr, theme)
                            : h.p
                                .class(`px-3 py-2 text-xs ${MUTED}`)
                                .children(
                                  loading
                                    ? m(msg("Loading the diff..."))
                                    : m(msg("This file is not in the loaded diff.")),
                                )
                          : null,
                      );
                  }),
                ),
            )
          : null,
        h.section.class("flex flex-col gap-1.5").children(
          stop.questions.length > 0
            ? h.h3.class(`text-xs font-medium ${MUTED}`).children(m(msg("Questions to consider")))
            : null,
          h.div.class("flex flex-col items-start gap-1.5").children(
            stop.questions.map((question) =>
              PlainButton(h, {
                onPress: PullRequestGuideTabMessage.PressedAskQuestion({ question }),
              })
                .key(question)
                .class(
                  "flex min-w-0 items-start gap-2 rounded-lg border border-border/60 px-3 py-1.5 text-left text-sm text-foreground outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                )
                .children(
                  h.span.class(MUTED).children(LucideIcon(h, MessageCircleQuestion, { size: 14 })),
                  h.span.class("sr-only").children(m(msg("Ask an agent: "))),
                  h.span.children(question),
                ),
            ),
            Button(h, {
              size: "sm",
              variant: "ghost-muted",
              onPress: PullRequestGuideTabMessage.PressedAskQuestion({ question: "" }),
            }).children(
              LucideIcon(h, MessageCircleQuestion, { size: 14 }),
              m(msg("Ask about this stop")),
            ),
          ),
        ),
        h.footer
          .class("flex flex-wrap items-center justify-end gap-3 border-t border-border/60 pt-4")
          .children(
            nextTitle !== null
              ? Button(h, {
                  onPress: PullRequestGuideTabMessage.PressedStep({ delta: 1 }),
                })
                  .class("h-auto max-w-full whitespace-normal py-1.5 text-left")
                  .children(
                    h.span
                      .class("min-w-0 break-words")
                      .children(m(msg`Next: ${{ title: nextTitle }}`)),
                    LucideIcon(h, ArrowRight, { size: 14 }),
                  )
              : props.canFinishReview === true
                ? Button(h, { onPress: PullRequestGuideTabMessage.PressedFinishReview() }).children(
                    LucideIcon(h, MessageSquare, { size: 14 }),
                    m(msg("Finish review")),
                  )
                : null,
          ),
      ),
      lettered.length > 0
        ? h.aside
            .class(
              "hidden @min-[90rem]/guide:sticky @min-[90rem]/guide:top-4 @min-[90rem]/guide:block @min-[90rem]/guide:self-start",
            )
            .children(GuideNotes(h, lettered, theme, m, ""))
        : null,
    );
}

export const PullRequestGuideTab = Html.component({
  name: "PullRequestGuideTab",
  props: PullRequestGuideTabProps,
  model: PullRequestGuideTabModel,
  message: PullRequestGuideTabMessage,
  events: PullRequestGuideTabEvents,
  reads: { i18n: I18n },
})
  .make({
    init: ($) =>
      $.set({
        loading: true,
        writing: false,
        error: null,
        result: null,
        position: 0,
        seen: [],
        restoredKey: null,
        railOpen: false,
        diffFiles: [],
        diffCursor: null,
        diffDone: false,
        diffLoading: false,
        diffError: null,
        openFiles: [],
        draft: null,
        commentError: null,
      }).run(LoadGuide.make({ reference: $.props.reference, write: false, poll: false })),
    update: {
      SucceededLoadGuide: ($, { result }) => {
        const running = result.run?._tag === "Running";
        const step = $.evolve({ loading: false, writing: running, error: null, result });
        const more = readMoreDiff(step.model, $.props.reference);
        const polled = running
          ? step.run(LoadGuide.make({ reference: $.props.reference, write: false, poll: true }))
          : step;
        const loaded = more === null ? polled : polled.evolve({ diffLoading: true }).run(more);
        // A tour read before resumes at its stop; a new head commit is a new tour.
        const key =
          result.guide === null ? null : guideProgressKey($.props.reference, result.guide.headSha);
        return key === null || key === $.model.restoredKey
          ? loaded
          : loaded.run(
              ReadGuideProgress.make({ key }).pipe(
                Command.map((progress) =>
                  PullRequestGuideTabMessage.RestoredProgress({ key, progress }),
                ),
              ),
            );
      },
      RestoredProgress: ($, { key, progress }) => {
        const step = $.evolve({
          restoredKey: key,
          ...(progress === null ? { position: 0, seen: [] } : progress),
        });
        const more = readMoreDiff(step.model, $.props.reference);
        return more === null ? step : step.evolve({ diffLoading: true }).run(more);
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
      PressedAskQuestion: ($, { question }) => {
        const index = positionOf($.model);
        const stop = guideOf($.model)?.stops[index];
        return stop === undefined
          ? $
          : $.emit(PullRequestGuideTabEvents.RequestedAskAboutStop({ index, stop, question }));
      },
      SelectedStop: ($, { index }) => {
        const current = positionOf($.model);
        const step = $.evolve({
          position: index,
          railOpen: false,
          seen: (seen) => (index > current && !seen.includes(current) ? [...seen, current] : seen),
        });
        const more = readMoreDiff(step.model, $.props.reference);
        const moved = more === null ? step : step.evolve({ diffLoading: true }).run(more);
        return moved.run(...saveProgress(moved.model));
      },
      PressedStep: ($, { delta }) => {
        const count = guideOf($.model)?.stops.length ?? 0;
        const current = positionOf($.model);
        const index = stepTourPosition(current, delta, count);
        if (index === current) return $;
        const step = $.evolve({
          position: index,
          railOpen: false,
          seen: (seen) => (index > current && !seen.includes(current) ? [...seen, current] : seen),
        });
        const more = readMoreDiff(step.model, $.props.reference);
        const moved = more === null ? step : step.evolve({ diffLoading: true }).run(more);
        return moved.run(...saveProgress(moved.model));
      },
      ToggledRail: ($) => $.evolve({ railOpen: (open) => !open }),
      ToggledFile: ($, { path }) =>
        $.evolve({
          openFiles: (open) =>
            open.includes(path) ? open.filter((entry) => entry !== path) : [...open, path],
        }),
      PressedFinishReview: ($) => {
        const current = positionOf($.model);
        const read = $.evolve({
          seen: (seen) => (seen.includes(current) ? seen : [...seen, current]),
        });
        return read
          .run(...saveProgress(read.model))
          .emit(PullRequestGuideTabEvents.RequestedFinishReview());
      },
      // apps/web's excerpts take a selection to comment on, or, without that right, to ask about.
      PressedExcerptGutter: ($, { selected, ...draft }) => {
        const file = $.model.diffFiles.find((candidate) => candidate.path === draft.path);
        // apps/web's commentDraftFor: lines outside the file's hunks have no review anchor.
        if (
          file !== undefined &&
          findReviewPosition(file.diffStr, draft.side, draft.end) === null
        ) {
          return selected === true
            ? $.send(
                Toast.Owner,
                Toast.add({
                  id: "pull-request-unanchored-selection",
                  variant: "info",
                  title: messagesFor($.reads.i18n.locale)(
                    msg("Comments must be anchored to a line within the diff."),
                  ),
                }),
              )
            : $;
        }
        return $.evolve({
          draft: { ...draft, body: $.model.draft?.body ?? "" },
          commentError: null,
        });
      },
      UpdatedDraftBody: ($, { value }) =>
        $.evolve({ draft: (draft) => (draft === null ? null : { ...draft, body: value }) }),
      PressedCancelDraft: ($) => $.evolve({ draft: null, commentError: null }),
      PressedAddToReview: ($) => {
        const draft = $.model.draft;
        const file =
          draft === null ? undefined : $.model.diffFiles.find((f) => f.path === draft.path);
        if (draft === null || file === undefined || draft.body.trim().length === 0) return $;
        // The excerpt's lines are the file's, so the review position comes from its whole patch.
        const made = toReviewComment(
          { path: file.path, previousPath: file.previousPath, patch: file.diffStr },
          { ...draft, lineText: "" },
          $.props.canRangeComment === true,
          messagesFor($.reads.i18n.locale),
        );
        if (typeof made === "string") return $.evolve({ commentError: made });
        return $.evolve({ draft: null, commentError: null }).emit(
          PullRequestGuideTabEvents.AddedPendingComment({
            comment: {
              id: `${made.label}:${$.props.pendingCount ?? 0}:${draft.body.length}`,
              label: made.label,
              draft: made.comment,
            },
          }),
        );
      },
      PressedAskAgent: ($) => {
        const draft = $.model.draft;
        const file =
          draft === null ? undefined : $.model.diffFiles.find((f) => f.path === draft.path);
        const request = draft?.body.trim() ?? "";
        if (draft === null || file === undefined || request.length === 0) return $;
        return $.evolve({ draft: null, commentError: null }).run(
          BuildGuideLineComment.make({
            path: file.path,
            patch: file.diffStr,
            side: draft.side,
            start: draft.start,
            end: draft.end,
            request,
          }),
        );
      },
      SucceededBuildLineComment: ($, { comment, request }) =>
        comment === null
          ? $
          : $.emit(PullRequestGuideTabEvents.RequestedAskAboutLines({ comment, request })),
      PressedOpenFile: ($, { path }) =>
        $.emit(PullRequestGuideTabEvents.RequestedOpenFile({ path })),
      SucceededLoadGuideDiff: ($, { files, nextCursor }) => {
        const known = new Set($.model.diffFiles.map((file) => file.path));
        const step = $.evolve({
          diffFiles: [...$.model.diffFiles, ...files.filter((file) => !known.has(file.path))],
          diffCursor: nextCursor,
          diffDone: nextCursor === null,
          diffLoading: false,
          diffError: null,
        });
        const more = readMoreDiff(step.model, $.props.reference);
        return more === null ? step : step.evolve({ diffLoading: true }).run(more);
      },
      FailedLoadGuideDiff: ($, { message }) =>
        $.evolve({ diffLoading: false, diffDone: true, diffError: message }),
    },
    // apps/web's J and K step through the tour while it shows, unless a field or menu has the key.
    subscriptions: ({ model }) => [
      guideOf(model) !== null &&
        HtmlSubscription.onDocument(
          "keydown",
          (press) => {
            if (press.defaultPrevented || press.composing || press.editable || press.modal)
              return undefined;
            if (press.meta || press.ctrl || press.alt || press.shift) return undefined;
            const key = press.key.toLowerCase();
            return key === "j"
              ? PullRequestGuideTabMessage.PressedStep({ delta: 1 })
              : key === "k"
                ? PullRequestGuideTabMessage.PressedStep({ delta: -1 })
                : undefined;
          },
          { preventDefault: true },
        ),
    ],
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      if (model.loading && model.result === null) {
        return h.div.class("flex min-h-48 items-center justify-center").children(Spinner(h));
      }
      const result = model.result;
      const guide = result?.guide ?? null;
      const failure = result?.run?._tag === "Failed" ? result.run.detail : null;
      const running = model.writing;
      const stale = guide !== null && h.props.headSha !== null && guide.headSha !== h.props.headSha;
      const writeButton = (label: string, size: "sm" | "xs") =>
        Button(h, {
          size,
          variant: "outline",
          disabled: running,
          onPress: PullRequestGuideTabMessage.PressedWriteGuide(),
        }).children(
          running ? Spinner(h, { size: 14, resolve: m }) : LucideIcon(h, ScrollText, { size: 14 }),
          running ? m(msg("Reading the change...")) : label,
        );
      // apps/web: a failure names the setting, and opens it on this PR's machine.
      const guideSettings = () =>
        h.a
          .attr(
            "href",
            `/settings/source-control?machine=${encodeURIComponent(h.props.reference.environmentId)}#review-guides`,
          )
          .class("underline underline-offset-2 hover:text-foreground")
          .children(m(msg("Settings → Source control & issues")));
      const failureDetails = (detail: string) =>
        h.details
          .class("w-full max-w-md text-left text-xs")
          .children(
            h.summary.class(`cursor-pointer ${MUTED}`).children(m(msg("Technical details"))),
            h.pre.class("mt-1 whitespace-pre-wrap break-words font-mono text-2xs").children(detail),
          );

      if (guide === null) {
        return h.div
          .class(
            "flex h-full flex-col items-center justify-center-safe gap-2 overflow-y-auto px-4 py-10 text-center",
          )
          .children(
            h.p
              .class("text-sm font-medium text-foreground")
              .children(
                running
                  ? m(msg("Writing a review guide"))
                  : failure === null
                    ? m(msg("No review guide yet"))
                    : m(msg("Could not write a review guide")),
              ),
            h.p
              .class(`max-w-md text-xs ${MUTED}`)
              .children(
                running
                  ? (model.error ??
                      m(
                        msg(
                          "An agent is reading the change. A large one takes a few minutes. You can leave; you will be told when it is ready.",
                        ),
                      ))
                  : failure === null
                    ? (model.error ??
                      m(
                        msg(
                          "A guide is a tour of the change: stops through the code in reading order, with the calls only a maintainer can make.",
                        ),
                      ))
                    : interleave(
                        m(msg`Check the review guide model in ${{ link: slot("link") }}.`),
                        { link: guideSettings() },
                      ),
              ),
            writeButton(failure === null ? m(msg("Write guide")) : m(msg("Try again")), "sm"),
            failure === null || running ? null : failureDetails(failure),
          );
      }

      const banner =
        stale || failure !== null || running
          ? Alert(h, { variant: running ? "info" : "warning" }).children(
              h.div
                .class("flex items-start gap-2")
                .children(
                  running
                    ? Spinner(h, { size: 14, resolve: m })
                    : LucideIcon(h, TriangleAlert, { size: 16 }),
                  h.div
                    .class("min-w-0 flex-1")
                    .children(
                      running
                        ? m(
                            msg(
                              "Rewriting this guide. You will be told when the new one is ready.",
                            ),
                          )
                        : failure === null
                          ? m(msg("Written before the latest push."))
                          : [
                              h.p.children(
                                interleave(
                                  m(
                                    msg`Could not rewrite this guide. Check the review guide model in ${{ link: slot("link") }}.`,
                                  ),
                                  { link: guideSettings() },
                                ),
                              ),
                              failureDetails(failure),
                            ],
                    ),
                  running ? null : writeButton(m(msg("Rewrite")), "xs"),
                ),
            )
          : null;
      const stop = guide.stops[positionOf(model)] ?? null;
      return h.div
        .attr("aria-keyshortcuts", "J K")
        .class("@container/guide h-full")
        .children(
          h.div
            .class(
              "mx-auto grid max-w-[100rem] gap-6 py-1 @min-[56rem]/guide:grid-cols-[16rem_minmax(0,1fr)] @min-[90rem]/guide:gap-8",
            )
            .children(
              h.aside
                .class("sticky top-4 self-start @max-[56rem]/guide:hidden")
                .children(GuideRail(h, model, m)),
              h.main
                .class("flex min-w-0 flex-col gap-4")
                .children(
                  banner,
                  model.diffError !== null
                    ? h.p
                        .class(`text-xs ${MUTED}`)
                        .children(
                          m(
                            msg`The diff could not be loaded, so excerpts are missing: ${{ error: model.diffError }}`,
                          ),
                        )
                    : null,
                  stop === null
                    ? h.p
                        .class(`text-sm ${MUTED}`)
                        .children(m(msg("This change has no files to tour.")))
                    : GuideStop(h, model, h.props, stop, m),
                ),
            ),
        );
    },
  })
  .pipe(
    Component.provide(LoadGuide.layer),
    Component.provide(LoadGuideDiff.layer),
    Component.provide(BuildGuideLineComment.layer),
  );
