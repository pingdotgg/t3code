import type { Editor } from "@tiptap/core";
import { newlineInCode, splitBlockKeepMarks } from "@tiptap/pm/commands";
import {
  closeHistory,
  isHistoryTransaction,
  redo,
  redoDepth,
  undo,
  undoDepth,
} from "@tiptap/pm/history";
import { Fragment, type Node as ProseMirrorNode, Slice } from "@tiptap/pm/model";
import { Selection, TextSelection, type Transaction } from "@tiptap/pm/state";
import { Mapping } from "@tiptap/pm/transform";
import type { EditorView } from "@tiptap/pm/view";
import { decodeComposerContextFragment } from "@t3tools/shared/composerContextClipboard";

import { importPastedComposerText } from "./components/composerInlineTokenPaste";
import { indentCodeBlock, indentedNewlineInCodeBlock } from "@t3tools/client-runtime/composer-editor/code-block";
import { collapseShownMarkdownSource } from "@t3tools/client-runtime/composer-editor/markdown-source";
import {
  serializeEditorDoc,
  serializeSelection,
  splitOrLiftListItem,
} from "@t3tools/client-runtime/composer-editor/rich-text-doc";
import {
  type ComposerVimController,
  type ComposerVimHooks,
  type ComposerVimOptions,
  type ComposerVimState,
  readComposerVimState,
  setComposerVimState,
} from "./composer-vim";
import {
  composerVimInlineContent,
  composerVimOffset,
  composerVimPosition,
  projectComposerVimDocument,
  replaceComposerVimAtoms,
  type ComposerVimProjection,
} from "./composer-vim-projection";
import { collectInlineContextIds } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import type { VimBuffer } from "./vim/vimBuffer";
import {
  attachVimHost,
  clearVimSearch,
  detachVimHost,
  enterVimInsertMode,
  enterVimNormalMode,
  handleVimKey,
  readVimMode,
  readVimPendingKeys,
  setVimClipboardCodec,
  type VimChange,
  VimHost,
  vimKeyName,
} from "./vim/vimEngine";
import { applyVimrc } from "./vim/vimrc";
import { isMacPlatform } from "./lib/utils";

const LIST_ITEMS = new Set(["listItem", "taskItem"]);
const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "AltGraph", "CapsLock"]);
/** Keys the engine may handle in normal and visual mode even though the browser names them. */
const ENGINE_NAMED_KEYS = new Set([
  "Backspace",
  "Delete",
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
  "Insert",
]);
// Off macOS, Ctrl is the app's own modifier. These are the vim keys worth taking from it, and
// only while no app shortcut uses them.
const PORTABLE_CTRL_KEYS = new Set(["r", "d", "u", "a", "x", "o", "i", "e", "y"]);
const RICH_REGISTER_LIMIT = 64;

/** Prompt text for an atom, so a chip reads as its reference outside the composer. */
function describeAtom(node: ProseMirrorNode): string {
  const { schema } = node.type;
  const doc = node.isInline
    ? schema.topNodeType.create(null, schema.nodes.paragraph!.create(null, node))
    : schema.topNodeType.create(null, node);
  return serializeEditorDoc(doc).value;
}

setVimClipboardCodec({
  encode: (text) => replaceComposerVimAtoms(text, describeAtom),
  decode: (text) => text,
});

interface RichRegisterEntry {
  readonly markdown: string;
  readonly contextFragment: string | null;
}

// Registers hold text. Text whose Markdown says more (chips, styles, headings, list items) keeps
// that Markdown and any referenced context payloads here, found again by the text when pasted.
const richRegisterText = new Map<string, RichRegisterEntry>();

function registerKey(text: string) {
  return text.endsWith("\n") ? text.slice(0, -1) : text;
}

function rememberRichText(text: string, markdown: string, contextFragment: string | null) {
  const key = registerKey(text);
  if (!key) return;
  richRegisterText.delete(key);
  const normalized = registerKey(markdown);
  if (normalized === key && contextFragment === null) return;
  richRegisterText.set(key, { markdown: normalized, contextFragment });
  if (richRegisterText.size > RICH_REGISTER_LIMIT) {
    richRegisterText.delete(richRegisterText.keys().next().value!);
  }
}

interface PasteContext {
  readonly text: string;
  readonly register: string | undefined;
  readonly linewise: boolean;
  readonly after: boolean;
  readonly repeat: number;
}

/** The engine sets `pasting` around the replacements a put makes. */
class ComposerVimHost extends VimHost {
  pasting: PasteContext | null = null;
  beginAsyncPaste: (() => number) | undefined;
  canFinishAsyncPaste: ((token: number) => boolean) | undefined;
  finishAsyncPaste: (() => void) | undefined;
  declare readonly buffer: ComposerVimBuffer;

  // Operators read what they yank or delete through these two.
  override getRange(from: { line: number; ch: number }, to: { line: number; ch: number }) {
    const text = super.getRange(from, to);
    this.remember(text, this.indexFromPos(from), this.indexFromPos(to));
    return text;
  }
  override getSelection() {
    const text = super.getSelection();
    const { anchor, head } = this.buffer.selection;
    this.remember(text, Math.min(anchor, head), Math.max(anchor, head));
    return text;
  }
  private remember(text: string, from: number, to: number) {
    if (!text) return;
    const markdown = this.buffer.richText ? this.buffer.markdownBetween(from, to) : text;
    const contextFragment = this.buffer.buildContextFragment(markdown);
    if (this.buffer.richText || contextFragment !== null) {
      rememberRichText(text, markdown, contextFragment);
    }
  }
}

class ComposerVimBuffer implements VimBuffer {
  host: ComposerVimHost | null = null;
  hooks: ComposerVimHooks | null = null;

  constructor(
    private readonly editor: Editor,
    private readonly options: ComposerVimOptions,
  ) {}

  get view(): EditorView {
    return this.editor.view;
  }
  get richText() {
    return this.options.richText;
  }
  get projection(): ComposerVimProjection {
    return projectComposerVimDocument(this.view.state.doc);
  }
  get text() {
    return this.projection.text;
  }
  get lineStarts() {
    return this.projection.lineStarts;
  }
  get selection() {
    const { anchor, head } = this.view.state.selection;
    const projection = this.projection;
    return {
      anchor: composerVimOffset(projection, anchor),
      head: composerVimOffset(projection, head),
    };
  }
  get editable() {
    return this.view.editable;
  }
  get input() {
    return this.view.dom as HTMLElement;
  }
  get scroller() {
    return this.view.dom as HTMLElement;
  }

  private dispatch(tr: Transaction) {
    this.view.dispatch(tr);
  }

  private selectionAt(doc: ProseMirrorNode, anchor: number, head: number) {
    const $anchor = doc.resolve(anchor);
    const $head = doc.resolve(head);
    if ($anchor.parent.inlineContent && $head.parent.inlineContent) {
      return TextSelection.create(doc, anchor, head);
    }
    return anchor === head ? Selection.near($head) : TextSelection.between($anchor, $head);
  }

  setSelection(anchor: number, head: number) {
    const projection = this.projection;
    const { state } = this.view;
    const selection = this.selectionAt(
      state.doc,
      composerVimPosition(projection, anchor),
      composerVimPosition(projection, head),
    );
    if (selection.eq(state.selection)) return;
    this.dispatch(state.tr.setSelection(selection));
  }

  /** A line break the projection made between blocks, rather than a newline in the text. */
  private isBlockBreak(projection: ComposerVimProjection, offset: number) {
    if (offset <= 0 || offset >= projection.text.length + 1) return false;
    return projection.positions[offset]! - projection.positions[offset - 1]! > 1;
  }

  /** Deletes a range; whole lines with nothing replacing them go with their blocks. */
  private deleteRange(
    tr: Transaction,
    projection: ComposerVimProjection,
    from: number,
    to: number,
    wholeLines = false,
  ) {
    const start = composerVimPosition(projection, from);
    if (from === to) return start;
    const lineStart = (offset: number) => offset === 0 || this.isBlockBreak(projection, offset);
    if (wholeLines && lineStart(from) && to < projection.text.length && lineStart(to)) {
      // Whole lines go with their blocks, so the next line keeps its own kind.
      const blockStart = (position: number) => {
        const $position = tr.doc.resolve(position);
        return $position.parent.isTextblock ? $position.before() : position;
      };
      const blockFrom = blockStart(start);
      tr.deleteRange(blockFrom, blockStart(composerVimPosition(projection, to)));
      return tr.mapping.map(blockFrom);
    }
    tr.delete(start, composerVimPosition(projection, to));
    return tr.mapping.map(start);
  }

  /** Breaks the line the way the text's newline asks: a newline in code, a new item in a list. */
  private split(tr: Transaction, at: number) {
    const $at = tr.doc.resolve(at);
    const steps = tr.steps.length;
    const { schema } = tr.doc.type;
    if ($at.parent.type.spec.code) {
      tr.insertText("\n", at);
    } else if (!$at.parent.inlineContent) {
      tr.insert(at, schema.nodes.paragraph!.create());
    } else {
      const item = $at.depth > 1 ? $at.node(-1) : null;
      if (item && LIST_ITEMS.has(item.type.name)) {
        const attrs =
          item.type.name === "taskItem" ? { ...item.attrs, checked: false } : item.attrs;
        tr.split(at, 2, [{ type: item.type, attrs }]);
      } else {
        const heading = $at.parent.type.name === "heading";
        if (heading && $at.parentOffset === 0) {
          tr.insert($at.before(), schema.nodes.paragraph!.create());
        } else {
          tr.split(at, 1, heading ? [{ type: schema.nodes.paragraph! }] : undefined);
        }
      }
    }
    return tr.mapping.slice(steps).map(at, 1);
  }

  private insertText(tr: Transaction, start: number, text: string) {
    const { schema } = tr.doc.type;
    let at = start;
    text.split("\n").forEach((line, index) => {
      if (index > 0) at = this.split(tr, at);
      if (!line) return;
      const $at = tr.doc.resolve(at);
      if ($at.parent.type.spec.code) {
        const plain = replaceComposerVimAtoms(line, describeAtom);
        tr.insertText(plain, at);
        at += plain.length;
        return;
      }
      const content = composerVimInlineContent(line, schema, $at.marks());
      if (!$at.parent.inlineContent) {
        tr.insert(at, schema.nodes.paragraph!.create(null, content));
        at += content.size + 1;
        return;
      }
      tr.insert(at, content);
      at += content.size;
    });
    return at;
  }

  replace(from: number, to: number, text: string) {
    const paste = this.host?.pasting;
    if (
      paste &&
      this.richText &&
      !this.host?.state.vim?.visualMode &&
      this.pasteRich(from, to, paste)
    ) {
      return;
    }
    const projection = this.projection;
    const tr = this.view.state.tr;
    // Deleted lines take their blocks along, so the next line keeps its own kind. Replaced lines
    // keep the first block, as typing over them would.
    const at = this.deleteRange(tr, projection, from, to, text === "");
    if (text) this.insertText(tr, at, text);
    if (tr.docChanged) this.dispatch(tr);
  }

  markdownBetween(from: number, to: number) {
    const projection = this.projection;
    const { doc } = this.view.state;
    let start = composerVimPosition(projection, from);
    let end = composerVimPosition(projection, to);
    const wholeLines =
      (from === 0 || this.isBlockBreak(projection, from)) &&
      (to === projection.text.length || this.isBlockBreak(projection, to));
    if (wholeLines) {
      const $start = doc.resolve(start);
      if ($start.parent.isTextblock) start = $start.before();
      // A linewise range ends at the next line's start; its block ends before that.
      const $end = doc.resolve(to === projection.text.length ? end : projection.positions[to - 1]!);
      if ($end.parent.isTextblock) end = $end.after();
    }
    try {
      return serializeSelection(doc, start, end);
    } catch {
      return replaceComposerVimAtoms(projection.text.slice(from, to), describeAtom);
    }
  }

  buildContextFragment(markdown: string): string | null {
    const build = this.options.buildContextFragment;
    if (!build) return null;
    const contextIds = Array.from(new Set(collectInlineContextIds(markdown)));
    return contextIds.length > 0 ? build(contextIds) : null;
  }

  /** Puts text from a register that remembered its Markdown, or from the system clipboard. */
  private pasteRich(from: number, to: number, paste: PasteContext) {
    const remembered = richRegisterText.get(registerKey(paste.text));
    const fromClipboard = paste.register === "+" || paste.register === "*";
    if (remembered === undefined && !(fromClipboard && containsMarkdownSyntax(paste.text))) {
      return false;
    }
    const { state } = this.view;
    const projection = this.projection;
    // Code blocks keep raw text; rich Markdown parsing would split or inject disallowed marks.
    const targetPos = composerVimPosition(
      projection,
      paste.linewise
        ? (projection.lineStarts[this.host!.posFromIndex(paste.after ? from : to).line] ?? 0)
        : from,
    );
    if (state.doc.resolve(targetPos).parent.type.spec.code) return false;
    let body = remembered?.markdown ?? registerKey(paste.text);
    if (remembered?.contextFragment) {
      const fragment = decodeComposerContextFragment(remembered.contextFragment);
      if (fragment) {
        body = importPastedComposerText(
          { text: body, context: fragment },
          this.options.importContextFragment,
        );
      }
    }
    const markdown = Array.from({ length: paste.repeat }, () => body).join(
      paste.linewise ? "\n" : "",
    );
    const { schema } = state;
    let nodes: ProseMirrorNode[];
    try {
      nodes = this.options.parseMarkdown(markdown).map((json) => schema.nodeFromJSON(json));
    } catch {
      return false;
    }
    if (nodes.length === 0) return false;
    const tr = state.tr;
    if (paste.linewise) {
      // The engine puts linewise text at the end of the line (after) or its start (before).
      const $line = state.doc.resolve(targetPos);
      const only = nodes.length === 1 ? nodes[0]! : null;
      // Items pasted into their own kind of list join it, beside the current item.
      let depth = $line.depth - 1;
      while (depth > 0 && $line.node(depth).type !== only?.type) depth -= 1;
      if (only && depth > 0) {
        const at = paste.after ? $line.after(depth + 1) : $line.before(depth + 1);
        tr.insert(at, only.content);
        this.dispatch(tr.setSelection(Selection.near(tr.doc.resolve(at + 1))));
        return true;
      }
      const top = $line.depth > 0 ? (paste.after ? $line.after(1) : $line.before(1)) : 0;
      tr.insert(top, Fragment.from(nodes));
      this.dispatch(tr.setSelection(Selection.near(tr.doc.resolve(top + 1))));
      return true;
    }
    const at = this.deleteRange(tr, projection, from, to);
    const first = nodes[0]!;
    if (nodes.length === 1 && first.type.name === "paragraph") {
      tr.insert(at, first.content);
    } else {
      const open = (node: ProseMirrorNode) => (node.type.name === "paragraph" ? 1 : 0);
      tr.replace(at, at, new Slice(Fragment.from(nodes), open(first), open(nodes.at(-1)!)));
    }
    this.dispatch(tr);
    return true;
  }

  newline() {
    const { editor, view } = this;
    const instance = editor;
    if (this.richText && splitOrLiftListItem(instance, collapseShownMarkdownSource)) return;
    if (indentedNewlineInCodeBlock(view.state, (tr) => view.dispatch(tr))) return;
    if (newlineInCode(view.state, (tr) => view.dispatch(tr))) return;
    if (this.richText) {
      instance
        .chain()
        .command(collapseShownMarkdownSource)
        .command(({ state, dispatch }) => splitBlockKeepMarks(state, dispatch))
        .run();
      return;
    }
    splitBlockKeepMarks(view.state, (tr) => view.dispatch(tr));
  }

  indent(fromLine: number, toLine: number, more: boolean) {
    for (let line = fromLine; line <= toLine; line += 1) {
      const projection = this.projection;
      const start = projection.lineStarts[line];
      if (start === undefined) return;
      this.setSelection(start, start);
      const { state } = this.view;
      const $start = state.selection.$from;
      if ($start.parent.type.spec.code) {
        indentCodeBlock(state, more ? "in" : "out", (tr) => this.view.dispatch(tr));
        continue;
      }
      const item = $start.depth > 1 ? $start.node(-1) : null;
      // List items indent the way Tab does; spaces would land inside the item's text.
      if (item && LIST_ITEMS.has(item.type.name)) {
        this.hooks?.indentList(more);
        continue;
      }
      if (more) {
        this.replace(start, start, "  ");
      } else {
        const leading = /^ {1,2}/.exec(projection.text.slice(start))?.[0].length ?? 0;
        if (leading > 0) this.replace(start, start + leading, "");
      }
    }
  }

  // Vim undoes a whole command or insert at once, while the composer's history groups by time
  // and kind. Undo steps back to the history depth the previous command finished at.
  private readonly checkpoints: number[] = [0];
  private readonly redoTargets: number[] = [];
  private lastCheckpointDoc: ProseMirrorNode | null = null;
  private lastCheckpointValue = "";
  private lastCheckpointDepth = 0;

  resetCheckpoints() {
    this.dispatch(closeHistory(this.view.state.tr).setMeta("addToHistory", false));
    const depth = undoDepth(this.view.state);
    this.checkpoints.length = 0;
    for (let i = 0; i <= depth; i += 1) this.checkpoints.push(i);
    this.redoTargets.length = 0;
    this.lastCheckpointDoc = this.view.state.doc;
    this.lastCheckpointDepth = depth;
    this.lastCheckpointValue = serializeEditorDoc(this.view.state.doc).value;
  }

  checkpoint() {
    if (this.view.state.doc === this.lastCheckpointDoc) return;
    // The next edit starts its own history event, however soon it follows this one.
    this.dispatch(closeHistory(this.view.state.tr).setMeta("addToHistory", false));
    const depth = undoDepth(this.view.state);
    const value = serializeEditorDoc(this.view.state.doc).value;
    this.lastCheckpointDoc = this.view.state.doc;
    while (this.checkpoints.length > 0 && this.checkpoints.at(-1)! > depth) this.checkpoints.pop();
    if (value === this.lastCheckpointValue) {
      this.lastCheckpointDepth = depth;
      return;
    }
    if (depth > 0 && depth === this.lastCheckpointDepth) {
      // History hit its depth cap and dropped its oldest entry, shifting depths down by one.
      for (let i = 0; i < this.checkpoints.length; i += 1) {
        this.checkpoints[i] = Math.max(0, this.checkpoints[i]! - 1);
      }
    }
    this.lastCheckpointValue = value;
    this.lastCheckpointDepth = depth;
    if (this.checkpoints.at(-1) !== depth) this.checkpoints.push(depth);
  }

  clearRedoTargets() {
    this.redoTargets.length = 0;
  }

  undo() {
    const { view } = this;
    const depth = undoDepth(view.state);
    if (depth === 0) return;
    while (this.checkpoints.length > 0 && this.checkpoints.at(-1)! >= depth) this.checkpoints.pop();
    const target = this.checkpoints.at(-1) ?? 0;
    const before = serializeEditorDoc(view.state.doc).value;
    for (let guard = 0; guard < 1000; guard += 1) {
      const current = undoDepth(view.state);
      const changed = serializeEditorDoc(view.state.doc).value !== before;
      if ((current <= target && changed) || current === 0) break;
      if (!undo(view.state, (tr) => view.dispatch(tr))) break;
    }
    this.redoTargets.push(depth);
    this.lastCheckpointDoc = view.state.doc;
    this.lastCheckpointDepth = undoDepth(view.state);
    this.lastCheckpointValue = serializeEditorDoc(view.state.doc).value;
  }

  redo() {
    const { view } = this;
    const target = this.redoTargets.pop() ?? undoDepth(view.state) + 1;
    for (let guard = 0; guard < 1000 && undoDepth(view.state) < target; guard += 1) {
      if (redoDepth(view.state) === 0 || !redo(view.state, (tr) => view.dispatch(tr))) break;
    }
    this.checkpoint();
  }

  coordsAt(offset: number) {
    try {
      return this.view.coordsAtPos(composerVimPosition(this.projection, offset), 1);
    } catch {
      return null;
    }
  }

  offsetAt(left: number, top: number) {
    const found = this.view.posAtCoords({ left, top });
    return found ? composerVimOffset(this.projection, found.pos) : null;
  }

  lineHeight() {
    const value = Number.parseFloat(getComputedStyle(this.view.dom).lineHeight);
    return Number.isFinite(value) ? value : 20;
  }

  setSearchHighlight(query: RegExp | null) {
    this.dispatch(setComposerVimState(this.view.state.tr, { search: query }));
  }

  showPanel(panel: HTMLElement | null) {
    const container = this.options.panel;
    if (!container) return;
    container.replaceChildren(...(panel ? [panel] : []));
    container.hidden = panel === null;
  }
}

function containsMarkdownSyntax(text: string) {
  return /[*_~`#>[\]@$-]|^\s*\d+[.)]\s/m.test(text);
}

function isEscapeKey(event: KeyboardEvent) {
  return (
    event.key === "Escape" ||
    (event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      (event.key === "[" || event.code === "BracketLeft"))
  );
}

export function createComposerVimController(
  editor: Editor,
  options: ComposerVimOptions,
): ComposerVimController & { readonly host: VimHost } {
  const isMac = isMacPlatform(navigator.platform);
  const { mappedKeys } = applyVimrc(options.vimrc);
  const buffer = new ComposerVimBuffer(editor, options);
  const host = new ComposerVimHost(buffer);
  buffer.host = host;
  let handling = false;
  let recallingHistory = false;
  let destroyed = false;
  let draftGeneration = 0;

  const publish = () => {
    if (destroyed || editor.isDestroyed) return;
    const next: ComposerVimState = {
      mode: readVimMode(host),
      // An open `:` or `/` prompt shows those keys itself.
      pending: host.state.dialog ? "" : readVimPendingKeys(host),
      search: readComposerVimState(editor.state).search,
    };
    const current = readComposerVimState(editor.state);
    if (current.mode === next.mode && current.pending === next.pending) return;
    editor.view.dispatch(setComposerVimState(editor.state.tr, next));
  };

  host.beginAsyncPaste = () => draftGeneration;
  host.canFinishAsyncPaste = (token) =>
    !destroyed && !editor.isDestroyed && token === draftGeneration;
  host.finishAsyncPaste = () => {
    if (destroyed || editor.isDestroyed) return;
    buffer.checkpoint();
    publish();
  };

  const run = (event: KeyboardEvent) => {
    handling = true;
    let handled: boolean;
    try {
      handled = handleVimKey(host, event);
    } finally {
      handling = false;
      host.pasting = null;
    }
    publish();
    return handled;
  };

  const returnToInsert = (clearSearch = false) => {
    if (destroyed || editor.isDestroyed) return;
    // A message about the last command no longer applies.
    if (!host.state.dialog?.querySelector("input")) {
      host.state.currentNotificationClose?.();
      host.state.closeVimNotification = null;
    }
    if (clearSearch) clearVimSearch(host);
    if (readVimMode(host) === "insert" && !readVimPendingKeys(host)) return;
    handling = true;
    try {
      enterVimInsertMode(host);
    } finally {
      handling = false;
    }
    publish();
  };

  const reset = () => {
    if (destroyed || editor.isDestroyed) return;
    draftGeneration += 1;
    host.state.currentNotificationClose?.();
    host.state.closeVimNotification = null;
    host.state.dialog = null;
    buffer.showPanel(null);
    for (const id in host.marks) host.marks[id]!.clear();
    clearVimSearch(host);
    handling = true;
    try {
      enterVimInsertMode(host);
    } finally {
      handling = false;
    }
    buffer.resetCheckpoints();
    publish();
  };

  host.on("vim-command-done", () => {
    if (host.state.vim) host.state.vim.status = "";
    // An insert is one change however many keys it took; the mode change closes it.
    if (readVimMode(host) !== "insert") buffer.checkpoint();
  });
  host.on("vim-dialog-done", () => {
    if (destroyed || editor.isDestroyed) return;
    if (readVimMode(host) !== "insert") buffer.checkpoint();
    publish();
  });
  host.on("vim-mode-change", (event: { mode: string }) => {
    // `cw` and what is typed after it are one change, so entering insert mode keeps it open.
    if (event.mode !== "insert" && event.mode !== "replace") buffer.checkpoint();
    // A mouse selection can start visual mode outside any key.
    if (!handling) queueMicrotask(publish);
  });

  const onTransaction = ({
    transaction,
    appendedTransactions,
  }: {
    transaction: Transaction;
    appendedTransactions: ReadonlyArray<Transaction>;
  }) => {
    const transactions = [transaction, ...appendedTransactions];
    const docChanged = transactions.some((tr) => tr.docChanged);
    if (docChanged) {
      const before = projectComposerVimDocument(transaction.before);
      const after = buffer.projection;
      const mapping = new Mapping(transactions.flatMap((tr) => tr.mapping.maps));
      host.onChange(
        (offset, assoc) => {
          const result = mapping.mapResult(composerVimPosition(before, offset), assoc);
          return result.deleted ? null : composerVimOffset(after, result.pos);
        },
        diffText(before.text, after.text),
      );
      if (
        transactions.some(
          (tr) =>
            tr.docChanged && tr.getMeta("addToHistory") !== false && !isHistoryTransaction(tr),
        )
      ) {
        buffer.clearRedoTargets();
      }
      // A sent or replaced draft starts over in insert mode.
      if (!handling && !recallingHistory && after.text === "") {
        queueMicrotask(() => returnToInsert(true));
      }
    }
    if (transactions.some((tr) => tr.selectionSet) || docChanged) host.onSelectionChange();
  };
  editor.on("transaction", onTransaction);

  const onFocusOut = (event: FocusEvent) => {
    const next = event.relatedTarget;
    if (next instanceof Node && options.panel?.contains(next)) return;
    returnToInsert();
  };
  const onCopy = () => {
    if (readVimMode(host).startsWith("visual"))
      setTimeout(() => {
        if (destroyed || editor.isDestroyed) return;
        enterVimNormalMode(host);
        publish();
      });
  };
  editor.view.dom.addEventListener("focusout", onFocusOut);
  editor.view.dom.addEventListener("copy", onCopy);

  attachVimHost(host);
  enterVimInsertMode(host);
  buffer.resetCheckpoints();
  publish();

  const handleKeyDown = (event: KeyboardEvent, hooks: ComposerVimHooks): boolean => {
    buffer.hooks = hooks;
    if (event.isComposing || event.keyCode === 229 || !editor.view.editable) return false;
    if (MODIFIER_KEYS.has(event.key)) return false;
    const mode = readVimMode(host);
    const pending = readVimPendingKeys(host);
    const isAltGraph =
      event.getModifierState?.("AltGraph") ||
      (!isMac && event.ctrlKey && event.altKey && !event.metaKey && event.key.length === 1);
    // A key the user mapped is theirs, even one the composer would otherwise keep.
    const mapped =
      mode === "insert" || mode === "replace"
        ? mappedKeys.insert
        : mode === "normal"
          ? mappedKeys.normal
          : mappedKeys.visual;
    if (/^\d*$/.test(pending) && mapped.size > 0) {
      const name = vimKeyName(host, event);
      if (name && name.length > 1 && mapped.has(name)) {
        const handled = run(event);
        return mode === "insert" ? handled : true;
      }
    }
    if (isEscapeKey(event)) {
      if (mode === "insert" || mode === "replace") {
        if (hooks.dismiss(event)) return true;
      } else if (
        mode === "normal" &&
        !pending &&
        readComposerVimState(editor.state).search === null &&
        !host.state.closeVimNotification
      ) {
        return false;
      }
      run(event);
      return true;
    }
    if (mode === "insert") {
      // Typing stays native; the engine sees plain characters for insert mode mappings.
      if (
        (!isAltGraph && (event.ctrlKey || event.altKey)) ||
        event.metaKey ||
        event.key.length !== 1
      ) {
        return false;
      }
      return run(event);
    }
    if (mode === "replace") {
      if ((!isAltGraph && (event.ctrlKey || event.altKey)) || event.metaKey) return false;
      if (event.key === "Enter") {
        buffer.newline();
        return true;
      }
      return event.key.length === 1 || event.key === "Backspace" ? run(event) || true : false;
    }
    if (event.metaKey) return false;
    if (event.altKey && !isAltGraph) {
      if (!isMac || hooks.isAppShortcut(event)) return false;
    }
    if (event.key === "Tab" || event.key === "PageUp" || event.key === "PageDown") return false;
    if (event.key === "Enter" && !pending && !host.state.closeVimNotification) {
      hooks.send(event);
      return true;
    }
    if (event.ctrlKey && !isAltGraph) {
      const key = event.key.toLowerCase();
      // Ctrl+C cancels a command still being typed, as in vim; otherwise it copies.
      if (key === "c" && pending) return run(event) || true;
      if (!isMac && !PORTABLE_CTRL_KEYS.has(key)) return false;
      if (hooks.isAppShortcut(event)) return false;
      return run(event);
    }
    if (mode === "normal" && !pending && !event.shiftKey && !event.altKey) {
      const cursor = host.getCursor();
      const backward = event.key === "k" || event.key === "ArrowUp";
      const forward = event.key === "j" || event.key === "ArrowDown";
      if (backward && cursor.line === 0) {
        recallingHistory = true;
        try {
          if (hooks.history("backward", event)) return true;
        } finally {
          recallingHistory = false;
        }
      }
      if (forward && cursor.line === host.lastLine()) {
        recallingHistory = true;
        try {
          if (hooks.history("forward", event)) return true;
        } finally {
          recallingHistory = false;
        }
      }
    }
    if (event.key.length > 1 && !ENGINE_NAMED_KEYS.has(event.key)) return run(event);
    // Every other key is a command here, never text.
    run(event);
    return true;
  };

  return {
    host,
    handleKeyDown,
    reset,
    destroy() {
      destroyed = true;
      draftGeneration += 1;
      editor.off("transaction", onTransaction);
      editor.view.dom.removeEventListener("focusout", onFocusOut);
      editor.view.dom.removeEventListener("copy", onCopy);
      buffer.showPanel(null);
      detachVimHost(host);
      if (!editor.isDestroyed) {
        editor.view.dispatch(
          setComposerVimState(editor.state.tr, { mode: "insert", pending: "", search: null }),
        );
      }
    },
  };
}

function diffText(before: string, after: string): VimChange | null {
  if (before === after) return null;
  let start = 0;
  const limit = Math.min(before.length, after.length);
  while (start < limit && before.charCodeAt(start) === after.charCodeAt(start)) start += 1;
  let end = 0;
  while (
    end < limit - start &&
    before.charCodeAt(before.length - 1 - end) === after.charCodeAt(after.length - 1 - end)
  ) {
    end += 1;
  }
  return { from: start, to: after.length - end, inserted: after.slice(start, after.length - end) };
}
