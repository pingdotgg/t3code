import { Extension } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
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

/**
 * Finds placeholders inside textblocks. They stay ordinary editable text in the ProseMirror doc so
 * their exact source remains in the DOM and serialized prompt for the dictation tool to match.
 */
function findDictationPlaceholderRanges(doc: ProseMirrorNode): DictationPlaceholderRange[] {
  const ranges: DictationPlaceholderRange[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    if (node.type.spec.code) return false;
    let blockText = "";
    node.forEach((child) => {
      blockText += child.isText ? (child.text ?? "") : "\uFFFC".repeat(child.nodeSize);
    });
    if (!blockText.includes("<🔴=")) return false;
    const contentStart = pos + 1;
    for (const placeholder of collectDictationPlaceholders(blockText)) {
      ranges.push({
        from: contentStart + placeholder.start,
        to: contentStart + placeholder.end,
        placeholder,
      });
    }
    return false;
  });
  return ranges;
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
