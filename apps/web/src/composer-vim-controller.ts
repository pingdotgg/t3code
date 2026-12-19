import type { ActionArgs, vimActions } from "@replit/codemirror-vim-core";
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
import { Fragment, type Node as ProseMirrorNode, type ResolvedPos, Slice } from "@tiptap/pm/model";
import {
  type EditorState,
  NodeSelection,
  Selection,
  TextSelection,
  type Transaction,
} from "@tiptap/pm/state";
import { Mapping, ReplaceStep, StepMap } from "@tiptap/pm/transform";
import type { EditorView } from "@tiptap/pm/view";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { decodeComposerContextFragment } from "@t3tools/shared/composerContextClipboard";

import { draftVimHistory } from "@t3tools/client-runtime/composer-editor/draft-history";
import { importPastedComposerText } from "./components/composerInlineTokenPaste";
import {
  indentCodeBlock,
  indentedNewlineInCodeBlock,
} from "@t3tools/client-runtime/composer-editor/code-block";
import {
  listIndentForTab,
  listOutdentForTab,
} from "@t3tools/client-runtime/composer-editor/list-continuation";
import {
  collapseShownMarkdownSource,
  originalComposerEdit,
} from "@t3tools/client-runtime/composer-editor/markdown-source";
import {
  flatToMarkdown,
  pmToFlat,
  serializeEditorDoc,
  serializeSelection,
  splitOrLiftListItem,
} from "@t3tools/client-runtime/composer-editor/rich-text-doc";
import {
  type ComposerVimController,
  type ComposerVimHooks,
  type ComposerVimOptions,
  isEscapeKey,
  readComposerVimState,
  setComposerVimState,
} from "./composer-vim";
import {
  COMPOSER_VIM_ATOM,
  composerVimInlineContent,
  composerVimOffset,
  composerVimPosition,
  projectComposerVimDocument,
  registerAtoms,
  expandComposerVimAtoms,
  type ComposerVimProjection,
} from "./composer-vim-projection";
import { collectInlineContextIds } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { snapVimRange, type VimBuffer, type VimMode, type VimReplacement } from "./vim/vimBuffer";
import {
  applyVimrc,
  attachVimHost,
  clearVimInputState,
  clearVimSearch,
  detachVimHost,
  enterVimInsertMode,
  enterVimNormalMode,
  handleVimKey,
  hasPendingVimInsertKeys,
  isAltGraphEvent,
  readVimMode,
  readVimPendingKeys,
  type RichRegisterEntry,
  registerKey,
  stopVimRecording,
  Vim,
  type VimChange,
  VimHost,
  type VimKeyEvent,
  type VimRegister,
  vimKeyName,
} from "./vim/vimEngine";

const LIST_ITEMS = new Set(["listItem", "taskItem"]);
const LIST_CONTAINERS = new Set(["bulletList", "orderedList", "taskList"]);
const MAX_RICH_PASTE_CHARS = 120_000;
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

interface PasteContext extends ActionArgs {
  readonly text: string;
  readonly linewise: boolean;
  readonly rich: RichRegisterEntry | undefined;
}

// Delegate placement and indentation to the core. A changed system clipboard no longer
// represents the register's Markdown, chips or linewise selection.
Vim.defineAction("paste", function (this: vimActions, cm, args, vim) {
  if (!(cm instanceof ComposerVimHost)) return;
  const register: VimRegister = Vim.getRegisterController().getRegister(args.registerName);
  const put = (text: string) => {
    const external =
      args.registerName === "+" &&
      text !== VimHost.clipboardText(register.toString(), register.data);
    const linewise = args.linewise ?? (!external && register.linewise);
    const rich = external ? undefined : register.data;
    const size = rich?.markdown.length ?? text.length;
    if (
      args.repeat > 1 &&
      Math.max(text.length, size + Number(linewise)) * args.repeat > MAX_RICH_PASTE_CHARS
    ) {
      cm.openNotification(
        cm.buffer.input.ownerDocument.createTextNode(cm.buffer.options.pasteTooLarge),
      );
      return;
    }
    cm.pasting = { ...args, text, linewise, rich };
    try {
      this.continuePaste(cm, { ...args, linewise }, vim, text, register);
    } finally {
      cm.pasting = null;
    }
  };
  if (args.registerName === "+") void cm.readClipboard(put);
  else put(register.toString());
});

// Keep bookmarks in unchanged gaps when history inverts a coalesced substitution.
class SubstituteStep extends ReplaceStep {
  constructor(
    from: number,
    to: number,
    slice: Slice,
    private readonly positions: StepMap,
  ) {
    super(from, to, slice);
  }

  override getMap() {
    return this.positions;
  }

  override invert(doc: ProseMirrorNode): SubstituteStep {
    const { from, to, slice } = super.invert(doc);
    return new SubstituteStep(from, to, slice, this.positions.invert());
  }

  override merge() {
    return null;
  }
}

class ComposerVimHost extends VimHost {
  pasting: PasteContext | null = null;
  clipboardRequest: symbol | null = null;
  declare readonly buffer: ComposerVimBuffer;

  async readClipboard(put: (text: string) => void) {
    const request = Symbol();
    this.clipboardRequest = request;
    const { doc, selection } = this.buffer.view.state;
    const vim = this.state.vim;
    const text = await VimHost.readClipboard();
    if (
      !text ||
      this.clipboardRequest !== request ||
      this.state.vim !== vim ||
      !this.buffer.editable ||
      this.buffer.view.state.doc !== doc ||
      !this.buffer.view.state.selection.eq(selection)
    )
      return;
    this.clipboardRequest = null;
    if (this.buffer.options.onClipboardPaste?.(text)) return;
    this.operation(() => {
      if (this.curOp) this.curOp.isVimOp = true;
      put(text);
    });
    this.signal("vim-command-done");
  }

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
    VimHost.pendingRichCapture = null;
    const key = registerKey(text);
    const { buffer } = this;
    if (
      !key ||
      buffer.literalText ||
      (!buffer.richText && text.search(COMPOSER_VIM_ATOM) < 0 && !text.includes("\ufffc"))
    )
      return;
    const markdown = buffer.markdownBetween(from, to);
    const contextFragment = buffer.buildContextFragment(markdown);
    const normalized = registerKey(markdown);
    if (normalized === key && contextFragment === null) return;
    VimHost.pendingRichCapture = {
      key,
      entry: {
        markdown: normalized,
        atoms: registerAtoms(text),
        contextFragments: contextFragment === null ? [] : [contextFragment],
      },
    };
  }
}

class ComposerVimBuffer implements VimBuffer {
  readonly host = new ComposerVimHost(this);
  readonly input: HTMLElement;
  private pendingTr: Transaction | null = null;
  private pendingProjection: {
    readonly doc: ProseMirrorNode;
    readonly value: ComposerVimProjection;
  } | null = null;
  constructor(
    private readonly editor: Editor,
    readonly options: ComposerVimOptions,
  ) {
    this.input = editor.view.dom;
  }

  get view(): EditorView {
    return this.editor.view;
  }
  get richText() {
    return this.options.richText;
  }
  get literalText() {
    return Boolean(this.options.literalText);
  }
  private get currentDoc(): ProseMirrorNode {
    return this.pendingTr?.doc ?? this.view.state.doc;
  }
  private get currentSelection(): Selection {
    return this.pendingTr?.selection ?? this.view.state.selection;
  }
  get projection(): ComposerVimProjection {
    if (!this.pendingTr) return projectComposerVimDocument(this.view.state.doc);
    const doc = this.pendingTr.doc;
    if (this.pendingProjection?.doc !== doc) {
      // Intermediate bulk-edit documents are not cached globally so pendingTr.docs cannot pin them.
      this.pendingProjection = { doc, value: projectComposerVimDocument(doc, false) };
    }
    return this.pendingProjection.value;
  }
  get text() {
    return this.projection.text;
  }
  get lineStarts() {
    return this.projection.lineStarts;
  }
  get selection() {
    const sel = this.currentSelection;
    const projection = this.projection;
    const node = sel instanceof NodeSelection;
    return {
      anchor: composerVimOffset(projection, node ? sel.from : sel.anchor),
      head: composerVimOffset(projection, node ? sel.from : sel.head),
    };
  }
  get editable() {
    return this.view.editable;
  }

  flush(failed = false) {
    const tr = this.pendingTr;
    this.pendingTr = null;
    this.pendingProjection = null;
    if (!failed && tr && (tr.docChanged || tr.selectionSet)) this.view.dispatch(tr);
  }

  setSelection(anchor: number, head: number) {
    const projection = this.projection;
    const doc = this.currentDoc;
    const $anchor = doc.resolve(composerVimPosition(projection, anchor));
    const $head = doc.resolve(composerVimPosition(projection, head));
    const selection =
      anchor === head ? Selection.near($head) : TextSelection.between($anchor, $head);
    if (selection.eq(this.currentSelection)) return;
    if (this.pendingTr) this.pendingTr.setSelection(selection);
    else this.view.dispatch(this.view.state.tr.setSelection(selection));
  }

  replace(from: number, to: number, text: string, linewise = false) {
    const paste = this.host.pasting;
    if (paste && !this.literalText && (this.richText || paste.rich)) {
      this.flush();
      if (this.pasteRich(from, to, paste)) return;
    }
    this.replaceRange(this.projection, from, to, text, linewise);
    if (!this.host.curOp?.$d) this.flush();
  }

  replaceRanges(edits: readonly VimReplacement[]) {
    const projection = this.projection;
    const doc = this.currentDoc;
    // Work backwards so all source positions stay valid. Coalesce matches in a text run
    // to avoid retaining a new copy of a long paragraph for every single character.
    for (let i = edits.length - 1; i >= 0; i--) {
      const { from, to, text } = edits[i]!;
      const $from = doc.resolve(composerVimPosition(projection, from));
      const { node, offset } = $from.parent.childAfter($from.parentOffset);
      const start = from - ($from.parentOffset - offset);
      if (!node?.isText || to > start + node.nodeSize || text.includes("\n")) {
        this.replaceRange(projection, from, to, text);
        continue;
      }
      const parts = [text];
      const last = i;
      let hasGaps = false;
      let left = from;
      while (i > 0) {
        const prev = edits[i - 1]!;
        if (prev.from < start || prev.text.includes("\n")) break;
        if (prev.to < left) hasGaps = true;
        parts.push(projection.text.slice(prev.to, left), prev.text);
        left = prev.from;
        i--;
      }
      const replacement = parts.reverse().join("");
      if (replacement === projection.text.slice(left, to)) continue;
      const tr = (this.pendingTr ??= this.view.state.tr);
      const startPos = composerVimPosition(projection, left);
      const endPos = composerVimPosition(projection, to);
      const content = composerVimInlineContent(replacement, doc.type.schema, node.marks);
      if (!hasGaps) {
        tr.replaceWith(startPos, endPos, content);
        continue;
      }
      const ranges: number[] = [];
      for (let j = i; j <= last; j++) {
        const edit = edits[j]!;
        ranges.push(
          composerVimPosition(projection, edit.from),
          edit.to - edit.from,
          edit.text.length,
        );
      }
      tr.step(new SubstituteStep(startPos, endPos, new Slice(content, 0, 0), new StepMap(ranges)));
    }
  }

  private replaceRange(
    projection: ComposerVimProjection,
    from: number,
    to: number,
    text: string,
    linewise = false,
  ) {
    const [snappedFrom, snappedTo] = snapVimRange(projection.text, from, to);
    const tr = (this.pendingTr ??= this.view.state.tr);
    if (!replaceInlinePreservingMarks(tr, projection, snappedFrom, snappedTo, text)) {
      // Vim selects the range first. Tiptap otherwise treats the last character as Select All.
      if (!linewise && !text) tr.setMeta("preventClearDocument", true);
      const at = deleteRange(tr, projection, snappedFrom, snappedTo, linewise);
      if (text) insertLines(tr, at, text);
    }
  }

  markdownBetween(from: number, to: number) {
    const projection = this.projection;
    const doc = this.currentDoc;
    let start = composerVimPosition(projection, from);
    let end = composerVimPosition(projection, to);
    const endsAtBlockBreak = projection.blockBreaks.has(to);
    const endsBeforeBlockBreak = projection.text[to] === "\n" && projection.blockBreaks.has(to + 1);
    const wholeLines =
      (from === 0 || projection.blockBreaks.has(from)) &&
      (to === projection.text.length || endsAtBlockBreak || endsBeforeBlockBreak);
    if (wholeLines) {
      start = lineBlockStart(doc.resolve(start));
      // A linewise range ends at the next line's start; its block ends before that.
      end = lineBlockEnd(
        doc.resolve(composerVimPosition(projection, endsAtBlockBreak ? to - 1 : to)),
      );
    }
    try {
      return serializeSelection(doc, start, end);
    } catch {
      return expandComposerVimAtoms(projection.text.slice(from, to));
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
    const remembered = paste.rich;
    const fromClipboard = paste.registerName === "+";
    const hasMarkdown = fromClipboard && this.richText && containsMarkdownSyntax(paste.text);
    if (remembered === undefined && !hasMarkdown) {
      return false;
    }
    const { state } = this.view;
    const projection = this.projection;
    const { visualMode, visualLine } = this.host.state.vim;
    // Code blocks keep raw text; rich Markdown parsing would split or inject disallowed marks.
    const targetPos = composerVimPosition(
      projection,
      paste.linewise && !visualMode
        ? projection.lineStarts[this.host.posFromIndex(paste.after ? from : to).line]!
        : from,
    );
    if (state.doc.resolve(targetPos).parent.type.spec.code) return false;
    // A model chip's source needs a trailing delimiter to parse. A characterwise put
    // of the atom itself can use its original node without inventing whitespace.
    if (
      !paste.linewise &&
      paste.text.length === 1 &&
      paste.text.search(COMPOSER_VIM_ATOM) === 0 &&
      !remembered?.contextFragments.length
    )
      return false;
    let body = remembered?.markdown ?? (paste.linewise ? registerKey(paste.text) : paste.text);
    for (const rawFragment of remembered?.contextFragments ?? []) {
      const fragment = decodeComposerContextFragment(rawFragment);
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
    const fragment = Fragment.from(nodes);
    if (paste.linewise && !visualMode) {
      // The engine puts linewise text at the end of the line (after) or its start (before).
      const $line = state.doc.resolve(targetPos);
      const only = nodes.length === 1 ? nodes[0]! : null;
      // Items pasted into their own kind of list join it, beside the current item.
      let depth = $line.depth - 1;
      while (depth > 0 && $line.node(depth).type !== only?.type) depth -= 1;
      if (only && depth > 0) {
        const at = paste.after ? $line.after(depth + 1) : $line.before(depth + 1);
        const source = String(only.firstChild?.attrs.indent ?? "");
        const target = String($line.node(depth + 1).attrs.indent ?? "");
        tr.insert(at, rebaseListIndent(only, source, target).content);
      } else {
        let at = paste.after ? lineBlockEnd($line) : lineBlockStart($line);
        if ($line.depth > 0) at = paste.after ? $line.after(1) : $line.before(1);
        // A different kind of block goes between the two halves of the list.
        if ($line.depth >= 2 && LIST_CONTAINERS.has($line.node(1).type.name)) {
          const boundary = paste.after ? $line.after(2) : $line.before(2);
          if (boundary > $line.start(1) && boundary < $line.end(1)) {
            tr.split(boundary);
            at = boundary + 1;
          }
        }
        tr.insert(at, fragment);
      }
    } else if (visualLine && paste.linewise) {
      // Include fully selected list items, or ProseMirror fills them with empty paragraphs.
      const $start = state.doc.resolve(targetPos);
      const $end = state.doc.resolve(composerVimPosition(projection, to));
      let start = lineBlockStart($start);
      let end = lineBlockEnd($end);
      for (
        let d = blockDepth($end) - 1;
        d > 0 && end === $end.end(d) && start <= $end.start(d);
        d--
      ) {
        end = $end.after(d);
      }
      start = widenStart($start, 0, start, end);
      tr.replaceRange(start, end, new Slice(fragment, 0, 0));
    } else {
      const at = deleteRange(tr, projection, from, to);
      const inline = unwrapCharwiseInline(nodes);
      if (inline) tr.insert(at, inline);
      else {
        const open = (node: ProseMirrorNode) => (node.type.name === "paragraph" ? 1 : 0);
        tr.replace(at, at, new Slice(fragment, open(nodes[0]!), open(nodes.at(-1)!)));
      }
    }
    this.view.dispatch(tr);
    return true;
  }

  newline() {
    this.flush();
    const { editor, view } = this;
    if (this.richText && splitOrLiftListItem(editor, collapseShownMarkdownSource)) return;
    if (indentedNewlineInCodeBlock(view.state, (tr) => view.dispatch(tr))) return;
    if (newlineInCode(view.state, (tr) => view.dispatch(tr))) return;
    if (this.richText) {
      editor
        .chain()
        .command(collapseShownMarkdownSource)
        .command(({ state, dispatch }) => splitBlockKeepMarks(state, dispatch))
        .run();
      return;
    }
    splitBlockKeepMarks(view.state, (tr) => view.dispatch(tr));
  }

  indent(fromLine: number, toLine: number, more: boolean) {
    this.flush();
    for (let line = fromLine; line <= toLine; line += 1) {
      this.flush();
      const projection = this.projection;
      const start = projection.lineStarts[line];
      if (start === undefined) return;
      const { state } = this.view;
      const $start = state.doc.resolve(composerVimPosition(projection, start));
      if ($start.depth > 1 && LIST_ITEMS.has($start.node(-1).type.name)) {
        const end = $start.after(1);
        let last = line;
        while (
          last < toLine &&
          projection.lineStarts[last + 1] !== undefined &&
          composerVimPosition(projection, projection.lineStarts[last + 1]!) < end
        )
          last++;
        this.indentList($start, last - line + 1, more);
        line = last;
        continue;
      }
      if ($start.parent.type.spec.code) {
        this.setSelection(start, start);
        indentCodeBlock(this.view.state, more ? "in" : "out", (tr) => this.view.dispatch(tr));
        continue;
      }
      if (more) {
        this.replace(start, start, "  ");
      } else {
        const leading = /^ {1,2}/.exec(projection.text.slice(start))?.[0].length ?? 0;
        if (leading > 0) this.replace(start, start + leading, "");
      }
    }
    this.flush();
  }

  private indentList($start: ResolvedPos, count: number, more: boolean) {
    const { state } = this.view;
    const list = $start.node(1);
    const map = serializeEditorDoc(state.schema.topNodeType.create(null, list));
    let value = map.value;
    let cursor = flatToMarkdown(map, pmToFlat(map, $start.pos - $start.before(1)));
    const editItem = more ? listIndentForTab : listOutdentForTab;
    for (let i = 0; i < count; i++) {
      const edit = editItem(value, cursor, cursor);
      if (edit) {
        value = value.slice(0, edit.start) + edit.replacement + value.slice(edit.end);
        cursor = edit.cursorAfter;
      }
      const end = value.indexOf("\n", cursor);
      if (end === -1) break;
      cursor = end + 1;
    }
    if (value === map.value) return;
    const nodes = this.options.parseMarkdown(value).map((json) => state.schema.nodeFromJSON(json));
    this.view.dispatch(state.tr.replaceWith($start.before(1), $start.after(1), nodes));
  }

  // Vim undoes a whole command or insert at once, while the composer's history groups by time
  // and kind. Undo steps back to the history depth the previous command finished at.
  private readonly checkpoints: number[] = [0];
  private readonly redoTargets: number[] = [];
  private lastCheckpointDoc: ProseMirrorNode | null = null;
  private lastCheckpointValue = "";
  private lastObservedDepth = 0;

  /** Ends the open history event so the next edit starts its own; returns the undo depth. */
  private sealHistory() {
    this.view.dispatch(closeHistory(this.view.state.tr).setMeta("addToHistory", false));
    return undoDepth(this.view.state);
  }

  /** Records the current document as where the last command finished. */
  private settle(depth: number, value = serializeEditorDoc(this.view.state.doc).value) {
    this.lastCheckpointDoc = this.view.state.doc;
    this.lastObservedDepth = depth;
    this.lastCheckpointValue = value;
  }

  saveHistory(state: EditorState) {
    const depth = undoDepth(state);
    const checkpoints = this.checkpoints.filter((point) => point <= depth);
    if (checkpoints.at(-1) !== depth) checkpoints.push(depth);
    draftVimHistory.set(state.doc, { depth, checkpoints, redoTargets: [...this.redoTargets] });
  }

  resetCheckpoints() {
    this.flush();
    const depth = this.sealHistory();
    this.checkpoints.length = 0;
    this.redoTargets.length = 0;
    const saved = draftVimHistory.get(this.view.state.doc);
    if (saved && saved.depth === depth) {
      this.checkpoints.push(...saved.checkpoints);
      this.redoTargets.push(...saved.redoTargets);
    } else {
      for (let i = 0; i <= depth; i += 1) this.checkpoints.push(i);
    }
    this.settle(depth);
  }

  onHistoryUpdate(isHistoryTr: boolean, recorded: boolean) {
    const nextDepth = undoDepth(this.view.state);
    if (!isHistoryTr && recorded) {
      this.redoTargets.length = 0;
      if (nextDepth < this.lastObservedDepth) {
        // ProseMirror trims a batch of oldest events at its depth cap; rebase checkpoints by the
        // exact number of events dropped.
        const dropped = this.lastObservedDepth + 1 - nextDepth;
        for (let i = 0; i < this.checkpoints.length; i += 1) {
          this.checkpoints[i] = Math.max(0, this.checkpoints[i]! - dropped);
        }
      }
    }
    this.lastObservedDepth = nextDepth;
  }

  checkpoint() {
    this.flush();
    if (this.view.state.doc === this.lastCheckpointDoc) return;
    // The next edit starts its own history event, however soon it follows this one.
    const depth = this.sealHistory();
    const value = serializeEditorDoc(this.view.state.doc).value;
    const changed = value !== this.lastCheckpointValue;
    this.settle(depth, value);
    while (this.checkpoints.length > 0 && this.checkpoints.at(-1)! > depth) this.checkpoints.pop();
    if (changed && this.checkpoints.at(-1) !== depth) this.checkpoints.push(depth);
  }

  undo() {
    this.flush();
    if (this.view.state.doc !== this.lastCheckpointDoc) this.checkpoint();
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
    this.settle(undoDepth(view.state));
  }

  redo() {
    this.flush();
    const { view } = this;
    const target = this.redoTargets.pop() ?? undoDepth(view.state) + 1;
    for (let guard = 0; guard < 1000 && undoDepth(view.state) < target; guard += 1) {
      if (redoDepth(view.state) === 0 || !redo(view.state, (tr) => view.dispatch(tr))) break;
    }
    this.checkpoint();
  }

  coordsAt(offset: number) {
    this.flush();
    try {
      return this.view.coordsAtPos(composerVimPosition(this.projection, offset), 1);
    } catch {
      return null;
    }
  }

  offsetAt(left: number, top: number) {
    this.flush();
    const found = this.view.posAtCoords({ left, top });
    return found ? composerVimOffset(this.projection, found.pos) : null;
  }

  lineHeight() {
    const value = Number.parseFloat(getComputedStyle(this.view.dom).lineHeight);
    return Number.isFinite(value) ? value : 20;
  }

  setSearchHighlight(query: RegExp | null) {
    if (this.editor.isDestroyed || readComposerVimState(this.editor.state).search === query) return;
    this.flush();
    this.view.dispatch(setComposerVimState(this.view.state.tr, { search: query }));
  }

  showPanel(panel: HTMLElement | null) {
    const container = this.options.panel;
    if (!container) return;
    container.replaceChildren(...(panel ? [panel] : []));
    container.hidden = panel === null;
  }
}

/** Deletes a range; whole lines with nothing replacing them go with their blocks. */
function deleteRange(
  tr: Transaction,
  projection: ComposerVimProjection,
  from: number,
  to: number,
  wholeLines = false,
) {
  const start = composerVimPosition(projection, from);
  if (from === to) return start;
  const steps = tr.steps.length;
  const lineStart = (offset: number) => offset === 0 || projection.blockBreaks.has(offset);
  if (wholeLines) {
    if (
      from === 0 &&
      to === projection.text.length &&
      tr.doc.childCount === 1 &&
      tr.doc.firstChild?.type.name !== "paragraph"
    ) {
      tr.replaceWith(0, tr.doc.content.size, tr.doc.type.schema.nodes.paragraph!.create());
      return 1;
    }
    // Deleting the last line of a code block (or after a hard break) before another block must
    // delete its preceding newline instead of the block boundary, so the next block stays whole.
    if (!lineStart(from) && from > 0 && projection.text[from - 1] === "\n" && lineStart(to)) {
      const prevBreak = composerVimPosition(projection, from - 1);
      const lineEnd = composerVimPosition(projection, to - 1);
      tr.delete(prevBreak, lineEnd);
      return tr.mapping.slice(steps).map(prevBreak);
    }
    // Deleting trailing whole block(s) via Gdd/VGd removes the outermost container(s) that start
    // after the kept previous line, without pulling anything into the previous block.
    if (to === projection.text.length && from > 0 && projection.blockBreaks.has(from + 1)) {
      const keptEnd = composerVimPosition(projection, from);
      const delPos = composerVimPosition(projection, from + 1);
      const $kept = tr.doc.resolve(keptEnd);
      const $del = tr.doc.resolve(delPos);
      const shared = $kept.sharedDepth(delPos);
      const delFrom = $del.depth > shared ? $del.before(shared + 1) : delPos;
      tr.delete(delFrom, tr.doc.content.size);
      return tr.mapping.slice(steps).map(keptEnd);
    }
    if (lineStart(from) && to < projection.text.length && lineStart(to)) {
      // Whole lines go with their enclosing blocks (including list items / empty lists) so the
      // following block keeps its own kind.
      const $start = tr.doc.resolve(start);
      const nextPos = composerVimPosition(projection, to);
      const $next = tr.doc.resolve(nextPos);
      const shared = $start.sharedDepth(nextPos);
      let blockTo = $next.parent.isTextblock ? $next.before() : nextPos;
      const blockFrom = widenStart($start, shared, lineBlockStart($start), blockTo);
      for (
        let depth = blockDepth($next);
        depth > shared + 1 && blockTo === $next.start(depth - 1);
        depth -= 1
      ) {
        blockTo = $next.before(depth - 1);
      }
      tr.deleteRange(blockFrom, blockTo);
      return tr.mapping.slice(steps).map(blockFrom);
    }
  }
  tr.delete(start, composerVimPosition(projection, to));
  return tr.mapping.slice(steps).map(start);
}

/** Replaces same-line characters in place while preserving each character's inline marks. */
function replaceInlinePreservingMarks(
  tr: Transaction,
  projection: ComposerVimProjection,
  from: number,
  to: number,
  text: string,
): boolean {
  if (
    from >= to ||
    text.length !== to - from ||
    text.includes("\n") ||
    projection.text.slice(from, to).includes("\n")
  ) {
    return false;
  }
  const start = composerVimPosition(projection, from);
  const end = composerVimPosition(projection, to);
  const $start = tr.doc.resolve(start);
  const $end = tr.doc.resolve(end);
  if (!$start.sameParent($end) || !$start.parent.inlineContent || $start.parent.type.spec.code) {
    return false;
  }
  const original = $start.parent.content.cut($start.parentOffset, $end.parentOffset);
  const { schema } = tr.doc.type;
  const nodes: ProseMirrorNode[] = [];
  let cursor = 0;
  original.forEach((child) => {
    const length = child.isText ? child.nodeSize : 1;
    const end = cursor + length;
    const chunk = text.slice(
      cursor + Number(splitsSurrogatePair(text, cursor)),
      end + Number(splitsSurrogatePair(text, end)),
    );
    if (!child.isText && chunk === projection.text[from + cursor]) {
      nodes.push(child);
    } else {
      composerVimInlineContent(chunk, schema, child.marks).forEach((node) => nodes.push(node));
    }
    cursor += length;
  });
  if (cursor !== text.length) return false;
  const fragment = Fragment.from(nodes);
  tr.replaceWith(start, end, fragment);
  tr.setSelection(TextSelection.create(tr.doc, start + fragment.size));
  return true;
}

/** Breaks the line the way the text's newline asks: a newline in code, a new item in a list. */
function splitLine(tr: Transaction, at: number) {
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
      const attrs = item.type.name === "taskItem" ? { ...item.attrs, checked: false } : item.attrs;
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

function insertLines(tr: Transaction, start: number, text: string) {
  const { schema } = tr.doc.type;
  let at = start;
  text.split("\n").forEach((line, index) => {
    if (index > 0) at = splitLine(tr, at);
    if (!line) return;
    const $at = tr.doc.resolve(at);
    if ($at.parent.type.spec.code) {
      const plain = expandComposerVimAtoms(line);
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

/** The depth of the block a position sits in or before. */
function blockDepth($pos: ResolvedPos) {
  return $pos.parent.isTextblock ? $pos.depth : $pos.depth + 1;
}

/** Where the block holding a position's line starts. */
function lineBlockStart($pos: ResolvedPos) {
  return $pos.parent.isTextblock ? $pos.before() : $pos.pos;
}

/** Where the block holding a position's line ends. */
function lineBlockEnd($pos: ResolvedPos) {
  return $pos.parent.isTextblock ? $pos.after() : $pos.pos + ($pos.nodeAfter?.nodeSize ?? 0);
}

/** Widens a block range's start through the ancestors of `$start` that it starts and covers. */
function widenStart($start: ResolvedPos, shared: number, blockFrom: number, blockTo: number) {
  for (let depth = blockDepth($start); depth > shared + 1; depth -= 1) {
    if (blockFrom !== $start.start(depth - 1) || $start.after(depth - 1) > blockTo) break;
    blockFrom = $start.before(depth - 1);
  }
  return blockFrom;
}

function rebaseListIndent(node: ProseMirrorNode, source: string, target: string): ProseMirrorNode {
  if (source === target || node.isTextblock) return node;
  const children: ProseMirrorNode[] = [];
  node.forEach((child) => children.push(rebaseListIndent(child, source, target)));
  if (!LIST_ITEMS.has(node.type.name)) return node.copy(Fragment.from(children));
  const indent = target + String(node.attrs.indent).slice(source.length);
  return node.type.create({ ...node.attrs, indent }, children);
}

function unwrapCharwiseInline(nodes: ReadonlyArray<ProseMirrorNode>): Fragment | null {
  if (nodes.length !== 1) return null;
  const first = nodes[0]!;
  if (first.isTextblock) return first.content;
  if (LIST_CONTAINERS.has(first.type.name) && first.childCount === 1) {
    const item = first.firstChild!;
    if (item.childCount === 1 && item.firstChild?.isTextblock) return item.firstChild.content;
  }
  if (first.type.name === "blockquote" && first.childCount === 1 && first.firstChild?.isTextblock) {
    return first.firstChild.content;
  }
  return null;
}

function containsMarkdownSyntax(text: string) {
  return /[*_~`#>[\]@$-]|^\s*\d+[.)]\s/m.test(text);
}

/** Insert and replace mode type text; the others treat every key as a command. */
function typesText(mode: VimMode) {
  return mode === "insert" || mode === "replace";
}

function mappingMode(mode: VimMode) {
  return typesText(mode) ? "insert" : mode === "normal" ? "normal" : "visual";
}

export function createComposerVimController(
  editor: Editor,
  options: ComposerVimOptions,
  startNormal = false,
): ComposerVimController & { readonly host: VimHost } {
  const { isMac } = VimHost;
  applyVimrc(options.vimrc);
  const buffer = new ComposerVimBuffer(editor, options);
  const { host, input: dom } = buffer;
  let handling = false;
  let recallingForward = false;
  let destroyed = false;
  let pendingInsertOnEditable = false;
  let pendingDeadKey = false;

  const alive = () => !destroyed && !editor.isDestroyed;

  const whileHandling = (fn: () => void) => {
    handling = true;
    try {
      fn();
    } finally {
      handling = false;
    }
  };

  const closeNotification = () => {
    host.state.currentNotificationClose?.();
    host.state.closeVimNotification = null;
  };

  function* pendingMappings(mode: VimMode) {
    const input = host.state.vim.inputState;
    const context = input.operator ? "operatorPending" : mappingMode(mode);
    const keys: string = input.keyBuffer.join("");
    const prefix = typesText(mode) ? keys : keys.replace(/^\d+/, "");
    for (const mapping of Vim.userMappings()) {
      if (mapping.context ? mapping.context !== context : context === "insert") continue;
      if (mapping.keys.startsWith(prefix)) yield mapping.keys.slice(prefix.length);
    }
  }

  const mappedKey = (event: KeyboardEvent, mode: VimMode) => {
    if (!editor.view.editable) return;
    const name = vimKeyName(host, event);
    if (!name) return;
    for (const remaining of pendingMappings(mode)) {
      if (remaining.startsWith(name)) return name;
    }
  };

  // Only the main window has a preload, even when the editor lives in a thread popout.
  let claimedMenuKeys = "";
  const syncMenuKeys = (mode: VimMode | null) => {
    const owner = dom.ownerDocument.defaultView;
    if (isMac || !owner || !window.desktopBridge?.setVimKeysActive) return;
    const claimed = new Set<string>();
    if (mode && editor.view.editable) {
      if (!typesText(mode)) for (const key of ["a", "r", "x", "y"]) claimed.add(key);
      for (const remaining of pendingMappings(mode)) {
        const ctrl = /^<C-([a-z])>/.exec(remaining);
        if (ctrl) claimed.add(ctrl[1]!);
      }
    }
    const keys = [...claimed].join(",");
    if (keys === claimedMenuKeys) return;
    claimedMenuKeys = keys;
    void window.desktopBridge.setVimKeysActive(
      [...claimed],
      owner === window ? undefined : owner.name,
    );
  };

  const publish = () => {
    if (!alive()) return;
    const mode = readVimMode(host);
    if (dom.ownerDocument.activeElement === dom) syncMenuKeys(mode);
    // An open `:` or `/` prompt shows those keys itself.
    const pending = host.state.dialog ? "" : readVimPendingKeys(host);
    const current = readComposerVimState(editor.state);
    if (current.mode === mode && current.pending === pending) return;
    editor.view.dispatch(setComposerVimState(editor.state.tr, { mode, pending }));
  };

  const run = (event: VimKeyEvent, name?: string) => {
    handling = true;
    let handled = false;
    try {
      handled = handleVimKey(host, event, name);
    } catch {
      clearVimInputState(host);
      handled = readVimMode(host) !== "insert";
    } finally {
      handling = false;
      buffer.flush();
    }
    publish();
    return handled;
  };

  const returnToInsert = (clearSearch = false) => {
    if (!alive()) return;
    stopVimRecording(host);
    // A message about the last command no longer applies.
    if (!host.state.dialog?.querySelector("input")) closeNotification();
    if (clearSearch) clearVimSearch(host);
    whileHandling(() => enterVimInsertMode(host));
    publish();
  };

  /** Starts a draft in insert mode, or once the editor turns editable, with fresh undo steps. */
  const startDraft = () => {
    whileHandling(() => enterVimInsertMode(host));
    pendingInsertOnEditable = readVimMode(host) !== "insert";
    buffer.resetCheckpoints();
    publish();
  };

  const reset = () => {
    if (!alive()) return;
    pendingDeadKey = false;
    recallingForward = false;
    closeNotification();
    host.state.dialog = null;
    buffer.showPanel(null);
    detachVimHost(host);
    attachVimHost(host);
    startDraft();
  };

  host.on("vim-input-change", publish);
  host.on("vim-command-done", () => {
    if (host.state.vim) host.state.vim.status = "";
    // An insert is one change however many keys it took; the mode change closes it.
    if (readVimMode(host) !== "insert") buffer.checkpoint();
    if (!handling) queueMicrotask(publish);
  });
  host.on("vim-dialog-done", () => {
    if (!alive()) return;
    if (readVimMode(host) !== "insert") buffer.checkpoint();
    publish();
  });
  host.on("vim-dialog-blur", () => {
    if (!alive()) return;
    const active = dom.ownerDocument.activeElement;
    if (active instanceof Node && (dom.contains(active) || options.panel?.contains(active))) {
      return;
    }
    returnToInsert();
  });
  host.on("vim-mode-change", (event: { mode: string }) => {
    host.clipboardRequest = null;
    // Entering insert mode while a leaf block (such as a horizontal rule) is node-selected
    // opens a paragraph before it so typing does not overwrite the block.
    if (
      event.mode === "insert" &&
      alive() &&
      editor.state.selection instanceof NodeSelection &&
      editor.state.selection.node.isBlock
    ) {
      const at = editor.state.selection.from;
      const tr = editor.state.tr.insert(at, editor.state.schema.nodes.paragraph!.create());
      tr.setSelection(TextSelection.create(tr.doc, at + 1));
      editor.view.dispatch(tr);
    }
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
    const selectionSet = transactions.some((tr) => tr.selectionSet);
    if (docChanged || selectionSet) {
      host.clipboardRequest = null;
      if (!handling && !host.curOp?.isVimOp && host.state.vim?.inputState.heldKeyCount) {
        clearVimInputState(host);
      }
    }
    if (docChanged) {
      const before = projectComposerVimDocument(transaction.before);
      const after = buffer.projection;
      // Map marks through every rewrite, but record only the user's edit for macros and dot.
      const edit = originalComposerEdit(transaction);
      const mapping = new Mapping(transactions.flatMap((tr) => tr.mapping.maps));
      host.onChange(
        (offset, assoc) => {
          const result = mapping.mapResult(composerVimPosition(before, offset), assoc);
          return result.deleted ? null : composerVimOffset(after, result.pos);
        },
        edit && !edit.getMeta("preventUpdate")
          ? diffText(before.text, projectComposerVimDocument(edit.doc).text)
          : null,
      );
      const hasHistoryTr = transactions.some((tr) => isHistoryTransaction(tr));
      const recordedEdit = transactions.some(
        (tr) => tr.docChanged && tr.getMeta("addToHistory") !== false && !isHistoryTransaction(tr),
      );
      buffer.onHistoryUpdate(hasHistoryTr, recordedEdit);
      // A sent draft starts over in insert mode.
      if (!handling && !host.curOp?.isVimOp && !recallingForward && after.text === "") {
        queueMicrotask(() => returnToInsert(true));
      }
      recallingForward = false;
    } else if (selectionSet && !handling && hasPendingVimInsertKeys(host)) {
      // Moving the caret while an insert-mode mapping prefix (like `j` of `jk`) is pending cancels
      // it so completing the mapping cannot delete unrelated text at the new caret.
      clearVimInputState(host);
    }
    if (selectionSet || docChanged) host.onSelectionChange();
  };
  editor.on("transaction", onTransaction);

  const onFocusIn = () => syncMenuKeys(readVimMode(host));
  const onFocusOut = (event: FocusEvent) => {
    host.clipboardRequest = null;
    syncMenuKeys(null);
    pendingDeadKey = false;
    const next = event.relatedTarget;
    if (next instanceof Node && options.panel?.contains(next)) return;
    returnToInsert();
  };
  const onCompositionStart = () => {
    if (hasPendingVimInsertKeys(host)) clearVimInputState(host);
  };
  const onCopy = () => {
    if (readVimMode(host).startsWith("visual"))
      setTimeout(() => {
        if (!alive()) return;
        enterVimNormalMode(host);
        publish();
      });
  };
  dom.addEventListener("focusin", onFocusIn);
  dom.addEventListener("focusout", onFocusOut);
  dom.addEventListener("compositionstart", onCompositionStart);
  dom.addEventListener("copy", onCopy);

  attachVimHost(host);
  startDraft();
  if (startNormal && editor.view.editable) {
    whileHandling(() => enterVimNormalMode(host));
    publish();
  }

  const onEditableChange = (editable: boolean) => {
    if (!alive()) return;
    if (!editable) {
      host.clipboardRequest = null;
      clearVimInputState(host);
      syncMenuKeys(null);
      return;
    }
    if (dom.ownerDocument.activeElement === dom) syncMenuKeys(readVimMode(host));
    if (!pendingInsertOnEditable) return;
    pendingInsertOnEditable = false;
    whileHandling(() => enterVimInsertMode(host));
    publish();
  };

  const handleTextInput = (text: string): boolean => {
    if (!pendingDeadKey || !alive() || !editor.view.editable) return false;
    pendingDeadKey = false;
    if (typesText(readVimMode(host)) || text.length !== 1) return false;
    run({ key: text, code: "", ctrlKey: false, altKey: false, metaKey: false, shiftKey: false });
    return true;
  };

  const handleKeyDown = (event: KeyboardEvent, hooks: ComposerVimHooks): boolean => {
    if (!editor.view.editable) return false;
    const mode = readVimMode(host);
    if (event.key === "Dead" && !typesText(mode)) {
      pendingDeadKey = true;
      return false;
    }
    if (event.isComposing || event.keyCode === 229) return false;
    if (MODIFIER_KEYS.has(event.key)) return false;
    recallingForward = false;
    pendingDeadKey = false;
    const pending = readVimPendingKeys(host);
    const isAltGraph = isAltGraphEvent(event);
    // In insert and replace mode, Escape always dismisses open menus or leaves the mode first.
    if (isEscapeKey(event) && typesText(mode)) {
      if (hooks.dismiss(event)) return true;
      run(event, "<Esc>");
      return true;
    }
    // A key the user mapped is theirs, even one the composer would otherwise keep.
    const name = mappedKey(event, mode);
    if (name) {
      const handled = run(event, name);
      return mode === "insert" ? handled : true;
    }
    if (isEscapeKey(event)) {
      if (
        event.key === "Escape" &&
        mode === "normal" &&
        !pending &&
        readComposerVimState(editor.state).search === null &&
        !host.state.vim?.searchState_?.highlightTimeout &&
        !host.state.closeVimNotification
      ) {
        return false;
      }
      run(event, "<Esc>");
      return true;
    }
    const chord = (!isAltGraph && (event.ctrlKey || event.altKey)) || event.metaKey;
    if (mode === "insert") {
      // Typing stays native; the engine sees plain characters for insert mode mappings.
      if (chord || event.key.length !== 1) {
        if (hasPendingVimInsertKeys(host)) {
          const handled = run(event);
          if (handled) return true;
          clearVimInputState(host);
        }
        return false;
      }
      return run(event);
    }
    if (mode === "replace") {
      if (chord) return false;
      if (event.key === "Enter") {
        buffer.newline();
        return true;
      }
      if (event.key.length !== 1 && event.key !== "Backspace") return false;
      run(event);
      return true;
    }
    if (event.metaKey) return false;
    if (event.altKey && !isAltGraph) {
      if (!isMac || hooks.isAppShortcut(event)) return false;
    }
    if (event.key === "Tab" || event.key === "PageUp" || event.key === "PageDown") return false;
    if (event.key === "Enter") {
      if (mode === "normal" && !pending && !host.state.closeVimNotification) {
        if (hooks.isAppShortcut(event)) return false;
        hooks.send(event);
        return true;
      }
      // Outside idle normal mode (e.g. `d` + Enter or visual mode), never submit the draft.
      run(event);
      return true;
    }
    if (event.ctrlKey && !isAltGraph) {
      const key = event.key.toLowerCase();
      // Ctrl+C cancels a command still being typed, as in vim; otherwise it copies.
      if (key === "c" && pending) {
        run(event);
        return true;
      }
      if (!isMac && !PORTABLE_CTRL_KEYS.has(key)) return false;
      if (hooks.isAppShortcut(event)) return false;
      const handled = run(event);
      // On macOS, unbound single-letter Ctrl chords (Ctrl+H/K/T) must not edit text in normal mode.
      return isMac && key.length === 1 ? true : handled;
    }
    if (mode === "normal" && !pending && !event.shiftKey && !event.altKey) {
      const cursor = host.getCursor();
      const backward = event.key === "k" || event.key === "ArrowUp";
      const forward = event.key === "j" || event.key === "ArrowDown";
      if (backward && cursor.line === 0 && hooks.history("backward", event)) return true;
      // Only moving forward past the newest entry can restore the empty draft.
      if (forward && cursor.line === host.lastLine()) {
        recallingForward = true;
        if (hooks.history("forward", event)) return true;
        recallingForward = false;
      }
    }
    if (event.key.length > 1 && !ENGINE_NAMED_KEYS.has(event.key)) return run(event);
    // Every other key is a command here, never text.
    run(event);
    return true;
  };

  return {
    host,
    claimsMapping: (event) => Boolean(mappedKey(event, readVimMode(host))),
    handleKeyDown,
    handleTextInput,
    onEditableChange,
    saveHistory: (state) => buffer.saveHistory(state),
    reset,
    destroy() {
      destroyed = true;
      closeNotification();
      buffer.flush(true);
      editor.off("transaction", onTransaction);
      syncMenuKeys(null);
      dom.removeEventListener("focusin", onFocusIn);
      dom.removeEventListener("focusout", onFocusOut);
      dom.removeEventListener("compositionstart", onCompositionStart);
      dom.removeEventListener("copy", onCopy);
      buffer.showPanel(null);
      detachVimHost(host);
      if (!editor.isDestroyed) editor.view.dispatch(setComposerVimState(editor.state.tr));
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
