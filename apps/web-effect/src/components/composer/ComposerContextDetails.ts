import type {
  PreviewAnnotationContextRecord,
  TerminalContextRecord,
} from "@t3tools/contracts/composerContext";
import {
  isFileQuoteReviewComment,
  isUserAuthoredReviewComment,
} from "@t3tools/shared/reviewCommentFormat";
import type * as Html from "effect/ui/html/Html";
import { msg, part, plural, type M } from "gt-i18n";
import { Terminal } from "lucide";

import { RenderPierreFile } from "../../lib/pierreDiff.ts";
import { ChatMarkdown } from "../../lib/wordsMarkdown.ts";
import { LucideIcon, Popover } from "../../ui/index.ts";
import {
  reviewCommentRangeText,
  reviewCommentSectionText,
  type ReviewCommentContext,
} from "../panel/reviewCommentContext.ts";
import { previewAnnotationShapeCounts } from "../preview/previewAnnotation.ts";
import { ComposerMessage } from "./composerState.ts";

type H = Html.H<ComposerMessage>;

/** What a composer chip's details popover shows, as apps/web's popover-detailed chips. */
export type ContextDetails =
  | { readonly _tag: "Terminal"; readonly label: string; readonly record: TerminalContextRecord }
  | {
      readonly _tag: "ReviewComment";
      readonly label: string;
      readonly comment: Pick<
        ReviewCommentContext,
        "sectionId" | "sectionTitle" | "filePath" | "rangeLabel" | "text" | "diff" | "fenceLanguage"
      > & { readonly pullRequest?: unknown };
    }
  | {
      readonly _tag: "PreviewAnnotation";
      readonly label: string;
      readonly record: PreviewAnnotationContextRecord;
      readonly screenshotUrl: string | null;
    };

/** apps/web's chip accessible label, which the details popover is titled by. */
export const contextDetailsLabel = (details: ContextDetails, m: M) =>
  details._tag === "Terminal"
    ? m(msg`Terminal excerpt, ${{ label: details.label }}`)
    : details._tag === "ReviewComment"
      ? isFileQuoteReviewComment(details.comment)
        ? m(msg`File excerpt, ${{ label: details.label }}`)
        : m(msg`Review comment, ${{ label: details.label }}`)
      : m(msg`Preview annotation, ${{ label: details.label }}`);

/** apps/web's previewAnnotationTooltip: the page, the comment, then what it marks. */
export function previewAnnotationSummary(record: PreviewAnnotationContextRecord, m: M): string {
  const lines = [record.pageTitle?.trim() || record.pageUrl];
  if (record.comment.trim()) lines.push("", record.comment.trim());
  const elements = record.elements?.length ?? record.elementIds?.length ?? 0;
  const { regions, strokes } = previewAnnotationShapeCounts(record);
  const styles = record.styleChanges.length;
  const targets = [
    elements > 0 &&
      m(
        msg`${plural(
          { count: elements },
          {
            one: part`${{ count: elements }} element`,
            other: part`${{ count: elements }} elements`,
          },
        )}`,
      ),
    regions > 0 &&
      m(
        msg`${plural(
          { count: regions },
          { one: part`${{ count: regions }} region`, other: part`${{ count: regions }} regions` },
        )}`,
      ),
    strokes > 0 &&
      m(
        msg`${plural(
          { count: strokes },
          { one: part`${{ count: strokes }} drawing`, other: part`${{ count: strokes }} drawings` },
        )}`,
      ),
    styles > 0 &&
      m(
        msg`${plural(
          { count: styles },
          {
            one: part`${{ count: styles }} style change`,
            other: part`${{ count: styles }} style changes`,
          },
        )}`,
      ),
  ].filter((entry) => typeof entry === "string");
  if (targets.length > 0) lines.push("", targets.join(", "));
  return lines.join("\n");
}

const terminalDetails = (h: H, m: M, record: TerminalContextRecord) =>
  h.div.class("overflow-hidden rounded-md border border-border/70 bg-background/80").children(
    h.div
      .class("flex items-center gap-2 border-b border-border/70 px-3 py-2")
      .children(
        h.span
          .class("inline-flex shrink-0 text-success")
          .children(LucideIcon(h, Terminal, { size: 16 })),
        h.span
          .class("min-w-0 truncate text-sm font-medium text-foreground")
          .children(record.terminalLabel),
        h.span
          .class("ml-auto shrink-0 text-xs text-muted-foreground")
          .children(
            record.lineStart === record.lineEnd
              ? m(msg`Line ${{ lineStart: record.lineStart }}`)
              : m(msg`Lines ${{ lineStart: record.lineStart }}–${{ lineEnd: record.lineEnd }}`),
          ),
      ),
    h.pre
      .attr("aria-label", m(msg("Captured terminal output")))
      .attr("tabindex", "0")
      .class(
        "max-h-80 overflow-auto whitespace-pre bg-muted p-3 font-mono text-xs leading-relaxed text-foreground outline-none [tab-size:4] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
      )
      .children(record.text),
  );

const reviewDetails = (
  h: H,
  m: M,
  comment: Extract<ContextDetails, { _tag: "ReviewComment" }>["comment"],
  theme: "dark" | "light",
) => {
  const text = comment.text.trim();
  return h.div
    .class("space-y-2 overflow-hidden rounded-lg border border-border/70 bg-background/70 p-3")
    .children(
      h.div
        .class("space-y-1")
        .children(
          h.div
            .attr("dir", "ltr")
            .class("truncate text-xs font-medium text-foreground")
            .children(comment.filePath),
          h.div
            .class("text-2xs text-muted-foreground")
            .children(
              `${reviewCommentSectionText(comment.sectionTitle, m)} · ${reviewCommentRangeText(comment.rangeLabel, m)}`,
            ),
        ),
      text.length > 0 &&
        ChatMarkdown(h, {
          key: "review-comment-text",
          props: {
            markdown: text,
            theme,
            className: "t3-words-markdown t3-chat-markdown",
            findText: false,
            lineBreaks: true,
            ...(isUserAuthoredReviewComment(comment) ? { userMessage: true } : {}),
          },
        }),
      comment.diff.trim().length > 0 &&
        h.div
          .class("flex h-64 min-h-0 flex-col overflow-hidden rounded-md border border-border")
          .children(
            // apps/web's ReadOnlySourcePreview, named so the lines highlight in the file's language.
            h.div
              .key("review-source")
              .attr("aria-keyshortcuts", "Space Shift+Space")
              .class("t3-pierre-file min-h-0 flex-1 overflow-auto outline-none")
              .onMount(
                RenderPierreFile({
                  fileName: `review.${comment.fenceLanguage ?? "diff"}`,
                  contents: comment.diff,
                  theme,
                  wrap: false,
                }),
              ),
          ),
    );
};

const annotationDetails = (
  h: H,
  m: M,
  details: Extract<ContextDetails, { _tag: "PreviewAnnotation" }>,
) =>
  h.div.class("overflow-hidden rounded-lg border border-border/70 bg-background/70").children(
    details.screenshotUrl === null
      ? h.div
          .class("border-b border-border/70 bg-muted/40 px-3 py-2 text-xs text-muted-foreground")
          .children(m(msg("Screenshot unavailable")))
      : h.img
          .attr("src", details.screenshotUrl)
          .attr("alt", m(msg("Annotated preview crop")))
          .class("max-h-64 w-full border-b border-border/70 bg-muted object-contain"),
    h.div
      .class("whitespace-pre-wrap wrap-break-word px-3 py-2.5 text-sm text-foreground")
      .children(previewAnnotationSummary(details.record, m)),
  );

/** apps/web's ContextChipPopover over a composer chip: its details, above the chip. */
export const ContextDetailsPopover = (
  h: H,
  m: M,
  anchorId: string,
  details: ContextDetails,
  theme: "dark" | "light",
) =>
  Popover.Root(h, {
    key: `context-details:${anchorId}`,
    props: { open: true, anchor: anchorId, side: "top", align: "center" },
    onEmit: Popover.events(h, {
      onOpen: () => undefined,
      onClose: () => ComposerMessage.ClosedContextDetails(),
    }),
    view: (popover) =>
      h.span.class("contents").children(
        popover.mounted &&
          Popover.Content(h, popover, {
            padding: "none",
            popupClass: "w-[min(32rem,calc(100vw-2rem))] p-2",
            children: [
              popover.title(h.h2.class("sr-only")).children(contextDetailsLabel(details, m)),
              details._tag === "Terminal"
                ? terminalDetails(h, m, details.record)
                : details._tag === "ReviewComment"
                  ? reviewDetails(h, m, details.comment, theme)
                  : annotationDetails(h, m, details),
            ],
          }),
      ),
  });
