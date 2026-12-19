import { initVim, type Pos as VimPosition, type Register } from "@replit/codemirror-vim-core";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { getMessages, msg } from "gt-react";

import {
  COMPOSER_VIM_ATOM,
  expandComposerVimAtoms,
  type registerAtoms,
} from "../composer-vim-projection";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { focusedClipboard } from "../threadPopoutStore";
import { isMacPlatform } from "~/lib/utils";
import { normalizeVimMatch, type VimBuffer, type VimMode, vimSearchPattern } from "./vimBuffer";
import { parseVimrc, VIM_CONTEXTS } from "./vimrc";

// The engine drives a CodeMirror 5 style editor. VimHost is that editor over a VimBuffer, modeled
// on @replit/codemirror-vim's CodeMirror 6 adapter, which runs this same engine.

type Handler = (...args: any[]) => unknown;
type Emitter = EventTarget | { _handlers?: Record<string, Handler[]> };

function on(emitter: Emitter, type: string, handler: Handler) {
  if (emitter instanceof EventTarget) {
    // The engine's paste hook enters insert mode, which suits CodeMirror's textarea. In the
    // composer a native paste stays a paste at the cursor.
    if (type === "paste") return;
    emitter.addEventListener(type, handler as EventListener);
    return;
  }
  const handlers = (emitter._handlers ??= {});
  handlers[type] = [...(handlers[type] ?? []), handler];
}

function off(emitter: Emitter, type: string, handler: Handler) {
  if (emitter instanceof EventTarget) {
    emitter.removeEventListener(type, handler as EventListener);
    return;
  }
  const handlers = emitter._handlers?.[type];
  if (handlers) emitter._handlers![type] = handlers.filter((entry) => entry !== handler);
}

function signal(
  emitter: { _handlers?: Record<string, Handler[]> },
  type: string,
  ...args: unknown[]
) {
  signalTo(emitter._handlers?.[type], ...args);
}

function signalTo(handlers: ReadonlyArray<Handler> | undefined, ...args: unknown[]) {
  for (const handler of handlers ?? []) handler(...args);
}

class Pos implements VimPosition {
  constructor(
    public line: number,
    public ch: number,
  ) {}
}

/** The part of CodeMirror's token stream that the engine's ex command parser reads. */
class StringStream {
  pos = 0;
  constructor(public string: string) {}
  eol() {
    return this.pos >= this.string.length;
  }
  peek() {
    return this.string[this.pos];
  }
  next() {
    return this.pos < this.string.length ? this.string.charAt(this.pos++) : undefined;
  }
  eat(character: string) {
    if (this.peek() === character) return this.next();
  }
  eatWhile(character: string) {
    while (this.eat(character));
  }
  eatSpace() {
    return this.match(/^\s+/);
  }
  backUp(count: number) {
    this.pos -= count;
  }
  match(pattern: string | RegExp, consume = true) {
    if (typeof pattern === "string") {
      if (!this.string.startsWith(pattern, this.pos)) return false;
      if (consume) this.pos += pattern.length;
      return true;
    }
    const match = this.string.slice(this.pos).match(pattern);
    if (!match || match.index! > 0) return null;
    if (consume) this.pos += match[0].length;
    return match;
  }
}

class Marker {
  readonly id: number;
  constructor(
    private readonly host: VimHost,
    private offset: number | null,
    private readonly assoc: number,
  ) {
    this.id = host.$mid++;
    host.marks[this.id] = this;
  }
  clear() {
    this.offset = null;
    delete this.host.marks[this.id];
  }
  find() {
    this.host.buffer.flush();
    return this.offset === null ? null : this.host.posFromIndex(this.offset);
  }
  update(map: VimChangeMap) {
    if (this.offset !== null) this.offset = map(this.offset, this.assoc);
  }
}

/** Maps an offset from before a change to after it, or null when the change deleted it. */
export type VimChangeMap = (offset: number, assoc: number) => number | null;

export interface VimChange {
  /** Where the change starts, in the text after it. */
  readonly from: number;
  /** Where the inserted text ends, in the text after it. */
  readonly to: number;
  readonly inserted: string;
}

const BRACKETS: Record<string, string> = {
  "(": ")>",
  ")": "(<",
  "[": "]>",
  "]": "[<",
  "{": "}>",
  "}": "{<",
  "<": ">>",
  ">": "<<",
};
const WORD_CHARACTER = /[\w\p{Alphabetic}\p{Number}]/u;

export class VimHost {
  state: Record<string, any> = {};
  marks: Record<number, Marker> = Object.create(null);
  $mid = 0;
  _handlers: Record<string, Handler[]> = {};
  curOp: Record<string, any> | null = null;
  $lastChangeEndOffset = 0;
  $lineHandleChanges: VimChangeMap[] | undefined;

  constructor(readonly buffer: VimBuffer) {}

  // Called by the buffer's owner after the text or selection changed, in any way.
  onChange(map: VimChangeMap, change: VimChange | null) {
    this.$lineHandleChanges?.push(map);
    for (const id in this.marks) this.marks[id]!.update(map);
    const curOp = (this.curOp ??= {});
    if (change) {
      if (curOp.$changeStart == null || curOp.$changeStart > change.from) {
        curOp.$changeStart = change.from;
      }
      this.$lastChangeEndOffset = change.to;
      const record = { text: change.inserted.split("\n") };
      if (curOp.lastChange) curOp.lastChange.next = curOp.lastChange = record;
      else curOp.lastChange = curOp.change = record;
    }
    curOp.changeHandlers ??= this._handlers.change?.slice();
    if (!curOp.isVimOp) this.onBeforeEndOperation();
  }

  onSelectionChange() {
    const curOp = (this.curOp ??= {});
    curOp.cursorActivityHandlers ??= this._handlers.cursorActivity?.slice();
    curOp.cursorActivity = true;
    if (!curOp.isVimOp) this.onBeforeEndOperation();
  }

  on(type: string, handler: Handler) {
    on(this, type, handler);
  }
  off(type: string, handler: Handler) {
    off(this, type, handler);
  }
  signal(type: string, ...args: unknown[]) {
    signal(this, type, ...args);
  }

  indexFromPos(pos: VimPosition) {
    const { lineStarts, text } = this.buffer;
    if (pos.line < 0) return 0;
    if (pos.line >= lineStarts.length) return text.length;
    const start = lineStarts[pos.line]!;
    const end = this.lineEnd(pos.line);
    return Math.min(start + Math.max(0, pos.ch), end);
  }
  posFromIndex(offset: number) {
    const { lineStarts, text } = this.buffer;
    const clamped = Math.max(0, Math.min(offset, text.length));
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (lineStarts[middle]! <= clamped) low = middle;
      else high = middle - 1;
    }
    return new Pos(low, clamped - lineStarts[low]!);
  }
  private lineEnd(line: number) {
    const { lineStarts, text } = this.buffer;
    return line + 1 < lineStarts.length ? lineStarts[line + 1]! - 1 : text.length;
  }

  firstLine() {
    return 0;
  }
  lastLine() {
    return this.buffer.lineStarts.length - 1;
  }
  lineCount() {
    return this.buffer.lineStarts.length;
  }
  getLine(line: number) {
    if (line < 0 || line >= this.buffer.lineStarts.length) return "";
    return this.buffer.text.slice(this.buffer.lineStarts[line], this.lineEnd(line));
  }
  getValue() {
    return this.buffer.text;
  }
  setValue(text: string) {
    this.buffer.replace(0, this.buffer.text.length, text);
    this.buffer.setSelection(0, 0);
  }
  clipPos(pos: VimPosition) {
    return this.posFromIndex(this.indexFromPos(pos));
  }

  getCursor(which: "head" | "anchor" | "start" | "end" = "head") {
    const { anchor, head } = this.buffer.selection;
    const offset =
      which === "anchor"
        ? anchor
        : which === "start"
          ? Math.min(anchor, head)
          : which === "end"
            ? Math.max(anchor, head)
            : head;
    return this.posFromIndex(offset);
  }
  setCursor(line: number | VimPosition, ch?: number) {
    const pos = typeof line === "object" ? line : new Pos(line, ch ?? 0);
    let offset = this.indexFromPos(pos);
    if (splitsSurrogatePair(this.buffer.text, offset)) offset--;
    this.buffer.setSelection(offset, offset);
  }
  listSelections() {
    return [{ anchor: this.getCursor("anchor"), head: this.getCursor("head") }];
  }
  setSelections(ranges: ReadonlyArray<{ anchor: VimPosition; head: VimPosition }>, primary = 0) {
    const range = ranges[primary] ?? ranges[0];
    if (range)
      this.buffer.setSelection(this.indexFromPos(range.anchor), this.indexFromPos(range.head));
  }
  setSelection(anchor: VimPosition, head: VimPosition, options?: { origin?: string }) {
    this.setSelections([{ anchor, head }]);
    if (options?.origin === "*mouse") this.onBeforeEndOperation();
  }
  somethingSelected() {
    const { anchor, head } = this.buffer.selection;
    return anchor !== head;
  }
  getSelection() {
    const { anchor, head } = this.buffer.selection;
    return this.buffer.text.slice(Math.min(anchor, head), Math.max(anchor, head));
  }
  getSelections() {
    return [this.getSelection()];
  }
  replaceSelection(text: string) {
    const { anchor, head } = this.buffer.selection;
    this.buffer.replace(Math.min(anchor, head), Math.max(anchor, head), text);
  }
  replaceSelections(replacements: ReadonlyArray<string>) {
    this.replaceSelection(replacements[0] ?? "");
  }
  overWriteSelection(text: string) {
    const { anchor, head } = this.buffer.selection;
    if (
      anchor === head &&
      this.buffer.text[head] !== undefined &&
      this.buffer.text[head] !== "\n"
    ) {
      this.buffer.setSelection(head, head + codePointWidthAt(this.buffer.text, head));
    }
    this.replaceSelection(text);
  }
  getRange(from: VimPosition, to: VimPosition) {
    return this.buffer.text.slice(this.indexFromPos(from), this.indexFromPos(to));
  }
  replaceRange(text: string, from: VimPosition, to?: VimPosition, origin?: string) {
    const start = this.indexFromPos(from);
    this.buffer.replace(start, to ? this.indexFromPos(to) : start, text, origin === "deleteLine");
  }

  getLineHandle(row: number) {
    this.$lineHandleChanges ??= [];
    return { row, index: this.indexFromPos(new Pos(row, 0)) };
  }
  getLineNumber(handle: { index: number }) {
    this.buffer.flush();
    const changes = this.$lineHandleChanges;
    if (!changes) return null;
    let offset: number | null = handle.index;
    for (const map of changes) {
      offset = map(offset, 1);
      if (offset === null) return null;
    }
    const pos = this.posFromIndex(offset);
    return pos.ch === 0 ? pos.line : null;
  }
  releaseLineHandles() {
    this.$lineHandleChanges = undefined;
  }

  getInputField() {
    return this.buffer.input;
  }
  getWrapperElement() {
    return this.buffer.input.parentElement ?? this.buffer.input;
  }
  focus() {
    this.buffer.input.focus({ preventScroll: true });
  }
  defaultTextHeight() {
    return this.buffer.lineHeight();
  }

  findMatchingBracket(pos: VimPosition) {
    const character = this.getLine(pos.line).charAt(pos.ch);
    const match = BRACKETS[character];
    if (!match) return { to: undefined };
    const forward = match.charAt(1) === ">";
    const found = this.scanForBracket(
      new Pos(pos.line, pos.ch + (forward ? 1 : 0)),
      forward ? 1 : -1,
      undefined,
      { bracketRegex: new RegExp(`[${escapeForClass(character + match.charAt(0))}]`) },
    );
    return found ? { to: found.pos } : { to: undefined };
  }
  scanForBracket(
    where: VimPosition,
    dir: 1 | -1,
    _style: unknown,
    config?: { bracketRegex?: RegExp; maxScanLines?: number },
  ) {
    const pattern = config?.bracketRegex ?? /[(){}[\]]/;
    const stack: string[] = [];
    const lastLine = this.lastLine();
    const maxLines = config?.maxScanLines ?? 1000;
    const endLine =
      dir > 0 ? Math.min(where.line + maxLines, lastLine + 1) : Math.max(-1, where.line - maxLines);
    for (let line = where.line; line !== endLine; line += dir) {
      const text = this.getLine(line);
      if (!text) continue;
      let ch = line === where.line ? where.ch - (dir < 0 ? 1 : 0) : dir > 0 ? 0 : text.length - 1;
      for (; dir > 0 ? ch < text.length : ch >= 0; ch += dir) {
        const character = text.charAt(ch);
        if (!pattern.test(character)) continue;
        const match = BRACKETS[character];
        const opensInScanDirection = match !== undefined && (match.charAt(1) === ">") === dir > 0;
        if (opensInScanDirection) {
          stack.push(match.charAt(0));
        } else if (stack.length === 0) {
          return { pos: new Pos(line, ch), ch: character };
        } else if (stack.at(-1) === character) {
          stack.pop();
        }
      }
    }
    return null;
  }

  indentLine(line: number, more?: boolean) {
    this.buffer.indent(line, line, more === true);
  }
  indentRange(start: number, end: number, more: boolean) {
    this.buffer.indent(start, end, more);
  }
  execCommand(name: string) {
    if (name in commands) {
      (commands as Record<string, ((host: VimHost) => void) | undefined>)[name]?.(this);
      return;
    }
    if (name === "goLineLeft" || name === "goLineRight") {
      const head = this.buffer.selection.head;
      const coords = this.buffer.coordsAt(head);
      const box = this.buffer.input.getBoundingClientRect();
      if (!coords) return;
      const y = (coords.top + coords.bottom) / 2;
      const target = this.buffer.offsetAt(name === "goLineLeft" ? box.left + 1 : box.right - 1, y);
      if (target === null) return;
      const end =
        name === "goLineRight" && target > head && this.buffer.text[target - 1] !== "\n"
          ? target - 1
          : target;
      this.buffer.setSelection(end, end);
    }
  }

  setBookmark(cursor: VimPosition, options?: { insertLeft?: boolean }) {
    this.buffer.flush();
    return new Marker(this, this.indexFromPos(cursor), options?.insertLeft ? 1 : -1);
  }
  getLastEditEnd() {
    return this.posFromIndex(this.$lastChangeEndOffset);
  }

  addOverlay({ query }: { query: RegExp }) {
    this.buffer.setSearchHighlight(query);
    return query;
  }
  removeOverlay() {
    this.buffer.setSearchHighlight(null);
  }

  replaceRanges(edits: readonly { from: VimPosition; to: VimPosition; text: string }[]) {
    let delta = 0;
    let lastStart = 0;
    const ranges = edits.map(({ from, to, text }) => {
      const start = this.indexFromPos(from);
      const end = this.indexFromPos(to);
      lastStart = start + delta;
      delta += text.length - (end - start);
      return { from: start, to: end, text };
    });
    this.buffer.replaceRanges(ranges);
    return this.posFromIndex(lastStart);
  }

  getSearchCursor(query: RegExp, pos: VimPosition) {
    const host = this;
    const pattern = vimSearchPattern(query);
    const firstOffset =
      pos.ch === undefined
        ? host.indexFromPos(new Pos(pos.line, Number.MAX_VALUE))
        : host.indexFromPos(pos);
    let last: { from: number; to: number; match: RegExpExecArray } | null = null;
    let afterEmptyMatch = false;
    const next = (from: number) => {
      const { text } = host.buffer;
      if (from > text.length) return null;
      pattern.lastIndex = splitsSurrogatePair(text, from) ? from + 1 : from;
      const match = pattern.exec(text);
      if (!match) return null;
      normalizeVimMatch(match);
      return { from: match.index, to: match.index + match[0].length, match };
    };
    // The whole text is searched so anchors such as $ see the real line ends.
    const previous = (endAt: number) => {
      const { text } = host.buffer;
      let found: typeof last = null;
      let previousEnd = -1;
      pattern.lastIndex = 0;
      for (const match of text.matchAll(pattern)) {
        normalizeVimMatch(match);
        const to = match.index + match[0].length;
        if (to > endAt || match.index >= endAt) break;
        // An empty match right where the previous one ended is that match's end, not another.
        if (match[0].length > 0 || match.index !== previousEnd)
          found = { from: match.index, to, match };
        previousEnd = to;
      }
      return found;
    };
    return {
      findNext() {
        return this.find(false);
      },
      findPrevious() {
        return this.find(true);
      },
      find(back?: boolean) {
        if (back) {
          last = previous(last?.from ?? firstOffset);
        } else {
          const start = last?.to ?? firstOffset;
          last = next(afterEmptyMatch ? start + codePointWidthAt(host.buffer.text, start) : start);
        }
        afterEmptyMatch = last ? last.from === last.to : false;
        return last?.match;
      },
      from() {
        return last && host.posFromIndex(last.from);
      },
      to() {
        return last && host.posFromIndex(last.to);
      },
      replace(text: string) {
        if (!last) return;
        host.buffer.replace(last.from, last.to, text);
        last.to = last.from + text.length;
      },
      get match() {
        return last?.match ?? null;
      },
    };
  }

  findPosV(start: VimPosition, amount: number, unit: "page" | "line", goalColumn?: number) {
    const { buffer } = this;
    const box = buffer.input.getBoundingClientRect();
    const lineHeight = buffer.lineHeight();
    let offset = this.indexFromPos(start);
    const forward = amount > 0;
    for (let step = 0; step < Math.round(Math.abs(amount)); step += 1) {
      const coords = buffer.coordsAt(offset);
      if (!coords) break;
      // Just inside the goal column, so a character boundary there resolves to the same column.
      const x = (goalColumn !== undefined ? box.left + goalColumn : coords.left) + 1;
      const distance = unit === "page" ? buffer.input.clientHeight : lineHeight / 2;
      const y = forward ? coords.bottom + distance : coords.top - distance;
      const target = buffer.offsetAt(x, y);
      if (target === null || target === offset) break;
      offset = target;
    }
    const pos: VimPosition & { hitSide?: boolean } = this.posFromIndex(offset);
    if (offset === this.indexFromPos(start)) pos.hitSide = true;
    return pos;
  }
  charCoords(pos: VimPosition) {
    const box = this.buffer.input.getBoundingClientRect();
    const coords = this.buffer.coordsAt(this.indexFromPos(pos));
    const top = this.buffer.input.scrollTop - box.top;
    return {
      left: (coords?.left ?? box.left) - box.left,
      top: (coords?.top ?? box.top) + top,
      bottom: (coords?.bottom ?? box.top) + top,
    };
  }
  coordsChar(coords: { left: number; top: number }) {
    const box = this.buffer.input.getBoundingClientRect();
    const offset = this.buffer.offsetAt(
      coords.left + box.left,
      coords.top + box.top - this.buffer.input.scrollTop,
    );
    return this.posFromIndex(offset ?? 0);
  }
  getScrollInfo() {
    const { scrollLeft: left, scrollTop: top, clientHeight } = this.buffer.input;
    return { left, top, clientHeight };
  }
  scrollTo(x?: number | null, y?: number | null) {
    if (x != null) this.buffer.input.scrollLeft = x;
    if (y != null) this.buffer.input.scrollTop = y;
  }
  scrollIntoView(pos?: VimPosition, margin = 0) {
    if (this.curOp) return;
    const scroller = this.buffer.input;
    const coords = this.buffer.coordsAt(pos ? this.indexFromPos(pos) : this.buffer.selection.head);
    if (!coords) return;
    const box = scroller.getBoundingClientRect();
    if (coords.bottom + margin > box.bottom)
      scroller.scrollTop += coords.bottom + margin - box.bottom;
    else if (coords.top - margin < box.top) scroller.scrollTop -= box.top - (coords.top - margin);
  }
  destroy() {
    this.releaseLineHandles();
    for (const mark of Object.values(this.marks)) mark.clear();
    this.toggleOverwrite(false);
    this.removeOverlay();
  }

  operation<T>(fn: () => T): T {
    this.curOp ??= { $d: 0 };
    this.curOp.$d = (this.curOp.$d ?? 0) + 1;
    let failed = false;
    try {
      return fn();
    } catch (error) {
      failed = true;
      this.$lineHandleChanges = undefined;
      throw error;
    } finally {
      if (this.curOp) {
        this.curOp.$d -= 1;
        if (!this.curOp.$d) {
          this.buffer.flush(failed);
          this.onBeforeEndOperation();
        }
      }
    }
  }
  onBeforeEndOperation() {
    const op = this.curOp;
    let scroll = false;
    if (op) {
      if (op.change) signalTo(op.changeHandlers, this, op.change);
      if (op.cursorActivity) {
        signalTo(op.cursorActivityHandlers, this, null);
        if (op.isVimOp) scroll = true;
      }
      this.curOp = null;
    }
    if (scroll) this.scrollIntoView();
  }
  setOption(name: string, value: unknown) {
    if (name === "keyMap") this.state.keyMap = value;
    else if (name === "textwidth") this.state.textwidth = value;
  }
  getOption(name: string) {
    switch (name) {
      case "firstLineNumber":
        return 1;
      case "tabSize":
      case "indentUnit":
        return 2;
      case "indentWithTabs":
        return false;
      case "readOnly":
        return !this.buffer.editable;
      case "textwidth":
        return this.state.textwidth;
      case "keyMap":
        return this.state.keyMap ?? "vim";
      case "allowVisualBlock":
        return false;
      default:
        return undefined;
    }
  }
  toggleOverwrite(value: boolean) {
    this.state.overwrite = value;
  }
  getTokenTypeAt() {
    return "";
  }
  isInMultiSelectMode() {
    return false;
  }

  openDialog(
    template: Element,
    callback: ((value: string) => void) | undefined,
    options: DialogOptions = {},
  ) {
    return openDialog(this, template, callback, options);
  }
  openNotification(template: Node, options?: { duration?: number }) {
    return openNotification(this, template, options);
  }

  static isMac = typeof navigator !== "undefined" && isMacPlatform(navigator.platform);
  static Pos = Pos;
  static splitsSurrogatePair = splitsSurrogatePair;
  static StringStream = StringStream;
  static commands = {} as typeof commands;
  // Insert mode keys the engine replays for `.` and macros; typed ones stay native.
  static keys: Record<string, (host: VimHost) => void> = {
    Left: (host) => moveCursor(host, -1),
    Right: (host) => moveCursor(host, 1),
    Up: (host) => moveLine(host, -1),
    Down: (host) => moveLine(host, 1),
    Backspace: (host) => {
      const head = host.buffer.selection.head;
      if (head > 0) {
        host.buffer.replace(head - previousCodePointWidth(host.buffer.text, head), head, "");
      }
    },
    Delete: (host) => {
      const head = host.buffer.selection.head;
      if (head < host.buffer.text.length) {
        host.buffer.replace(head, head + codePointWidthAt(host.buffer.text, head), "");
      }
    },
  };
  static isWordChar(character: string) {
    return WORD_CHARACTER.test(character);
  }
  static e_stop(event: Event) {
    event?.stopPropagation?.();
    event?.preventDefault?.();
  }
  static lookupKey(key: string, _map: string, handle: (binding: (host: VimHost) => void) => void) {
    const binding = VimHost.keys[key] ?? VimHost.keys[key.replace(/^Arrow/, "")];
    if (binding) handle(binding);
  }
  static on = on;
  static off = off;
  static signal = signal;
  static findMatchingTag() {
    return null;
  }
  static findEnclosingTag() {
    return undefined;
  }
  static clipboardText(text: string, data?: RichRegisterEntry) {
    // A full atom pool leaves placeholders that only the captured selection can expand.
    if (data && text.includes("\ufffc")) return data.markdown + (text.endsWith("\n") ? "\n" : "");
    return expandComposerVimAtoms(text);
  }
  static writeClipboard(text: string) {
    const failed = async () => {
      const m = await getMessages();
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Failed to copy text to the clipboard.")),
        }),
      );
    };
    const clipboard = focusedClipboard();
    if (!clipboard?.writeText) void failed();
    else void clipboard.writeText(text).catch(failed);
  }
  static readClipboard(): Promise<string> {
    return (focusedClipboard()?.readText() ?? Promise.resolve("")).then(
      // External text must never be interpreted as a chip from another draft.
      (text) => text.replace(COMPOSER_VIM_ATOM, "\ufffd"),
      () => "",
    );
  }
  // The shared engine writes registers immediately after reading a range or selection.
  static pendingRichCapture: { key: string; entry: RichRegisterEntry } | null = null;
  static takeRegisterData(text: string) {
    const capture = VimHost.pendingRichCapture;
    VimHost.pendingRichCapture = null;
    return capture?.key === registerKey(text) ? capture.entry : undefined;
  }
  static mergeRegisterData(
    register: VimRegister,
    incoming: RichRegisterEntry | undefined,
    incomingText: string,
    linewise: boolean,
  ) {
    const existing = register.data;
    if (!existing && !incoming) return undefined;
    const left = existing?.markdown ?? registerKey(expandComposerVimAtoms(register.toString()));
    const right = incoming?.markdown ?? registerKey(expandComposerVimAtoms(incomingText));
    return {
      markdown: [left, right].filter(Boolean).join(linewise || register.linewise ? "\n" : ""),
      atoms: [...(existing?.atoms ?? []), ...(incoming?.atoms ?? [])],
      contextFragments: [
        ...(existing?.contextFragments ?? []),
        ...(incoming?.contextFragments ?? []),
      ],
    };
  }
}

function codePointWidthAt(text: string, offset: number): number {
  const code = text.codePointAt(offset);
  return code !== undefined && code > 0xffff ? 2 : 1;
}

function previousCodePointWidth(text: string, offset: number): number {
  return splitsSurrogatePair(text, offset - 1) ? 2 : 1;
}

function moveCursor(host: VimHost, by: -1 | 1) {
  const {
    text,
    selection: { head },
  } = host.buffer;
  const width = by < 0 ? previousCodePointWidth(text, head) : codePointWidthAt(text, head);
  const target = Math.max(0, Math.min(text.length, head + by * width));
  host.buffer.setSelection(target, target);
}

function moveLine(host: VimHost, by: number) {
  const cursor = host.getCursor();
  host.setCursor(cursor.line + by, cursor.ch);
}

function escapeForClass(characters: string) {
  return characters.replace(/[\]\\^-]/g, "\\$&");
}

function runHistory(host: VimHost, undo: boolean) {
  if (host.curOp) host.curOp.$changeStart = undefined;
  if (undo) host.buffer.undo();
  else host.buffer.redo();
  const start = host.curOp?.$changeStart;
  // The engine expects the cursor at the start of what undo or redo changed.
  if (start != null) host.buffer.setSelection(start, start);
}

const commands = {
  undo: (host: VimHost) => runHistory(host, true),
  redo: (host: VimHost) => runHistory(host, false),
  newlineAndIndent: (host: VimHost) => host.buffer.newline(),
  cursorCharLeft: (host: VimHost) => {
    const head = host.buffer.selection.head;
    if (head > 0 && host.buffer.text[head - 1] !== "\n") {
      const next = head - previousCodePointWidth(host.buffer.text, head);
      host.buffer.setSelection(next, next);
    }
  },
  indentAuto: () => {},
  toggleLineComment: () => {},
  newlineAndIndentContinueComment: undefined,
  save: undefined,
};
VimHost.commands = commands;

export interface RichRegisterEntry {
  readonly markdown: string;
  readonly atoms: ReturnType<typeof registerAtoms>;
  readonly contextFragments: ReadonlyArray<string>;
}

export type VimRegister = Register & { data?: RichRegisterEntry };

export function registerKey(text: string) {
  return text.endsWith("\n") ? text.slice(0, -1) : text;
}

interface DialogOptions {
  value?: string;
  selectValueOnOpen?: boolean;
  closeOnEnter?: boolean;
  closeOnBlur?: boolean;
  duration?: number;
  onClose?: (dialog: HTMLElement) => void;
  onInput?: (event: Event, value: string, close: (value?: string) => void) => void;
  onKeyUp?: (event: Event, value: string, close: (value?: string) => void) => void;
  onKeyDown?: (event: KeyboardEvent, value: string, close: (value?: string) => void) => boolean;
}

function showDialog(host: VimHost, dialog: HTMLElement | null) {
  host.state.dialog = dialog;
  host.buffer.showPanel(dialog);
  signal(host, "dialog");
}

function closeNotification(host: VimHost, next: (() => void) | undefined) {
  host.state.currentNotificationClose?.();
  host.state.currentNotificationClose = next;
}

function openNotification(host: VimHost, template: Node, options?: { duration?: number }) {
  // Short transient confirmations (such as "1 lines yanked") shift the composer's height twice.
  if (options?.duration !== undefined && options.duration > 0 && options.duration <= 2000) {
    return () => {};
  }
  const dialog = document.createElement("div");
  const message = template instanceof Element ? template.querySelector(".cm-vim-message") : null;
  if (message?.textContent) message.textContent = expandComposerVimAtoms(message.textContent);
  dialog.append(template);
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    if (host.state.dialog === dialog) showDialog(host, null);
  };
  closeNotification(host, close);
  dialog.addEventListener("click", (event) => {
    event.preventDefault();
    close();
  });
  showDialog(host, dialog);
  const duration = options?.duration ?? 5000;
  if (duration) timer = setTimeout(close, duration);
  return close;
}

function openDialog(
  host: VimHost,
  template: Element,
  callback: ((value: string) => void) | undefined,
  options: DialogOptions,
) {
  closeNotification(host, undefined);
  const dialog = document.createElement("div");
  dialog.append(template);
  let closed = false;
  showDialog(host, dialog);
  const input = dialog.querySelector("input");
  const close = (value?: string, restoreFocus = true) => {
    if (typeof value === "string") {
      if (input) input.value = value;
      return;
    }
    if (closed) return;
    closed = true;
    const isCurrent = host.state.dialog === dialog;
    if (isCurrent) showDialog(host, null);
    // The recording indicator has no input. Closing it on blur must not steal focus back.
    if (restoreFocus && isCurrent && input) host.focus();
    options.onClose?.(dialog);
    signal(host, "vim-dialog-done");
  };
  if (input) {
    if (options.value) {
      input.value = options.value;
      if (options.selectValueOnOpen !== false) input.select();
    }
    input.addEventListener("input", (event) => options.onInput?.(event, input.value, close));
    input.addEventListener("keyup", (event) => options.onKeyUp?.(event, input.value, close));
    input.addEventListener("keydown", (event) => {
      // The prompt owns its keys; nothing behind it may act on them.
      event.stopPropagation();
      if (event.isComposing || event.keyCode === 229) return;
      if (options.onKeyDown?.(event, input.value, close)) return;
      if (event.key === "Enter") {
        event.preventDefault();
        const value = input.value;
        if (options.closeOnEnter !== false) close();
        if (callback) {
          host.operation(() => {
            if (host.curOp) host.curOp.isVimOp = true;
            callback(value);
          });
        }
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        host.releaseLineHandles();
        close();
      }
    });
    if (options.closeOnBlur !== false) {
      input.addEventListener("blur", () => {
        queueMicrotask(() => {
          if (input.ownerDocument.activeElement !== input) {
            host.releaseLineHandles();
            close(undefined, false);
            signal(host, "vim-dialog-blur");
          }
        });
      });
    }
    input.focus();
  }
  return close;
}

// The core patch exposes these lifecycle operations without simulating mappable keystrokes.
export const Vim = initVim(VimHost as any) as ReturnType<typeof initVim> & {
  userMappings(): Iterable<{ keys: string; context?: string }>;
  clearInputState(host: VimHost): void;
  clearSearchHighlight(host: VimHost): void;
  enterInsertMode(host: VimHost): void;
};

// Counts in h, l, x and r refer to characters, not UTF-16 code units.
Vim.defineMotion("moveByCharacters", (cm, { line, ch }, { forward, repeat }) => {
  const text = cm.getLine(line);
  if (forward) {
    while (repeat-- > 0 && ch < text.length) ch += codePointWidthAt(text, ch);
  } else {
    while (repeat-- > 0 && ch > 0) ch -= previousCodePointWidth(text, ch);
  }
  return new Pos(line, ch);
});

const originalOptions = new Map<string, unknown>();

export function applyVimrc(source: string) {
  const { mappings, options } = parseVimrc(source);
  Vim.mapclear();
  for (const context of VIM_CONTEXTS) {
    for (const [lhs, { rhs, noremap }] of mappings[context]) {
      if (noremap) Vim.noremap(lhs, rhs, context);
      else Vim.map(lhs, rhs, context);
    }
  }
  for (const [name, value] of originalOptions) Vim.setOption(name, value);
  originalOptions.clear();
  for (const [name, value] of options) {
    originalOptions.set(name, Vim.getOption(name));
    Vim.setOption(name, value);
  }
}

/** The engine's state for a host; changes identity after an exception in a command. */
function vimState(host: VimHost) {
  return Vim.maybeInitVimState_(host as any);
}

export function readVimMode(host: VimHost): VimMode {
  const vim = vimState(host);
  if (vim.insertMode) return host.state.overwrite ? "replace" : "insert";
  if (vim.visualMode)
    return vim.visualBlock ? "visual block" : vim.visualLine ? "visual line" : "visual";
  return "normal";
}

/** Keys of a command still being typed, such as `2d` or `"a`. */
export function readVimPendingKeys(host: VimHost): string {
  const vim = vimState(host);
  return vim.insertMode ? "" : vim.status;
}

export function attachVimHost(host: VimHost) {
  Vim.enterVimMode(host as any);
}

export function detachVimHost(host: VimHost) {
  Vim.leaveVimMode(host as any);
  host.destroy();
}

export function stopVimRecording(host: VimHost) {
  const macro = Vim.getVimGlobalState_().macroModeState;
  if ("recordingHost" in macro && macro.recordingHost === host) macro.exitMacroRecordMode();
}

export function clearVimSearch(host: VimHost) {
  Vim.clearSearchHighlight(host);
}

export function clearVimInputState(host: VimHost) {
  const vim = vimState(host);
  Vim.clearInputState(host);
  vim.status = "";
}

export function hasPendingVimInsertKeys(host: VimHost): boolean {
  const vim = vimState(host);
  return vim.insertMode && vim.inputState.keyBuffer.length > 0;
}

export function enterVimInsertMode(host: VimHost) {
  const vim = vimState(host);
  if (vim.visualMode) Vim.exitVisualMode(host as any);
  clearVimInputState(host);
  if (vim.insertMode) {
    if (host.state.overwrite) {
      host.toggleOverwrite(false);
      host.setOption("keyMap", "vim-insert");
      host.signal("vim-mode-change", { mode: "insert" });
    }
    return;
  }
  Vim.enterInsertMode(host);
}

export function enterVimNormalMode(host: VimHost) {
  const vim = vimState(host);
  if (vim.visualMode) Vim.exitVisualMode(host as any);
  if (vim.insertMode) Vim.exitInsertMode(host as any);
  clearVimInputState(host);
}

export type VimKeyEvent = Pick<
  KeyboardEvent,
  "key" | "code" | "ctrlKey" | "altKey" | "metaKey" | "shiftKey"
> & {
  getModifierState?: (key: string) => boolean;
};

/** AltGraph types a character; off macOS it can arrive as Ctrl+Alt. */
export function isAltGraphEvent(event: VimKeyEvent): boolean {
  return Boolean(
    event.getModifierState?.("AltGraph") ||
    (!VimHost.isMac && event.ctrlKey && event.altKey && !event.metaKey && event.key.length === 1),
  );
}

/** The engine's name for a key event, such as `<C-j>`, or undefined for a lone modifier. */
export function vimKeyName(host: VimHost, event: VimKeyEvent): string | undefined {
  const vim = vimState(host);
  // Let an explicit langmap apply, but never infer an insert mapping from a physical key.
  const { key, code, shiftKey, ctrlKey, altKey, metaKey } = event;
  const modifiers = isAltGraphEvent(event) && key.length === 1 ? {} : { ctrlKey, altKey, metaKey };
  return Vim.vimKeyFromEvent(
    { key, code: vim.insertMode ? "" : code, shiftKey, ...modifiers } as KeyboardEvent,
    vim,
  );
}

/** Runs a key through the engine. Returns whether the engine used it. */
export function handleVimKey(
  host: VimHost,
  event: VimKeyEvent,
  key = vimKeyName(host, event),
): boolean {
  let vim = vimState(host);
  if (!key) return false;
  if (
    (key === "<Esc>" || key === "<C-[>") &&
    !vim.insertMode &&
    !vim.visualMode &&
    vim.searchState_
  ) {
    clearVimSearch(host);
  }
  if (!vim.insertMode) vim.status = (vim.status || "") + key;
  let handled = Boolean(Vim.multiSelectHandleKey(host as any, key, "user"));
  vim = vimState(host);
  if (!handled && vim.insertMode && host.state.overwrite) {
    if (event.key.length === 1) {
      host.overWriteSelection(event.key);
      handled = true;
    } else if (event.key === "Backspace") {
      commands.cursorCharLeft(host);
      handled = true;
    }
  }
  if (handled) signal(host, "vim-keypress", key);
  else if (!vim.insertMode) vim.status = "";
  return handled;
}
