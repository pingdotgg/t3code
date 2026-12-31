import * as Html from "effect/ui/html/Html";
import * as Mount from "effect/ui/Mount";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  ASSISTANT_CITATION_MAX_COMMENT_LENGTH,
  type AssistantCitation,
} from "@t3tools/contracts/assistantCitations";
import {
  formatAssistantCitationHref,
  parseAssistantCitationHref,
} from "@t3tools/shared/assistantCitations";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { localeOf } from "../../i18n/messages.ts";
import { Button, Popover, Tooltip } from "../../ui/index.ts";
import { currentPlatform } from "../../lib/keybindings.ts";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { SpeechControls, VoiceLevelBars } from "./ComposerVoice.ts";
import { citationCommentAnchorId } from "./promptEditor/citationAnchor.ts";
import { resolveAssistantCitationRange } from "../../lib/assistantTextSelection.ts";
import type { ComposerModel, VoiceError, VoiceState } from "./composerState.ts";
import { ComposerMessage } from "./composerState.ts";

// apps/web's AssistantCitationCommentEditor. The quote's chip is drawn inline by the prompt editor.

type H = Html.H<ComposerMessage>;

/** The comment field, which takes focus with the caret at its end when its popover opens. */
export const CitationCommentRef = Html.ref("ComposerCitationComment", "textarea");
/** "Keep editing", which takes focus while the editor asks whether to discard the comment. */
export const CitationKeepEditingRef = Html.ref("ComposerCitationKeepEditing", "button");

/** The composer's dictation, which the comment editor can take, as apps/web's text fields do. */
export interface CommentVoice {
  readonly voice: VoiceState;
  readonly error: VoiceError | null;
  /** The recording now running fills this comment, not the prompt. */
  readonly dictatingHere: boolean;
  readonly finishShortcut: string | null;
  /**
   * No destination is chosen yet. apps/web's text fields hide the mic then (`offerSetup: false`):
   * opening Voice settings would drop the comment.
   */
  readonly noDestination: boolean;
  /** Another draft's dictation holds the microphone. */
  readonly busyElsewhere: boolean;
  /** The comment had text when this dictation began, so its level sits beside Stop instead. */
  readonly draftHadText: boolean;
}

const SAVE_SHORTCUT = "↵";
const sendShortcut = () => (isMacPlatform(currentPlatform()) ? "⌘↵" : "Ctrl+↵");

const commentEditor = (
  h: H,
  m: M,
  draft: string,
  confirmingDiscard: boolean,
  speech: CommentVoice,
) => {
  const tooLong = draft.length > ASSISTANT_CITATION_MAX_COMMENT_LENGTH;
  const failed = speech.dictatingHere && speech.voice === "failed" ? speech.error : null;
  const recording = speech.dictatingHere && speech.voice !== "idle" && failed === null;
  // apps/web's TextFieldDictationCover: level bars stand in for an empty comment until the
  // transcript lands; a comment that had text stays readable, its level next to Stop.
  const live = speech.voice === "recording";
  const covers =
    speech.dictatingHere &&
    !speech.draftHadText &&
    (live || speech.voice === "transcribing" || speech.voice === "cleaning");
  const levelBesideStop =
    speech.dictatingHere && speech.draftHadText && (live || speech.voice === "transcribing");
  // Handled in the editor, so the popover's own Escape, which would drop the comment, stays out.
  // apps/web: a held or modified Escape does nothing, so holding it after a picker closed keeps
  // the comment.
  const escape = (press: Html.KeyPayload) =>
    press.key !== "Escape" || press.composing
      ? undefined
      : press.repeat || press.meta || press.ctrl || press.alt || press.shift
        ? ComposerMessage.HeldCitationCommentKey()
        : recording && !confirmingDiscard
          ? ComposerMessage.CancelledVoice()
          : ComposerMessage.CancelledCitationComment();
  return h.div.attr("data-citation-comment-editor", "true").children(
    h.div
      .class(
        "relative",
        covers
          ? "[&_textarea]:text-transparent [&_textarea]:caret-transparent [&_textarea]:placeholder:text-transparent"
          : "",
      )
      .children(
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
          .on("pointerdown", () => ComposerMessage.PressedCitationCommentField())
          .on("focus", () => ComposerMessage.FocusedCitationCommentField())
          .on(
            "keydown",
            (press) =>
              press.key === "Enter" && !press.shift && !press.alt && !press.composing
                ? press.repeat
                  ? ComposerMessage.HeldCitationCommentKey()
                  : ComposerMessage.SubmittedCitationComment({ send: press.meta || press.ctrl })
                : escape(press),
            { preventDefault: true },
          ),
        covers &&
          h.div
            .attr("data-citation-comment-dictation-level", "true")
            .class("pointer-events-none absolute inset-0 flex items-center px-1")
            .children(VoiceLevelBars(h, "h-8 w-full", live)),
      ),
    tooLong &&
      h.p
        .attr("role", "status")
        .class("pt-1 text-xs text-destructive")
        .children(
          m(
            msg`Comments can contain up to ${{ count: new Intl.NumberFormat(localeOf(m)).format(ASSISTANT_CITATION_MAX_COMMENT_LENGTH) }} characters.`,
          ),
        ),
    h.div.class("mt-2 flex flex-wrap items-center justify-end gap-2").children(
      levelBesideStop && VoiceLevelBars(h, "h-5 min-w-6 flex-1", live),
      // apps/web's compact ComposerSpeechControls, sized to the row's `xs` buttons: the mic
      // becomes Stop, and another draft's dictation dims it in place.
      !speech.noDestination &&
        speech.voice !== "unavailable" &&
        SpeechControls(h, {
          voice: speech.dictatingHere ? speech.voice : "idle",
          error: failed,
          m,
          shortcut: speech.finishShortcut,
          disabled: speech.busyElsewhere || (!speech.dictatingHere && speech.voice !== "idle"),
          size: "compact",
          onStart: speech.dictatingHere
            ? ComposerMessage.PressedRetryVoice()
            : ComposerMessage.PressedCommentVoice(),
          onStop: ComposerMessage.PressedFinishVoice(),
          onCancel: ComposerMessage.CancelledVoice(),
          onSkip: ComposerMessage.PressedSkipCleanup(),
          onPrewarm: ComposerMessage.ReachedVoiceMic(),
        }),
      confirmingDiscard &&
        h.p
          .attr("role", "status")
          .class("order-first me-auto text-xs text-muted-foreground")
          .children(m(msg("Discard your comment?"))),
      confirmingDiscard &&
        h.div.class("flex flex-wrap justify-end gap-2").children(
          Button(h, {
            variant: "destructive-outline",
            size: "xs",
            onPress: ComposerMessage.PressedDiscardCitationComment(),
          })
            .on("keydown", escape, { preventDefault: true })
            .children(m(msg("Discard"))),
          Button(h, {
            size: "xs",
            onPress: ComposerMessage.PressedKeepEditingCitationComment(),
          })
            .ref(CitationKeepEditingRef)
            .on("keydown", escape, { preventDefault: true })
            .children(m(msg("Keep editing"))),
        ),
      // Wrap as a group so Save never lands alone on a new row under Cancel.
      !confirmingDiscard &&
        h.div.class("flex items-center gap-1.5").children(
          Button(h, {
            variant: "ghost-muted",
            size: "xs",
            onPress: ComposerMessage.CancelledCitationComment(),
          })
            // Escape cancels; keep Tab from the comment on Save so Enter cannot discard a new citation.
            .attr("tabindex", "-1")
            .on("pointerdown", () => undefined, { preventDefault: "always" })
            .children(m(msg("Cancel"))),
          tooLong
            ? Button(h, { size: "xs", disabled: true }).children(m(msg("Shorten comment")))
            : Tooltip.Trigger(h, {
                key: "tooltip-citation-save",
                label: m(msg`Save to composer (${{ shortcut: SAVE_SHORTCUT }})`),
                // Above, it would cover the comment: Save can open under the pointer that clicked Cite.
                side: "bottom",
                render: (trigger) =>
                  trigger(
                    Button(h, {
                      size: "xs",
                      onPress: ComposerMessage.SubmittedCitationComment({ send: false }),
                    })
                      .on("pointerdown", () => undefined, { preventDefault: "always" })
                      .children(
                        m(msg({ context: "verb, saves the comment" })`Save`),
                        h.span
                          .attr("aria-hidden", "true")
                          .class("hidden text-primary-foreground/70 sm:inline")
                          .children(SAVE_SHORTCUT),
                      ),
                  ),
              }),
          !tooLong &&
            Tooltip.Trigger(h, {
              key: "tooltip-citation-send",
              label: m(msg`Save and send (${{ shortcut: sendShortcut() }})`),
              side: "bottom",
              render: (trigger) =>
                trigger(
                  Button(h, {
                    variant: "outline",
                    size: "xs",
                    onPress: ComposerMessage.SubmittedCitationComment({ send: true }),
                  })
                    .on("pointerdown", () => undefined, { preventDefault: "always" })
                    .children(
                      m(
                        msg({
                          context: "verb, saves the citation comment and sends the message",
                        })`Send`,
                      ),
                      h.span
                        .attr("aria-hidden", "true")
                        .class("hidden text-muted-foreground sm:inline")
                        .children(sendShortcut()),
                    ),
                ),
            }),
        ),
    ),
  );
};

const COMMENT_HIGHLIGHT = "t3-assistant-citation-comment";
/** On the quoted message, not an ancestor: its `::highlight` rule restyles everything under it. */
const COMMENT_HIGHLIGHT_MARKER = "data-citation-comment-highlights";

/**
 * apps/web's popupAnchor over the cited text, under which the comment editor opens; the quote is
 * highlighted meanwhile. Reports once the response is gone (row unloaded or quote missing), as
 * apps/web's observeAssistantCitationCommentSource; the editor then goes back to the chip.
 */
export const TrackCitationSource = Mount.makeStream(
  "t3/ComposerTrackCitationSource",
  { args: { href: Schema.String } },
  (node: HTMLElement, { href }) =>
    Stream.callback<"Lost">((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const citation = parseAssistantCitationHref(href);
          const source =
            citation === null
              ? undefined
              : [
                  ...node.ownerDocument.querySelectorAll<HTMLElement>(
                    "[data-assistant-citation-source]",
                  ),
                ].find((element) => element.dataset.assistantCitationSource === citation.messageId);
          let range =
            citation === null || source === undefined
              ? null
              : resolveAssistantCitationRange(source, citation);
          if (citation === null || source === undefined || range === null) {
            Queue.offerUnsafe(queue, "Lost");
            return () => {};
          }
          let lost = false;
          const view = node.ownerDocument.defaultView;
          // Shared with any other open editor's quote, as apps/web registers one highlight.
          const registry = typeof CSS === "undefined" ? undefined : CSS.highlights;
          let highlight: Highlight | null = null;
          if (registry !== undefined && typeof Highlight !== "undefined") {
            const existing = registry.get(COMMENT_HIGHLIGHT);
            highlight = existing ?? new Highlight();
            highlight.add(range);
            if (existing === undefined) registry.set(COMMENT_HIGHLIGHT, highlight);
            source.setAttribute(COMMENT_HIGHLIGHT_MARKER, "");
          }
          const unhighlight = () => {
            if (highlight === null || range === null) return;
            highlight.delete(range);
            // Another comment editor can still be open on this message.
            if (![...highlight].some((other) => source.contains(other.startContainer))) {
              source.removeAttribute(COMMENT_HIGHLIGHT_MARKER);
            }
            if (highlight.size === 0 && registry?.get(COMMENT_HIGHLIGHT) === highlight) {
              registry.delete(COMMENT_HIGHLIGHT);
            }
            highlight = null;
          };
          const lose = () => {
            if (lost) return;
            lost = true;
            unhighlight();
            Queue.offerUnsafe(queue, "Lost");
          };
          const place = () => {
            if (lost || range === null) return;
            const rects = range.getClientRects();
            const rect = rects.item(rects.length - 1) ?? range.getBoundingClientRect();
            // apps/web: the editor keeps clear of the whole quote, so the anchor spans its height
            // even when the editor flips above a quote of several lines.
            const quote = range.getBoundingClientRect();
            // Code blocks and tables scroll sideways inside the message, so the quote can end in
            // their hidden overflow; the anchor stays within the message's width.
            const bounds = source.getBoundingClientRect();
            const left = Math.min(Math.max(rect.left, bounds.left), bounds.right);
            const right = Math.max(Math.min(rect.right, bounds.right), left);
            // A transformed ancestor moves a fixed box, so measure where 0,0 lands first.
            node.style.left = "0px";
            node.style.top = "0px";
            const origin = node.getBoundingClientRect();
            node.style.left = `${left - origin.left}px`;
            const top = Math.min(quote.top, rect.top);
            node.style.top = `${top - origin.top}px`;
            node.style.width = `${right - left}px`;
            node.style.height = `${Math.max(quote.bottom, rect.bottom) - top}px`;
          };
          const validate = (sourceChanged: boolean) => {
            if (!source.isConnected) return lose();
            if (
              sourceChanged ||
              range === null ||
              range.collapsed ||
              !source.contains(range.startContainer) ||
              !source.contains(range.endContainer)
            ) {
              const repaired = resolveAssistantCitationRange(source, citation);
              if (repaired === null) return lose();
              if (range !== null) highlight?.delete(range);
              highlight?.add(repaired);
              range = repaired;
              // Closing another comment while this range was out of place can have removed it.
              if (highlight !== null) source.setAttribute(COMMENT_HIGHLIGHT_MARKER, "");
            }
            place();
          };
          const observer = new MutationObserver((records) =>
            validate(records.some((record) => source.contains(record.target))),
          );
          observer.observe(node.ownerDocument.body, {
            childList: true,
            subtree: true,
            characterData: true,
          });
          // apps/web: a quote scrolled out of the timeline would take the editor out of view with
          // it, leaving focus in an unseen editor, so the editor goes back to the chip.
          const viewport = source.closest<HTMLElement>("[data-thread-timeline]");
          const inView = () => {
            if (viewport === null || range === null) return true;
            const rects = range.getClientRects();
            const rect = rects.item(rects.length - 1) ?? range.getBoundingClientRect();
            const bounds = viewport.getBoundingClientRect();
            return rect.bottom > bounds.top && rect.top < bounds.bottom;
          };
          const onMove = () => (inView() ? place() : lose());
          node.ownerDocument.addEventListener("scroll", onMove, { capture: true, passive: true });
          view?.addEventListener("resize", onMove);
          onMove();
          return () => {
            observer.disconnect();
            node.ownerDocument.removeEventListener("scroll", onMove, { capture: true });
            view?.removeEventListener("resize", onMove);
            unhighlight();
          };
        }),
        (cleanup) => Effect.sync(cleanup),
      ),
    ),
);

/**
 * apps/web's AssistantCitationCommentEditor, over the quote's chip in the prompt. The chip is
 * the editor's own DOM, which marks the open quote with the id the popover anchors to.
 */
export const CitationCommentPopover = (
  h: H,
  m: M,
  open: ComposerModel["citationComment"],
  citation: AssistantCitation | null,
  draftKey: string | null,
  speech: CommentVoice,
) => {
  if (open === null) return null;
  const chip = citationCommentAnchorId(draftKey);
  // apps/web: a fresh Cite opens under the selected text; otherwise above the chip.
  const atSource = open.atSource && citation !== null;
  return Popover.Root(h, {
    key: `citation-comment:${open.start}`,
    props: {
      open: true,
      side: atSource ? "bottom" : "top",
      align: "end",
      finalFocus: false,
      anchor: atSource ? `${chip}-source` : chip,
    },
    onEmit: (event) =>
      event._tag === "RequestedClose"
        ? event.reason === "escape-key"
          ? ComposerMessage.CancelledCitationComment()
          : ComposerMessage.DismissedCitationComment()
        : undefined,
    view: (popover) =>
      h.span.class("contents").children(
        atSource &&
          h.span
            .key("source-anchor")
            .attr("id", `${chip}-source`)
            .attr("aria-hidden", "true")
            .class("pointer-events-none invisible fixed")
            .onMount(
              TrackCitationSource({ href: formatAssistantCitationHref(citation) }).pipe(
                Mount.map(() => ComposerMessage.LostCitationSource()),
              ),
            ),
        Popover.Content(h, popover, {
          padding: "none",
          popupClass: "w-80 px-3 py-2",
          children: [commentEditor(h, m, open.draft, open.confirmingDiscard, speech)],
        }),
      ),
  });
};
