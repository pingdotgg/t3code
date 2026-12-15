import { closeHistory, isHistoryTransaction } from "@tiptap/pm/history";
import type { Transaction } from "@tiptap/pm/state";
import { Mapping, ReplaceStep, type StepMap } from "@tiptap/pm/transform";

// A bulk edit may coalesce replacements into one step. Bookmarks in the gaps still survive.
const preciseMaps = new WeakMap<StepMap, StepMap>();

export function recordComposerStepMap(step: StepMap, precise: StepMap) {
  preciseMaps.set(step, precise);
}

export function composerBookmarkMapping(tr: Transaction): Mapping {
  if (!tr.mapping.maps.some((map) => preciseMaps.has(map))) return tr.mapping;
  return new Mapping(tr.mapping.maps.map((map) => preciseMaps.get(map) ?? map));
}

// Whole-draft rewrites make all edits adjacent; explicit boundaries keep change kinds separate.
export const COMPOSER_UNDO_GROUP_DELAY = 1000;

export type ComposerChangeKind = "insert" | "delete" | "other";

const CLIPBOARD_EDIT_META = "composerClipboardEdit";
const COMPOSITION_REPLACE_META = "composerCompositionReplace";

/** Tag custom paste/cut dispatches; ProseMirror only tags its built-in paths. */
export function markAsClipboardEdit(tr: Transaction, event: "paste" | "cut"): Transaction {
  return tr.setMeta(CLIPBOARD_EDIT_META, event);
}

export function isPasteTransaction(tr: Transaction): boolean {
  return tr.getMeta("uiEvent") === "paste" || tr.getMeta(CLIPBOARD_EDIT_META) === "paste";
}

/** Start a replacement undo group, keeping the IME edits together and prior typing separate. */
export function markAsCompositionReplace(tr: Transaction): Transaction {
  return closeHistory(tr).setMeta(COMPOSITION_REPLACE_META, true);
}

function changeKindOf(tr: Transaction): ComposerChangeKind | null {
  if (!tr.docChanged) return null;
  const uiEvent = tr.getMeta("uiEvent");
  if (uiEvent === "paste" || uiEvent === "drop" || uiEvent === "cut") return "other";
  if (tr.getMeta(CLIPBOARD_EDIT_META) != null) return "other";
  // IME input replaces its own range on each keystroke; it is still typing.
  if (tr.getMeta("composition") != null || tr.getMeta(COMPOSITION_REPLACE_META)) return "insert";
  // Multi-step edits (such as wrapping a selection) are distinct commands, not typing.
  if (tr.steps.length !== 1) return "other";
  const [step] = tr.steps;
  if (!(step instanceof ReplaceStep)) return "other";
  const inserts = step.slice.size > 0;
  const deletes = step.to > step.from;
  return inserts && !deletes ? "insert" : deletes && !inserts ? "delete" : "other";
}

/** Must run before the transaction is applied. */
export function groupUndoByChangeKind(
  tr: Transaction,
  previous: ComposerChangeKind | null,
): ComposerChangeKind | null {
  if (isHistoryTransaction(tr)) return "other";
  const kind = changeKindOf(tr);
  if (kind === null) return previous;
  if (previous !== null && (kind !== previous || kind === "other")) closeHistory(tr);
  return kind;
}
