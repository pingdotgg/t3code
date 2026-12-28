import {
  flatToMarkdown,
  pmToFlat,
  serializeEditorDoc,
} from "@t3tools/client-runtime/composer-editor/rich-text-doc";
import { transcriptSpacing } from "@t3tools/client-runtime/voice-input";
import { Extension, type Editor } from "@tiptap/core";
import { type EditorState, Plugin, PluginKey, Selection } from "@tiptap/pm/state";
import type { Node } from "@tiptap/pm/model";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { DictationPreview } from "../speech/voiceInputSession";

// `replaces` is where the selection the transcript will replace starts, while the draft is unedited.
type Preview = { anchor: number; replaces?: number | undefined; text: DictationPreview };
const key = new PluginKey<Preview | null>("composer-dictation");
const NOTHING: DictationPreview = { committed: "", tentative: "" };
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// The draft as it is saved, and where the preview sits in it.
function draftAt(doc: Node, anchor: number) {
  const map = serializeEditorDoc(doc);
  const at = Math.min(map.value.length, flatToMarkdown(map, pmToFlat(map, anchor)));
  return { value: map.value, at };
}

// A draft redrawn from outside replaces the whole document. Only its text shows what changed.
function keepPlace(before: Node, after: Node, at: number) {
  const start = before.content.findDiffStart(after.content);
  const end = before.content.findDiffEnd(after.content);
  if (start === null || !end || at < start) return at;
  // Repeated text can match from both sides; count it once.
  const twice = Math.max(0, start - Math.min(end.a, end.b));
  const moved = at >= end.a + twice ? at + end.b - end.a : end.b + twice;
  return Selection.near(after.resolve(moved), -1).to;
}

// A widget follows edits without entering the saved draft, clipboard or undo history.
// The voice controller alone commits the final transcript.
export const ComposerDictation = Extension.create({
  name: "composer-dictation",
  addProseMirrorPlugins() {
    return [
      new Plugin<Preview | null>({
        key,
        state: {
          init: () => null,
          apply(tr, previous, before, state) {
            const text: DictationPreview | null | undefined = tr.getMeta(key);
            if (text === null || (!previous && text === undefined)) return null;
            if (previous && !tr.docChanged && text === undefined) return previous;
            const { doc, selection } = state;
            if (previous) {
              const mapped = tr.mapping.mapResult(previous.anchor);
              // Tiptap marks a silent `setContent`. Any other edit says exactly what it removed.
              const redrawn = mapped.deletedAcross && tr.getMeta("preventUpdate");
              return {
                anchor: redrawn
                  ? keepPlace(before.doc, doc, previous.anchor)
                  : Selection.near(doc.resolve(mapped.pos), -1).to,
                replaces: tr.docChanged ? undefined : previous.replaces,
                text: text ?? previous.text,
              };
            }
            const end = Selection.atEnd(doc).to;
            const all = selection.from <= Selection.atStart(doc).from && selection.to >= end;
            return {
              anchor: all ? end : selection.to,
              replaces: all || selection.empty ? undefined : selection.from,
              text: text ?? NOTHING,
            };
          },
        },
        props: {
          decorations(state) {
            const preview = key.getState(state);
            if (!preview?.text.committed && !preview?.text.tentative) return null;
            const {
              anchor,
              replaces,
              text: { committed, tentative, locale = "auto" },
            } = preview;
            const { value, at } = draftAt(state.doc, anchor);
            // A selection is replaced as it is. The space only parts it from the new words.
            const { before, after } =
              replaces === undefined
                ? transcriptSpacing(value, at, (committed + tentative).trim(), locale)
                : { before: " ", after: "" };
            return DecorationSet.create(state.doc, [
              ...(replaces === undefined
                ? []
                : [Decoration.inline(replaces, anchor, { class: "line-through opacity-50" })]),
              Decoration.widget(
                anchor,
                (view) => {
                  const span = view.dom.ownerDocument.createElement("span");
                  span.dataset.dictationPreview = "true";
                  span.className = "pointer-events-none select-none";
                  span.dir = "auto";
                  // Words still being worked out stay translucent, so a change there is expected.
                  const moving = view.dom.ownerDocument.createElement("span");
                  moving.className = "opacity-50";
                  moving.textContent = tentative;
                  span.append(before + committed, moving, after);
                  return span;
                },
                // Put the native insertion caret after the preview, even across line wraps.
                {
                  side: -1,
                  ignoreSelection: true,
                  key: JSON.stringify([before, committed, tentative, after]),
                },
              ),
            ]);
          },
        },
      }),
    ];
  },
});

/** Where the live text is shown in the saved draft, while dictating. */
export function dictationPosition(state: EditorState) {
  const preview = key.getState(state);
  return preview ? draftAt(state.doc, preview.anchor).at : undefined;
}

export function syncDictation(editor: Editor | null, next: DictationPreview | null) {
  if (!editor || editor.isDestroyed) return;
  const { state, view } = editor;
  const shown = key.getState(state)?.text ?? null;
  if (shown?.committed === next?.committed && shown?.tentative === next?.tentative) return;
  // How far the words reach below the visible part of the draft.
  const below = () => {
    const words = view.dom.querySelector("[data-dictation-preview]");
    return words
      ? words.getBoundingClientRect().bottom - view.dom.getBoundingClientRect().bottom
      : 0;
  };
  // Someone who scrolled away to read or type elsewhere stays there.
  const following = below() <= 1;
  view.dispatch(state.tr.setMeta(key, next).setMeta("addToHistory", false));
  const previous = shown && shown.committed + shown.tentative;
  const text = next && next.committed + next.tentative;
  const preview = view.dom.querySelector<HTMLElement>("[data-dictation-preview]");
  if (!preview || !next || !text) return;
  const follow = () => {
    if (following) view.dom.scrollTop += Math.max(0, below());
  };

  // Only reveal a short, newly appended suffix. Corrections and catch-up bursts are instant.
  // A new widget replaces this one on every update, so an old frame can never queue more text.
  const win = preview.ownerDocument.defaultView;
  const moving = preview.querySelector("span");
  if (
    !win ||
    !moving ||
    previous === null ||
    !text.startsWith(previous) ||
    text.length - previous.length > Math.min(20, next.tentative.length) ||
    win.matchMedia("(prefers-reduced-motion: reduce)").matches
  ) {
    return follow();
  }
  const suffix = text.slice(previous.length);
  const letters = Array.from(graphemes.segment(suffix), (part) => part.segment);
  if (letters.length < 2 || /^\p{Mark}/u.test(suffix)) return follow();
  const rendered = next.tentative;
  const prefix = rendered.slice(0, rendered.length - suffix.length);
  const began = win.performance.now();
  const duration = Math.min(84, letters.length * 14);
  const reveal = (now: number) => {
    if (!preview.isConnected) return;
    const progress = Math.max(0, (now - began) / duration);
    const count = 1 + Math.floor(progress * letters.length);
    if (count >= letters.length) {
      moving.textContent = rendered;
      follow();
      return;
    }
    moving.textContent = prefix + letters.slice(0, count).join("");
    win.requestAnimationFrame(reveal);
  };
  reveal(began);
  follow();
}
