import { Component, Mount } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import { ASSISTANT_CITATION_MAX_COMMENT_LENGTH } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { Button, Popover } from "../../ui/index.ts";
import { citationCommentAnchorId } from "./promptEditor/citationAnchor.ts";
import type { ComposerModel } from "./composerState.ts";
import { ComposerMessage } from "./composerState.ts";

// apps/web's AssistantCitationCommentEditor. The quote's chip is drawn inline by the prompt editor.

type H = Html.H<ComposerMessage>;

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

/**
 * apps/web's AssistantCitationCommentEditor, over the quote's chip in the prompt. The chip is
 * the editor's own DOM, which marks the open quote with the id the popover anchors to.
 */
export const CitationCommentPopover = (
  h: H,
  m: MFunctionType,
  open: ComposerModel["citationComment"],
  draftKey: string | null,
) =>
  open === null
    ? null
    : Popover.Root(h, {
        key: `citation-comment:${open.start}`,
        props: {
          open: true,
          side: "top",
          align: "end",
          initialFocus: false,
          finalFocus: false,
          anchor: citationCommentAnchorId(draftKey),
        },
        onEmit: (event) =>
          event._tag === "RequestedClose"
            ? event.reason === "escape-key"
              ? ComposerMessage.CancelledCitationComment()
              : ComposerMessage.DismissedCitationComment()
            : undefined,
        view: (popover) =>
          h.span.class("contents").children(
            Popover.Content(h, popover, {
              padding: "none",
              popupClass: "w-80 px-3 py-2",
              children: [commentEditor(h, m, open.draft)],
            }),
          ),
      });
