import { Extension } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import {
  Plugin,
  PluginKey,
  TextSelection,
  type EditorState,
  type Transaction,
} from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

const DICTATION_PLACEHOLDER_PREVIEW_CHARACTERS = 20;

export interface DictationPlaceholder {
  readonly start: number;
  readonly end: number;
  readonly source: string;
  readonly id: string;
  readonly text: string;
  readonly live: boolean;
}

// The T3C Dictation daemon writes these into focused fields: <🔴={id}/> while waiting and
// <🔴={id}>{text}</🔴> while streaming or after transcription.
const DICTATION_PLACEHOLDER_PATTERN = /<🔴=([A-Za-z0-9_-]*)(?:\/>|>([^\r\n]*?)<\/🔴>)/g;

export function collectDictationPlaceholders(text: string): DictationPlaceholder[] {
  if (!text.includes("<🔴=")) return [];
  const placeholders: DictationPlaceholder[] = [];
  for (const match of text.matchAll(DICTATION_PLACEHOLDER_PATTERN)) {
    const textMatch = match[2];
    placeholders.push({
      start: match.index,
      end: match.index + match[0].length,
      source: match[0],
      id: match[1] ?? "",
      text: textMatch ?? "",
      live: textMatch !== undefined,
    });
  }
  return placeholders;
}

/** The human-visible preview of a placeholder, showing at most the first 20 transcription characters. */
export function dictationPlaceholderPreview(text: string): string {
  const characters = Array.from(text);
  const prefix = characters.slice(0, DICTATION_PLACEHOLDER_PREVIEW_CHARACTERS).join("");
  return characters.length > DICTATION_PLACEHOLDER_PREVIEW_CHARACTERS ? `${prefix}…` : prefix;
}

export function dictationPlaceholderCardLabel(
  placeholder: Pick<DictationPlaceholder, "id" | "live" | "text">,
): string {
  if (!placeholder.live) return "🔴 …";
  const preview = dictationPlaceholderPreview(placeholder.text);
  return preview ? `🔴 ${preview}` : "🔴 …";
}

export interface DictationPlaceholderRange {
  readonly from: number;
  readonly to: number;
  readonly placeholder: DictationPlaceholder;
}

function collectTextblockPlaceholderRanges(
  block: ProseMirrorNode,
  contentStart: number,
): DictationPlaceholderRange[] {
  let blockText = "";
  block.forEach((child) => {
    blockText += child.isText ? (child.text ?? "") : "\uFFFC".repeat(child.nodeSize);
  });
  if (!blockText.includes("<🔴=")) return [];
  return collectDictationPlaceholders(blockText).map((placeholder) => ({
    from: contentStart + placeholder.start,
    to: contentStart + placeholder.end,
    placeholder,
  }));
}

/**
 * Finds placeholders inside textblocks. They stay ordinary editable text in the ProseMirror doc so
 * their exact source remains in the DOM and serialized prompt for the dictation tool to match.
 */
function findDictationPlaceholderRanges(doc: ProseMirrorNode): DictationPlaceholderRange[] {
  const ranges: DictationPlaceholderRange[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    if (node.type.spec.code) return false;
    ranges.push(...collectTextblockPlaceholderRanges(node, pos + 1));
    return false;
  });
  return ranges;
}

/**
 * Moves the caret over a placeholder as if it were one character. The raw source stays editable
 * text for the dictation tool, so plain arrow navigation would otherwise stop inside it.
 */
export function stepAcrossDictationPlaceholder(
  state: EditorState,
  direction: -1 | 1,
  shiftKey: boolean,
): Transaction | null {
  const { selection } = state;
  if (!selection.empty && !shiftKey) return null;
  const $head = selection.$head;
  if (!$head.parent.inlineContent || $head.parent.type.spec.code) return null;
  const ranges = collectTextblockPlaceholderRanges($head.parent, $head.start());
  if (ranges.length === 0) return null;
  const head = selection.head;
  for (const range of ranges) {
    const inside = head > range.from && head < range.to;
    const crosses = direction === -1 ? head === range.to || inside : head === range.from || inside;
    if (!crosses) continue;
    const target = direction === -1 ? range.from : range.to;
    const anchor = shiftKey ? selection.anchor : target;
    return state.tr.setSelection(TextSelection.create(state.doc, anchor, target)).scrollIntoView();
  }
  return null;
}

const DictationPlaceholderPluginKey = new PluginKey<DecorationSet>("composerDictationPlaceholder");

function buildDictationPlaceholderDecorations(doc: ProseMirrorNode): DecorationSet {
  const ranges = findDictationPlaceholderRanges(doc);
  if (ranges.length === 0) return DecorationSet.empty;
  return DecorationSet.create(
    doc,
    ranges.map(({ from, to, placeholder }) =>
      Decoration.inline(from, to, {
        class: "composer-dictation-placeholder",
        "data-dictation-placeholder": placeholder.live ? "live" : "waiting",
        "data-dictation-placeholder-preview": dictationPlaceholderCardLabel(placeholder),
      }),
    ),
  );
}

export const ComposerDictationPlaceholderExtension = Extension.create({
  name: "composer-dictation-placeholder",
  addProseMirrorPlugins() {
    return [
      new Plugin<DecorationSet>({
        key: DictationPlaceholderPluginKey,
        state: {
          init: (_, state) => buildDictationPlaceholderDecorations(state.doc),
          apply: (tr, old, _, state) =>
            tr.docChanged ? buildDictationPlaceholderDecorations(state.doc) : old,
        },
        props: {
          decorations: (state) => DictationPlaceholderPluginKey.getState(state),
        },
      }),
    ];
  },
});
