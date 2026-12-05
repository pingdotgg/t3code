import { Extension, type Editor, type JSONContent } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import type { ComposerContextClipboardFragment } from "@t3tools/contracts";

import {
  composerVimOffset,
  composerVimPosition,
  isPairedLowSurrogate,
  projectComposerVimDocument,
} from "./composer-vim-projection";
import type { VimMode } from "./vim/vimBuffer";

export type { VimMode as ComposerVimMode } from "./vim/vimBuffer";

export interface ComposerVimState {
  readonly mode: VimMode;
  /** Keys of a command still being typed, such as `2d`. */
  readonly pending: string;
  readonly search: RegExp | null;
}

const INSERT_STATE: ComposerVimState = { mode: "insert", pending: "", search: null };
const composerVimKey = new PluginKey<ComposerVimState>("composer-vim");

export function readComposerVimState(state: EditorState): ComposerVimState {
  return composerVimKey.getState(state) ?? INSERT_STATE;
}

export function readComposerVimMode(state: EditorState): VimMode {
  return readComposerVimState(state).mode;
}

export function setComposerVimState(tr: Transaction, next: Partial<ComposerVimState>): Transaction {
  return tr.setMeta(composerVimKey, next).setMeta("addToHistory", false);
}

/** What the composer does for vim keys that belong to it rather than to the text. */
export interface ComposerVimHooks {
  /** Closes an open menu or suggestion; true when something closed. */
  dismiss(event: KeyboardEvent): boolean;
  /** Runs the composer's Enter, which sends or does nothing. */
  send(event: KeyboardEvent): void;
  /** Recalls an earlier or later prompt; true when it did. */
  history(direction: "backward" | "forward", event: KeyboardEvent): boolean;
  /** True when an app shortcut is bound to this key. */
  isAppShortcut(event: KeyboardEvent): boolean;
  /** Indents or outdents the list item at the cursor the way Tab does; true when it did. */
  indentList(more: boolean): boolean;
}

export interface ComposerVimController {
  handleKeyDown(event: KeyboardEvent, hooks: ComposerVimHooks): boolean;
  reset(): void;
  destroy(): void;
}

export interface ComposerVimOptions {
  /** Where the engine shows its `/` and `:` prompts and messages. */
  readonly panel: HTMLElement | null;
  readonly richText: boolean;
  /** Parses prompt Markdown into blocks, the way a paste does. */
  readonly parseMarkdown: (markdown: string) => JSONContent[];
  /** Serializes referenced context chip payloads for cross-draft yanks. */
  readonly buildContextFragment?: (contextIds: ReadonlyArray<string>) => string | null;
  /** Imports yanked context chip payloads into the current draft. */
  readonly importContextFragment?: (
    fragment: ComposerContextClipboardFragment,
  ) => ReadonlyMap<string, string>;
  /** The user's mappings and options, applied to the shared engine. */
  readonly vimrc: string;
}

const controllers = new WeakMap<EditorView, ComposerVimController>();
const readiness = new WeakMap<EditorView, Promise<void>>();

/** Settles once the engine for the latest enable has loaded and attached. */
export function whenComposerVimReady(view: EditorView): Promise<void> {
  return readiness.get(view) ?? Promise.resolve();
}

function registerComposerVimController(view: EditorView, controller: ComposerVimController | null) {
  if (controller) controllers.set(view, controller);
  else controllers.delete(view);
}

export function handleComposerVimKeyDown(
  view: EditorView,
  event: KeyboardEvent,
  hooks: ComposerVimHooks,
): boolean {
  return controllers.get(view)?.handleKeyDown(event, hooks) ?? false;
}

/** Resets vim state when the editor swaps to another draft without recreating the view. */
export function resetComposerVim(view: EditorView): void {
  controllers.get(view)?.reset();
}

/** Outside insert mode, typed text never reaches the draft. */
export function blocksComposerVimTextInput(state: EditorState): boolean {
  const { mode } = readComposerVimState(state);
  return mode !== "insert" && mode !== "replace";
}

/**
 * Turns vim mode on for an editor, loading the engine on first use. Returns the cleanup that
 * turns it back off, which also cancels a load still in flight.
 */
export function enableComposerVim(editor: Editor, options: ComposerVimOptions): () => void {
  let cancelled = false;
  let controller: ComposerVimController | null = null;
  const ready = import("./composer-vim-controller")
    .then(({ createComposerVimController }) => {
      if (cancelled || editor.isDestroyed) return;
      controller = createComposerVimController(editor, options);
      registerComposerVimController(editor.view, controller);
    })
    .catch(() => {});
  readiness.set(editor.view, ready);
  return () => {
    cancelled = true;
    if (!controller) return;
    if (!editor.isDestroyed) registerComposerVimController(editor.view, null);
    controller.destroy();
    controller = null;
  };
}

function cursorDecorations(state: EditorState, vim: ComposerVimState): Decoration[] {
  if (vim.mode !== "normal") return [];
  const projection = projectComposerVimDocument(state.doc);
  const { head } = state.selection;
  const position = composerVimPosition(projection, composerVimOffset(projection, head));
  const $position = state.doc.resolve(position);
  const after = $position.nodeAfter;
  if (after?.isInline && !after.isText) {
    return [
      Decoration.node(position, position + after.nodeSize, { class: "composer-vim-cursor-atom" }),
    ];
  }
  if (after?.isText && $position.parent.inlineContent) {
    const character = after.text!.length >= 2 && isPairedLowSurrogate(after.text!, 1) ? 2 : 1;
    return [Decoration.inline(position, position + character, { class: "composer-vim-cursor" })];
  }
  return [Decoration.widget(position, emptyCursor, { key: "composer-vim-cursor", side: 1 })];
}

function emptyCursor() {
  const cursor = document.createElement("span");
  cursor.className = "composer-vim-cursor-empty";
  return cursor;
}

const searchDecorationCache = new WeakMap<
  ProseMirrorNode,
  { readonly query: RegExp; readonly decorations: Decoration[] }
>();

const MAX_SEARCH_DECORATIONS = 500;
const MAX_SEARCH_SCAN_STEPS = 10_000;

function searchDecorations(state: EditorState, query: RegExp): Decoration[] {
  const cached = searchDecorationCache.get(state.doc);
  if (cached?.query === query) return cached.decorations;
  const projection = projectComposerVimDocument(state.doc);
  const flags = `g${query.ignoreCase ? "i" : ""}${query.unicode ? "u" : ""}m`;
  let pattern: RegExp;
  try {
    pattern = new RegExp(query.source, flags);
  } catch {
    return [];
  }
  const decorations: Decoration[] = [];
  let steps = 0;
  for (const match of projection.text.matchAll(pattern)) {
    if (++steps > MAX_SEARCH_SCAN_STEPS) break;
    if (match[0].length === 0) continue;
    const from = composerVimPosition(projection, match.index);
    const to = composerVimPosition(projection, match.index + match[0].length);
    if (to > from) decorations.push(Decoration.inline(from, to, { class: "composer-vim-search" }));
    if (decorations.length >= MAX_SEARCH_DECORATIONS) break;
  }
  searchDecorationCache.set(state.doc, { query, decorations });
  return decorations;
}

export const ComposerVimExtension = Extension.create({
  name: "composer-vim",
  addProseMirrorPlugins() {
    return [
      new Plugin<ComposerVimState>({
        key: composerVimKey,
        state: {
          init: () => INSERT_STATE,
          apply(tr, value) {
            const next = tr.getMeta(composerVimKey) as Partial<ComposerVimState> | undefined;
            return next ? { ...value, ...next } : value;
          },
        },
        props: {
          attributes: (state): Record<string, string> => {
            const { mode } = readComposerVimState(state);
            return mode === "insert" ? {} : { "data-vim-mode": mode.replace(" ", "-") };
          },
          decorations(state) {
            const vim = readComposerVimState(state);
            if (vim.mode === "insert" && !vim.search) return null;
            const decorations = [
              ...cursorDecorations(state, vim),
              ...(vim.search ? searchDecorations(state, vim.search) : []),
            ];
            return decorations.length > 0 ? DecorationSet.create(state.doc, decorations) : null;
          },
        },
      }),
    ];
  },
});
