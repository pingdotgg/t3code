import { Html } from "effect/ui/html";
import { ASSISTANT_CITATION_MAX_COMMENT_LENGTH } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import type { SpeechStreamText } from "@t3tools/contracts";
import { Mic } from "lucide";

import { Button, LucideIcon, Popover } from "../../ui/index.ts";
import { COMPOSER_ICON_BUTTON } from "./ComposerControls.ts";
import { VoicePill } from "./ComposerVoice.ts";
import { citationCommentAnchorId } from "./promptEditor/citationAnchor.ts";
import type { ComposerModel, VoiceState } from "./composerState.ts";
import { ComposerMessage } from "./composerState.ts";

// apps/web's AssistantCitationCommentEditor. The quote's chip is drawn inline by the prompt editor.

type H = Html.H<ComposerMessage>;

/** The comment field, which takes focus with the caret at its end when its popover opens. */
export const CitationCommentRef = Html.ref("ComposerCitationComment", "textarea");

/** The composer's dictation, which the comment editor can take, as apps/web's text fields do. */
export interface CommentVoice {
  readonly voice: VoiceState;
  /** The recording now running fills this comment, not the prompt. */
  readonly dictatingHere: boolean;
  readonly preview: SpeechStreamText | null;
  readonly finishShortcut: string | null;
}

const commentEditor = (h: H, m: M, draft: string, speech: CommentVoice) => {
  const tooLong = draft.length > ASSISTANT_CITATION_MAX_COMMENT_LENGTH;
  const recording = speech.dictatingHere && speech.voice !== "idle";
  const voiceLabel = m(msg("Start voice input"));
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
      .ref(CitationCommentRef)
      .attr("readonly", recording ? "" : undefined)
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
            msg`Comments can contain up to ${{ count: ASSISTANT_CITATION_MAX_COMMENT_LENGTH.toLocaleString() }} characters.`,
          ),
        ),
    h.div.class("mt-2 flex flex-wrap items-center justify-end gap-2").children(
      recording &&
        speech.preview !== null &&
        h.p
          .attr("role", "status")
          .class(
            "order-first max-h-24 w-full overflow-y-auto rounded-lg border border-border/60 bg-muted/30 px-2.5 py-1.5 text-sm break-words whitespace-pre-wrap",
          )
          .children(
            speech.preview.committed,
            h.span.class("text-muted-foreground").children(speech.preview.tentative),
          ),
      recording &&
        VoicePill(h, {
          voice: speech.voice,
          m,
          finishShortcut: speech.finishShortcut,
          onCancel: ComposerMessage.CancelledVoice(),
          onFinish: ComposerMessage.PressedFinishVoice(),
          onSkip: ComposerMessage.PressedSkipCleanup(),
        }),
      speech.voice === "idle" &&
        h.button
          .attr("type", "button")
          .attr("aria-label", voiceLabel)
          .attr(
            "title",
            speech.finishShortcut ? `${voiceLabel} (${speech.finishShortcut})` : voiceLabel,
          )
          .class(COMPOSER_ICON_BUTTON)
          .on("pointerdown", () => undefined, { preventDefault: "always" })
          .on("click", ComposerMessage.PressedCommentVoice())
          .children(
            LucideIcon(h, Mic, { size: 16 }).attr("class", "pointer-events-none size-4 shrink-0"),
          ),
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
              : m(msg({ context: "verb, saves the comment" })`Save`),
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
  m: M,
  open: ComposerModel["citationComment"],
  draftKey: string | null,
  speech: CommentVoice,
) =>
  open === null
    ? null
    : Popover.Root(h, {
        key: `citation-comment:${open.start}`,
        props: {
          open: true,
          side: "top",
          align: "end",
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
              children: [commentEditor(h, m, open.draft, speech)],
            }),
          ),
      });
