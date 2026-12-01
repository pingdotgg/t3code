import { Component, Mount } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import { ASSISTANT_CITATION_MAX_COMMENT_LENGTH } from "@t3tools/contracts";
import {
  assistantCitationLabel,
  collectAssistantCitations,
} from "@t3tools/shared/assistantCitations";
import * as Effect from "effect/Effect";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import { Pencil, Quote } from "lucide";

import { citationPath } from "../../lib/markdown/citations.ts";
import { Button, LucideIcon, Popover } from "../../ui/index.ts";
import type { ComposerModel } from "./composerState.ts";
import { ComposerMessage } from "./composerState.ts";

// apps/web's AssistantCitationChip and AssistantCitationCommentEditor. The prompt is a textarea,
// so each quote's chip sits above it, where its comment opens; the link text stays in the draft.

type H = Html.H<ComposerMessage>;

// apps/web's ContextChip (kind "citation"), ContextChipLabel and ContextChipAction.
const CHIP =
  "inline-flex max-w-full items-center gap-[0.2em] font-medium leading-[normal] text-(--context-chip-ink) [--context-chip-ink:var(--context-chip-message-ink,var(--context-chip-accent))] [--context-chip-accent:var(--context-chip-citation)] [&_svg]:block [&_svg]:size-[1em] [&_svg]:shrink-0 [&_svg]:self-center rounded-sm";
const CHIP_LINK =
  "inline-flex min-w-0 items-center gap-[0.2em] self-baseline text-inherit no-underline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-current rounded-sm";
const CHIP_LABEL =
  "block min-w-0 max-w-[16em] self-baseline overflow-x-clip text-ellipsis whitespace-nowrap underline decoration-transparent decoration-1 underline-offset-[0.2em] transition-colors motion-reduce:transition-none [:is(button:enabled,a):hover>&]:decoration-current";
const CHIP_ACTION =
  "ml-[0.17em] inline-flex size-[1em] shrink-0 cursor-pointer items-center justify-center rounded-sm text-current transition-colors hover:bg-(--context-chip-accent,var(--color-foreground))/17 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none [&_svg]:size-[0.85em]";

/** Focuses the comment with the caret at its end, scrolled to it, as apps/web's initialFocus. */
const FocusCommentField = Mount.make("FocusCitationComment", { args: {} }, (node: HTMLElement) =>
  Effect.sync(() => {
    if (node instanceof HTMLTextAreaElement) {
      // Next frame: inserting the citation focuses the prompt to place its caret after this mounts.
      requestAnimationFrame(() => {
        if (!node.isConnected) return;
        node.focus({ preventScroll: true });
        node.setSelectionRange(node.value.length, node.value.length);
        node.scrollTop = node.scrollHeight;
      });
    }
    return Component.noop;
  }),
);

const commentEditor = (h: H, m: MFunctionType, draft: string) => {
  const tooLong = draft.length > ASSISTANT_CITATION_MAX_COMMENT_LENGTH;
  return h.div.attr("data-citation-comment-editor", "true").children(
    h.textarea
      .attr("aria-label", m(msg("Comment on selected text")))
      .attr(
        "aria-description",
        m(
          msg(
            "Enter to save the citation comment; Command/Ctrl+Enter to save and send; Shift+Enter for a new line.",
          ),
        ),
      )
      .attr("aria-invalid", tooLong ? "true" : undefined)
      .attr("placeholder", m(msg("Add an optional comment...")))
      .attr("rows", "2")
      .attr("dir", "auto")
      .class(
        "field-sizing-content block max-h-40 min-h-16 w-full resize-none bg-transparent px-1 py-1.5 text-base outline-none placeholder:text-muted-foreground sm:text-sm",
      )
      .onMount(FocusCommentField())
      .value(draft)
      .on("input", ({ value }) => ComposerMessage.ChangedCitationComment({ draft: value }))
      .on(
        "keydown",
        (press) =>
          press.key === "Enter" && !press.shift && !press.composing
            ? ComposerMessage.SubmittedCitationComment({ send: press.meta || press.ctrl })
            : undefined,
        { preventDefault: true },
      ),
    tooLong &&
      h.p
        .attr("role", "status")
        .class("pt-1 text-xs text-destructive")
        .children(
          m(
            msg("Comments can contain up to {count} characters.", {
              count: ASSISTANT_CITATION_MAX_COMMENT_LENGTH.toLocaleString(),
            }),
          ),
        ),
    h.div.class("mt-2 flex flex-wrap items-center justify-end gap-2").children(
      // Wrap as a pair so Save never lands alone on a new row under Cancel.
      h.div.class("flex gap-2").children(
        Button(h, {
          variant: "outline",
          size: "xs",
          onPress: ComposerMessage.CancelledCitationComment(),
        })
          // Escape cancels; keep Tab from the comment on Save so Enter cannot discard a new citation.
          .attr("tabindex", "-1")
          .on("pointerdown", () => undefined, { preventDefault: "always" })
          .children(m(msg("Cancel"))),
        Button(h, {
          size: "xs",
          disabled: tooLong,
          onPress: ComposerMessage.SubmittedCitationComment({ send: false }),
        })
          .on("pointerdown", () => undefined, { preventDefault: "always" })
          .children(
            tooLong
              ? m(msg("Shorten comment"))
              : m(msg("Save", { $context: "verb, saves the comment" })),
          ),
      ),
    ),
  );
};

/** The draft's quotes as apps/web's composer chips: each links to its source and edits its comment. */
export const CitationChips = (
  h: H,
  m: MFunctionType,
  draft: string,
  open: ComposerModel["citationComment"],
) => {
  const citations = collectAssistantCitations(draft);
  if (citations.length === 0) return null;
  return h.div.class("mb-2 flex flex-wrap gap-x-3 gap-y-1 text-sm").children(
    citations.map(({ citation, start }) => {
      const label = assistantCitationLabel(citation);
      const path = citationPath(citation);
      const editing = open?.start === start;
      return h.span
        .key(`citation:${start}`)
        .attr("data-assistant-citation-chip", "true")
        .class(CHIP)
        .children(
          h.a
            .attr("href", path)
            .attr("aria-label", m(msg("View cited assistant text: {label}", { label })))
            .class(CHIP_LINK)
            .on("click", () => ComposerMessage.PressedCitationSource({ path }), {
              preventDefault: true,
            })
            .children(
              LucideIcon(h, Quote, { size: 14 }).attr("aria-hidden", "true"),
              h.span.attr("dir", "auto").class(CHIP_LABEL).children(label),
            ),
          Popover.Root(h, {
            key: `citation-comment:${start}`,
            props: {
              open: editing,
              side: "top",
              align: "end",
              initialFocus: false,
              finalFocus: false,
            },
            onEmit: (event) =>
              event._tag === "RequestedOpen"
                ? editing
                  ? undefined
                  : ComposerMessage.PressedCitationComment({ start })
                : event._tag === "RequestedClose"
                  ? event.reason === "escape-key"
                    ? ComposerMessage.CancelledCitationComment()
                    : ComposerMessage.DismissedCitationComment()
                  : undefined,
            view: (popover) =>
              h.span.class("contents").children(
                popover
                  .trigger({ element: h.button.attr("type", "button").class(CHIP_ACTION) })
                  .attr(
                    "aria-label",
                    citation.comment
                      ? m(msg("Edit citation comment"))
                      : m(msg("Add comment to citation")),
                  )
                  .attr("data-citation-comment-trigger", "true")
                  .children(LucideIcon(h, Pencil, { size: 12 }).attr("aria-hidden", "true")),
                editing &&
                  open !== null &&
                  Popover.Content(h, popover, {
                    padding: "none",
                    popupClass: "w-80 px-3 py-2",
                    children: [commentEditor(h, m, open.draft)],
                  }),
              ),
          }),
        );
    }),
  );
};
