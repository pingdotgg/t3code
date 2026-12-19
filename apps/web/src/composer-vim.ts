import { Extension, type Editor, type JSONContent } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import {
  NodeSelection,
  Plugin,
  PluginKey,
  type EditorState,
  type Transaction,
} from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import type { ComposerContextClipboardFragment } from "@t3tools/contracts";

import { isElementOfAnyWindow } from "./lib/ownerWindow";
import {
  composerVimOffset,
  composerVimPosition,
  projectComposerVimDocument,
} from "./composer-vim-projection";
import { normalizeVimMatch, type VimMode, vimSearchPattern } from "./vim/vimBuffer";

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

export function setComposerVimState(
  tr: Transaction,
  next: Partial<ComposerVimState> = INSERT_STATE,
): Transaction {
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
}

export interface ComposerVimController {
  handleKeyDown(event: KeyboardEvent, hooks: ComposerVimHooks): boolean;
  claimsMapping(event: KeyboardEvent): boolean;
  /** Handles text produced by dead-key sequences in non-insert vim modes. */
  handleTextInput(text: string): boolean;
  /** Updates vim mode when the editor transitions between disabled and editable. */
  onEditableChange(editable: boolean): void;
  saveHistory(state: EditorState): void;
  /** Resets vim state when the editor swaps to another draft without recreating the view. */
  reset(): void;
  destroy(): void;
}

export interface ComposerVimOptions {
  /** Where the engine shows its `/` and `:` prompts and messages. */
  readonly panel: HTMLElement | null;
  readonly pasteTooLarge: string;
  readonly richText: boolean;
  readonly literalText?: boolean;
  readonly onClipboardPaste?: (text: string) => boolean;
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

const controllers = new WeakMap<Element, ComposerVimController>();
const loading = new WeakMap<EditorView, { escape: boolean }>();

/** The vim controller attached to an editor, once its engine has loaded. */
export function composerVimController(view: EditorView): ComposerVimController | undefined {
  return controllers.get(view.dom);
}

export function resetComposerVim(view: EditorView): void {
  const pending = loading.get(view);
  if (pending) pending.escape = false;
  else composerVimController(view)?.reset();
}

export function composerVimClaimsMapping(event: KeyboardEvent): boolean {
  const editor = isElementOfAnyWindow(event.target) && event.target.closest("[data-vim-enabled]");
  return !!editor && controllers.get(editor)?.claimsMapping(event) === true;
}

export function isEscapeKey(event: KeyboardEvent) {
  return (
    event.key === "Escape" ||
    (event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      (event.key === "[" || event.code === "BracketLeft"))
  );
}

export function handleComposerVimKeyDown(
  view: EditorView,
  event: KeyboardEvent,
  hooks: ComposerVimHooks,
) {
  const controller = composerVimController(view);
  if (controller) return controller.handleKeyDown(event, hooks);
  const pending = loading.get(view);
  if (!pending || !view.editable || event.isComposing) return false;
  if (pending.escape) {
    if (event.key === "Tab" || event.key === "PageUp" || event.key === "PageDown") return false;
    return isEscapeKey(event) || (!event.ctrlKey && !event.metaKey && !event.altKey);
  }
  if (!isEscapeKey(event)) return false;
  if (!hooks.dismiss(event)) pending.escape = true;
  return true;
}

/** Outside insert mode, typed text never reaches the draft. */
export function blocksComposerVimTextInput(view: EditorView): boolean {
  if (loading.get(view)?.escape) return true;
  const { mode } = readComposerVimState(view.state);
  return mode !== "insert" && mode !== "replace";
}

/**
 * Turns vim mode on for an editor, loading the engine on first use. Returns the cleanup that
 * turns it back off, which also cancels a load still in flight.
 */
export function enableComposerVim(editor: Editor, options: ComposerVimOptions): () => void {
  let cancelled = false;
  const view = editor.view;
  const dom = view.dom;
  const pending = { escape: false };
  const onFocusOut = () => {
    pending.escape = false;
  };
  // Capture-phase navigation must leave Ctrl+[ to the composer even during the import.
  dom.setAttribute("data-vim-enabled", "true");
  dom.addEventListener("focusout", onFocusOut);
  loading.set(view, pending);
  void import("./composer-vim-controller")
    .then(({ createComposerVimController }) => {
      if (cancelled || editor.isDestroyed) return;
      dom.removeEventListener("focusout", onFocusOut);
      loading.delete(view);
      controllers.set(dom, createComposerVimController(editor, options, pending.escape));
    })
    .catch((error) => {
      dom.removeEventListener("focusout", onFocusOut);
      if (!cancelled) {
        loading.delete(view);
        dom.removeAttribute("data-vim-enabled");
      }
      console.error("Failed to load composer vim mode", error);
    });
  return () => {
    cancelled = true;
    dom.removeAttribute("data-vim-enabled");
    dom.removeEventListener("focusout", onFocusOut);
    loading.delete(view);
    controllers.get(dom)?.destroy();
    controllers.delete(dom);
  };
}

function cursorDecorations(state: EditorState, vim: ComposerVimState): Decoration[] {
  if (vim.mode !== "normal") return [];
  const projection = projectComposerVimDocument(state.doc);
  const position =
    state.selection instanceof NodeSelection
      ? state.selection.from
      : composerVimPosition(projection, composerVimOffset(projection, state.selection.head));
  const $position = state.doc.resolve(position);
  const after = $position.nodeAfter;
  if (after && ((after.isInline && !after.isText) || (after.isLeaf && after.isBlock))) {
    return [
      Decoration.node(position, position + after.nodeSize, { class: "composer-vim-cursor-atom" }),
    ];
  }
  if (after?.isText && $position.parent.inlineContent) {
    const character = after.text!.codePointAt(0)! > 0xffff ? 2 : 1;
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
  const pattern = vimSearchPattern(query);
  const decorations: Decoration[] = [];
  let steps = 0;
  for (const match of projection.text.matchAll(pattern)) {
    if (++steps > MAX_SEARCH_SCAN_STEPS) break;
    normalizeVimMatch(match);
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
