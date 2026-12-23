import { eastAsianWidth } from "get-east-asian-width";

export interface TerminalOutputScreenState {
  readonly truncated: boolean;
  /** An unfinished escape sequence or high surrogate awaiting the next chunk. */
  readonly pending: string;
  readonly screen: TerminalScreen;
}

/** Server/client folds must agree: only the last LIVE_LINES are cursor-addressable, with no wrapping.
 * SGR resets at line boundaries for safe tail cuts; unfinished escapes carry through pending. */
export interface TerminalOutputState extends TerminalOutputScreenState {
  /** Fixed lines followed by the live window; contains only SGR escapes. */
  readonly text: string;
}

/** Canonical SGR parameters; empty means default style. */
interface Run {
  readonly pen: string;
  readonly text: string;
}
type Line = ReadonlyArray<Run>;

interface TerminalScreen {
  /** Scrolled-out lines, each ending in newline, as head + tail. Only the tail grows, so a cut
   * usually slices the head instead of copying all scrollback on every chunk. */
  readonly settled: readonly [head: string, tail: string];
  /** Never empty. */
  readonly lines: ReadonlyArray<Line>;
  readonly row: number;
  readonly col: number;
  readonly pen: string;
  readonly saved: { readonly row: number; readonly col: number; readonly pen?: string } | null;
}

export const EMPTY_TERMINAL_OUTPUT_SCREEN: TerminalOutputScreenState = {
  truncated: false,
  pending: "",
  screen: { settled: ["", ""], lines: [[]], row: 0, col: 0, pen: "", saved: null },
};

export const EMPTY_TERMINAL_OUTPUT: TerminalOutputState = {
  ...EMPTY_TERMINAL_OUTPUT_SCREEN,
  text: "",
};

/** Default command tail, in UTF-16 code units. */
export const TERMINAL_OUTPUT_TAIL_CHARS = 64 * 1024;

const LIVE_LINES = 64;

// Bound the temporary split even for a flood of blank lines.
const MAX_PLAIN_LINES = 65_536;

const MAX_PENDING_ESCAPE = 64;

const MAX_COLUMN = 2 * TERMINAL_OUTPUT_TAIL_CHARS;

const TAB_WIDTH = 8;
const CSI = /(?:\u001b\0*\[|\u009b)([0-?\0]*)([ -/][ -/\0]*)?([@-~])/uy;
const ESC = "\u001b";

function sgr(pen: string): string {
  return pen === "" ? `${ESC}[0m` : `${ESC}[0;${pen}m`;
}

// Lines stay immutable after a feed, so their measured lengths can be cached.
const lineLengths = new WeakMap<Line, number>();

function lineLength(line: Line): number {
  const cached = lineLengths.get(line);
  if (cached !== undefined) return cached;
  let length = 0;
  for (const run of line) length += run.text.length;
  lineLengths.set(line, length);
  return length;
}

const lineWidths = new WeakMap<Line, number>();
const ZERO_WIDTH = /[\p{Mark}\p{Default_Ignorable_Code_Point}]/u;
const ASCII = /^[\x00-\x7f]*$/u;
const LEADING_MARKS = /^[\p{Mark}\p{Default_Ignorable_Code_Point}]*/u;

const DETACHED_MARK = /[\p{Mark}\p{Default_Ignorable_Code_Point}\uDC00-\uDFFF]/u;
const EMOJI_MODIFIER = /\p{Emoji_Modifier}/u;
const EMOJI_MODIFIER_BASE = /\p{Emoji_Modifier_Base}/u;
const VARIATION_SELECTOR = /\p{Variation_Selector}/u;
const REGIONAL_INDICATOR = /\p{Regional_Indicator}/u;

/** The emoji base a modifier after `preceding` would attach to, past any variation selectors. */
function emojiBaseBefore(preceding: Iterable<string>): string | undefined {
  for (const character of preceding) {
    if (!VARIATION_SELECTOR.test(character)) {
      return EMOJI_MODIFIER_BASE.test(character) ? character : undefined;
    }
  }
  return undefined;
}

function isDetachedTailStart(
  character: string,
  precedingCharacters: () => Iterable<string>,
): boolean {
  if (DETACHED_MARK.test(character)) return true;
  if (EMOJI_MODIFIER.test(character)) return emojiBaseBefore(precedingCharacters()) !== undefined;
  if (REGIONAL_INDICATOR.test(character)) {
    let odd = false;
    for (const preceding of precedingCharacters()) {
      if (!REGIONAL_INDICATOR.test(preceding)) break;
      odd = !odd;
    }
    return odd;
  }
  return false;
}

function* previousCharacters(text: string, end: number): Generator<string> {
  while (end > 0) {
    if (text[end - 1] === "m") {
      let start = end - 1;
      while (start > 0 && /[0-9;:]/u.test(text[start - 1]!)) start -= 1;
      if (start >= 2 && text.startsWith(`${ESC}[`, start - 2)) {
        end = start - 2;
        continue;
      }
    }
    const pair = end >= 2 ? text.codePointAt(end - 2)! : 0;
    const start = end - (pair > 0xffff ? 2 : 1);
    yield text.slice(start, end);
    end = start;
  }
}

function* previousRunCharacters(runs: Line, index: number, end: number): Generator<string> {
  for (let previous = index; previous >= 0; previous -= 1) {
    const { text } = runs[previous]!;
    yield* previousCharacters(text, previous === index ? end : text.length);
  }
}

// Redraws re-measure the same glyphs on every overwrite, and the Unicode lookups dominate replay.
const nonAsciiWidths = new Map<number, number>();

function characterWidth(character: string): number {
  const code = character.codePointAt(0)!;
  if (code < 128) return 1;
  let width = nonAsciiWidths.get(code);
  if (width === undefined) {
    width = ZERO_WIDTH.test(character) ? 0 : eastAsianWidth(code);
    if (nonAsciiWidths.size >= 4_096) nonAsciiWidths.clear();
    nonAsciiWidths.set(code, width);
  }
  return width;
}

function textWidth(text: string): number {
  if (ASCII.test(text)) return text.length;
  let width = 0;
  for (const character of text) width += characterWidth(character);
  return width;
}

const runWidths = new WeakMap<Run, number>();

function runWidth(run: Run): number {
  let width = runWidths.get(run);
  if (width === undefined) {
    width = textWidth(run.text);
    runWidths.set(run, width);
  }
  return width;
}

function lineWidth(line: Line): number {
  const cached = lineWidths.get(line);
  if (cached !== undefined) return cached;
  let width = 0;
  for (const run of line) width += textWidth(run.text);
  lineWidths.set(line, width);
  return width;
}

// Strip oldest styles to bound work on color-per-character output.
const MAX_LINE_RUNS = 2_048;

function sliceLine(
  line: Line,
  start: number,
  end: number,
  includeLeadingMarks = start === 0 && end > 0,
): Array<Run> {
  const out: Array<Run> = [];
  if (start >= end && !includeLeadingMarks) return out;
  let col = 0;
  let base = 0;
  let baseEnd = 0;
  for (const run of line) {
    if (col > end) break;
    if (ASCII.test(run.text)) {
      const runEnd = col + run.text.length;
      if (runEnd > start && col < end) {
        pushRun(out, {
          pen: run.pen,
          text: run.text.slice(Math.max(0, start - col), Math.min(run.text.length, end - col)),
        });
      }
      base = runEnd - 1;
      baseEnd = runEnd;
      col = runEnd;
      continue;
    }
    let text = "";
    for (const character of run.text) {
      if (col > end) break;
      const width = characterWidth(character);
      if (width > 0) {
        base = col;
        baseEnd = col + width;
      }
      if (width === 0) {
        const keep =
          baseEnd === 0 ? includeLeadingMarks : base >= start && base < end && baseEnd <= end;
        if (keep) text += character;
      } else if (col < end && col + width > start) {
        // Overwriting either half of a wide glyph clears that glyph's other cell.
        text +=
          col >= start && col + width <= end
            ? character
            : " ".repeat(Math.min(end, col + width) - Math.max(start, col));
      }
      col += width;
    }
    pushRun(out, { pen: run.pen, text });
  }
  return out;
}

function pushRun(runs: Array<Run>, run: Run): void {
  if (run.text.length === 0) return;
  const last = runs.at(-1);
  if (last !== undefined && last.pen === run.pen) {
    runs[runs.length - 1] = { pen: last.pen, text: last.text + run.text };
  } else {
    runs.push(run);
  }
}

/** Appends at or past the end of a mutable line, blank up to the cursor, without rescanning it. */
function appendToLine(runs: Array<Run>, blanks: number, run: Run, width: number): void {
  const units = lineLength(runs);
  if (blanks > 0) pushRun(runs, { pen: "", text: " ".repeat(blanks) });
  pushRun(runs, run);
  lineWidths.set(runs, width);
  lineLengths.set(runs, units + blanks + run.text.length);
}

/** A whole row's text with the cells each tab skips left blank, as writing its fields would. */
function expandTabs(text: string): string {
  if (!text.includes("\t")) return text;
  let expanded = "";
  let width = 0;
  let col = 0;
  for (const field of text.split("\t")) {
    if (field !== "") {
      expanded += " ".repeat(col - width) + field;
      col += textWidth(field);
      width = col;
    }
    col += TAB_WIDTH - (col % TAB_WIDTH);
  }
  return expanded;
}

// Bounds the fields measured again when a pass stops early.
const MAX_TAB_FIELDS = 4_096;

/** A field of a printable span between tabs: the tabs before it, then its text. */
interface TabField {
  readonly tabs: number;
  readonly text: string;
  readonly width: number;
  /** Position among the span's fields. */
  readonly index: number;
}

/** Walks a row forward by column, keeping or dropping cells as `sliceLine` would, so the fields
 * of a tabbed redraw cross the row once instead of rescanning it for each field. */
class CellCursor {
  /** UTF-16 units dropped from the row so far. */
  removed = 0;
  /** UTF-16 units `rest` would still append. */
  left: number;
  private run = 0;
  private offset = 0;
  private ascii: boolean | undefined;
  /** Pen of a wide glyph cut in half, whose other cell is still ahead as a space. */
  private half: string | undefined;
  private keepMarks = false;
  private readonly runs: Line;

  constructor(runs: Line) {
    this.runs = runs;
    this.left = lineLength(runs);
  }

  /** Moves `count` columns on, appending their cells to `out` if given; returns the columns the row lacks. */
  advance(count: number, out?: Array<Run>): number {
    for (;;) {
      const run = this.runs[this.run];
      if (run !== undefined && this.offset >= run.text.length) {
        this.run += 1;
        this.offset = 0;
        this.ascii = undefined;
        continue;
      }
      let character = "";
      if (run !== undefined && !(this.ascii ??= ASCII.test(run.text))) {
        character = String.fromCodePoint(run.text.codePointAt(this.offset)!);
        if (characterWidth(character) === 0) {
          // Marks stay with their base: kept when it was, also past the last column asked for.
          if (this.keepMarks && out) pushRun(out, { pen: run.pen, text: character });
          else this.removed += character.length;
          this.offset += character.length;
          this.left -= character.length;
          continue;
        }
      }
      if (count === 0) return 0;
      if (this.half !== undefined) {
        if (out) pushRun(out, { pen: this.half, text: " " });
        else this.removed += 1;
        this.half = undefined;
        this.left -= 1;
        count -= 1;
        continue;
      }
      if (run === undefined) return count;
      const { pen, text } = run;
      this.keepMarks = out !== undefined;
      if (character === "") {
        const size = Math.min(count, text.length - this.offset);
        if (out) pushRun(out, { pen, text: text.slice(this.offset, this.offset + size) });
        else this.removed += size;
        this.offset += size;
        this.left -= size;
        count -= size;
        continue;
      }
      const width = characterWidth(character);
      if (width > count) {
        // Each half of a cut wide glyph becomes a space, and its marks go.
        if (out) pushRun(out, { pen, text: " " });
        this.removed += character.length - (out ? 2 : 1);
        this.half = pen;
        this.left += 1;
        this.keepMarks = false;
        count = 0;
      } else {
        if (out) pushRun(out, { pen, text: character });
        else this.removed += character.length;
        count -= width;
      }
      this.offset += character.length;
      this.left -= character.length;
    }
  }

  /** How many runs `rest` adds after a run of `pen`, and the pen of the last. */
  restRuns(pen: string | undefined): [count: number, pen: string | undefined] {
    let count = 0;
    if (this.half !== undefined) {
      if (this.half !== pen) count += 1;
      pen = this.half;
    }
    const spent = this.run < this.runs.length && this.offset >= this.runs[this.run]!.text.length;
    const first = this.run + (spent ? 1 : 0);
    if (first >= this.runs.length) return [count, pen];
    if (this.runs[first]!.pen !== pen) count += 1;
    return [count + this.runs.length - first - 1, this.runs.at(-1)!.pen];
  }

  /** Appends everything not yet passed. */
  rest(out: Array<Run>): void {
    if (this.half !== undefined) pushRun(out, { pen: this.half, text: " " });
    for (let index = this.run; index < this.runs.length; index += 1) {
      const { pen, text } = this.runs[index]!;
      pushRun(out, { pen, text: index === this.run ? text.slice(this.offset) : text });
    }
  }
}

/** Mutates only lines owned by this feed. With `partial`, `runs` is the start of a longer line:
 * -1, and nothing changed, when the cut would run past its end. */
function trimLineStart(runs: Array<Run>, count: number, partial = false): number {
  const width = lineWidth(runs);
  const length = lineLength(runs);
  let removedWidth = 0;
  let removedUnits = 0;
  let dropped = 0;
  let remaining = count;
  while (dropped < runs.length) {
    const run = runs[dropped]!;
    let cut = Math.min(remaining, run.text.length);
    // A retained tail must start at a complete character, with no detached marks.
    while (cut < run.text.length) {
      const character = String.fromCodePoint(run.text.codePointAt(cut)!);
      if (!isDetachedTailStart(character, () => previousRunCharacters(runs, dropped, cut))) break;
      cut += character.length;
    }
    removedWidth += textWidth(run.text.slice(0, cut));
    removedUnits += cut;
    remaining = Math.max(0, remaining - cut);
    if (cut < run.text.length) {
      runs[dropped] = { pen: run.pen, text: run.text.slice(cut) };
      break;
    }
    dropped += 1;
  }
  if (partial && dropped === runs.length) return -1;
  if (dropped > 0) runs.splice(0, dropped);
  lineLengths.set(runs, length - removedUnits);
  lineWidths.set(runs, width - removedWidth);
  return removedWidth;
}

function writeLine(
  line: Line,
  col: number,
  text: string,
  pen: string,
  width: number,
  insert: boolean,
): Line {
  const length = lineWidth(line);
  if (col >= length) {
    const runs = line.slice();
    appendToLine(runs, col - length, { pen, text }, col + width);
    return runs;
  }
  const runs: Array<Run> = [];
  for (const run of sliceLine(line, 0, col, true)) pushRun(runs, run);
  pushRun(runs, { pen, text });
  for (const run of sliceLine(line, insert ? col : col + width, length, false)) pushRun(runs, run);
  lineWidths.set(runs, insert ? length + width : Math.max(length, col + width));
  return runs;
}

/** Erase in line: 0 cursor to end, 1 start to cursor, 2 whole line. */
function eraseLine(line: Line, col: number, mode: number): Line {
  const length = lineWidth(line);
  if (mode === 0) return sliceLine(line, 0, col);
  if (mode === 1) {
    const runs: Array<Run> = [];
    pushRun(runs, { pen: "", text: " ".repeat(Math.min(col + 1, length)) });
    for (const run of sliceLine(line, col + 1, length)) pushRun(runs, run);
    return runs;
  }
  return mode === 2 ? [] : line;
}

function serializeLine(line: Line): string {
  let out = "";
  let current = "";
  for (const run of line) {
    if (run.pen !== current) {
      out += sgr(run.pen);
      current = run.pen;
    }
    out += run.text;
  }
  return current === "" ? out : out + sgr("");
}

const serializedLineLengths = new WeakMap<Line, number>();

function serializedLineLength(line: Line): number {
  const cached = serializedLineLengths.get(line);
  if (cached !== undefined) return cached;
  let length = 0;
  let current = "";
  for (const run of line) {
    if (run.pen !== current) {
      length += sgr(run.pen).length;
      current = run.pen;
    }
    length += run.text.length;
  }
  if (current !== "") length += sgr("").length;
  serializedLineLengths.set(line, length);
  return length;
}

interface Attributes {
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  inverse: boolean;
  fg: string;
  bg: string;
}

function parsePen(pen: string): Attributes {
  const attributes: Attributes = {
    bold: false,
    dim: false,
    italic: false,
    underline: false,
    strike: false,
    inverse: false,
    fg: "",
    bg: "",
  };
  if (pen !== "") applySgr(attributes, pen.split(";").map(Number));
  return attributes;
}

function formatPen(attributes: Attributes): string {
  const parts: Array<string> = [];
  if (attributes.bold) parts.push("1");
  if (attributes.dim) parts.push("2");
  if (attributes.italic) parts.push("3");
  if (attributes.underline) parts.push("4");
  if (attributes.inverse) parts.push("7");
  if (attributes.strike) parts.push("9");
  if (attributes.fg !== "") parts.push(attributes.fg);
  if (attributes.bg !== "") parts.push(attributes.bg);
  return parts.join(";");
}

/** Reads 5;n or 2;r;g;b colors; returns the code and next index. */
function extendedColor(
  code: number,
  params: ReadonlyArray<number>,
  index: number,
): [string | undefined, number] {
  const mode = params[index + 1];
  if (mode === 5) {
    const value = params[index + 2];
    return value === undefined || value > 255
      ? [undefined, index + 3]
      : [`${code};5;${value}`, index + 3];
  }
  if (mode === 2) {
    const [r, g, b] = [params[index + 2], params[index + 3], params[index + 4]];
    if (r === undefined || g === undefined || b === undefined) return [undefined, index + 5];
    return [`${code};2;${r & 255};${g & 255};${b & 255}`, index + 5];
  }
  return [undefined, index + 2];
}

function applySgr(attributes: Attributes, params: ReadonlyArray<number>): void {
  if (params.length === 0) params = [0];
  for (let index = 0; index < params.length;) {
    const code = params[index]!;
    if (code === 0 || Number.isNaN(code)) {
      Object.assign(attributes, parsePen(""));
    } else if (code === 1) attributes.bold = true;
    else if (code === 2) attributes.dim = true;
    else if (code === 3) attributes.italic = true;
    else if (code === 4) attributes.underline = true;
    else if (code === 7) attributes.inverse = true;
    else if (code === 9) attributes.strike = true;
    else if (code === 22) attributes.bold = attributes.dim = false;
    else if (code === 23) attributes.italic = false;
    else if (code === 24) attributes.underline = false;
    else if (code === 27) attributes.inverse = false;
    else if (code === 29) attributes.strike = false;
    else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) attributes.fg = String(code);
    else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107))
      attributes.bg = String(code);
    else if (code === 39) attributes.fg = "";
    else if (code === 49) attributes.bg = "";
    else if (code === 38 || code === 48 || code === 58) {
      // 58 (underline colour) is consumed but not kept: nothing renders it.
      const [color, next] = extendedColor(code, params, index);
      if (color !== undefined && code !== 58) attributes[code === 38 ? "fg" : "bg"] = color;
      index = next;
      continue;
    }
    index += 1;
  }
}

const STRING_SEQUENCE_INTRODUCERS = new Set(["]", "P", "X", "_", "^"]);
// C1 DCS, SOS, CSI, OSC, PM and APC, each equal to ESC followed by its code minus 0x40.
const C1_INTRODUCERS = new Set([0x90, 0x98, 0x9b, 0x9d, 0x9e, 0x9f]);

/** Length of a complete escape sequence whose introducer follows `index`, or -1 if unfinished. */
function escapeLength(input: string, index: number, next = input[index + 1]): number {
  if (next === undefined) return -1;
  // A second ESC restarts the sequence.
  if (next === ESC) return 1;
  if (next === "[") {
    for (let cursor = index + 2; cursor < input.length; cursor += 1) {
      const code = input.charCodeAt(cursor);
      // Like xterm.js, a new ESC cancels an unfinished CSI so the next sequence parses intact.
      if (code === 0x1b) return cursor - index;
      // CAN and SUB cancel the CSI and are consumed.
      if (code === 0x18 || code === 0x1a) return cursor - index + 1;
      if (code >= 0x40 && code <= 0x7e) return cursor - index + 1;
      // Like xterm.js, a non-ASCII code point aborts the CSI and is consumed, both halves of a surrogate pair.
      if (code >= 0x80) {
        if (code >= 0xd800 && code <= 0xdbff) {
          if (cursor + 1 >= input.length) return -1;
          const low = input.charCodeAt(cursor + 1);
          if (low >= 0xdc00 && low <= 0xdfff) return cursor - index + 2;
        }
        return cursor - index + 1;
      }
    }
    return -1;
  }
  if (STRING_SEQUENCE_INTRODUCERS.has(next)) {
    // ST (and BEL for OSC) ends string sequences; also stop at newlines so stray binary introducers cannot hide later output.
    for (let cursor = index + 2; cursor < input.length; cursor += 1) {
      if (next === "]" && input[cursor] === "\u0007") return cursor - index + 1;
      if ("\u0018\u001a\u009c".includes(input[cursor]!)) return cursor - index + 1;
      if (input[cursor] === "\n") return cursor - index;
      // Like xterm.js, an ESC that does not start ST ends the string and begins the next sequence.
      if (input[cursor] === ESC) {
        if (cursor + 1 >= input.length) return -1;
        return input[cursor + 1] === "\\" ? cursor - index + 2 : cursor - index;
      }
    }
    return -1;
  }
  // ECMA-35: any intermediate bytes (0x20-0x2F, e.g. charset designations, DECALN) precede one final byte.
  // NUL padding between them is skipped, as xterm.js does.
  let cursor = index + 1;
  while (cursor < input.length) {
    const code = input.charCodeAt(cursor);
    if (code !== 0x00 && (code < 0x20 || code > 0x2f)) break;
    cursor += 1;
  }
  if (cursor >= input.length) return -1;
  // After intermediates, a control or ESC is not a final byte; end before it so it is still processed.
  const final = input.charCodeAt(cursor);
  if (cursor > index + 1 && (final < 0x30 || final > 0x7e)) return cursor - index;
  if (final >= 0xd800 && final <= 0xdbff) {
    if (cursor + 1 >= input.length) return -1;
    const low = input.charCodeAt(cursor + 1);
    if (low >= 0xdc00 && low <= 0xdfff) return cursor - index + 2;
  }
  return cursor - index + 1;
}

const penTransitions = new Map<string, string>();

// Colon color sub-parameters carry an optional color-space id absent from the semicolon form.
function csiParams(params: string): Array<number> {
  const numbers: Array<number> = [];
  // After a semicolon-form 38/48/58 the next part is its mode, then that many
  // colour values; tracking them keeps a value from being read as a code.
  let pending: "code" | "mode" | number = "code";
  for (const part of params.split(";")) {
    const sub = part.split(":").map(Number);
    const head = sub[0]!;
    if (typeof pending === "number") {
      numbers.push(head);
      pending = pending > 1 ? pending - 1 : "code";
      continue;
    }
    if (pending === "mode") {
      pending = "code";
      if (sub.length === 1) {
        numbers.push(head);
        if (head === 5 || head === 2) pending = head === 5 ? 1 : 3;
        continue;
      }
      // xterm also takes the mode's fields after colons (`38;2:255:0:0`).
      if (head === 2 && sub.length >= 5) sub.splice(1, 1);
      numbers.push(...sub.slice(0, head === 5 ? 2 : head === 2 ? 4 : 1));
      continue;
    }
    if (sub.length === 1) {
      numbers.push(head);
      if (head === 38 || head === 48 || head === 58) pending = "mode";
      continue;
    }
    if (head !== 38 && head !== 48 && head !== 58) {
      // Other sub-parameters pick a style variant (`4:3` curly underline); keep
      // only the head, except that `4:0` turns underline off.
      numbers.push(head === 4 && sub[1] === 0 ? 24 : head);
      continue;
    }
    if (sub[1] === 2 && sub.length >= 6) sub.splice(2, 1);
    // The group is one parameter, so fields past its mode's length must not
    // leak out as SGR codes of their own. Indexed colour has no colour-space id.
    numbers.push(...sub.slice(0, sub[1] === 5 ? 3 : sub[1] === 2 ? 5 : 2));
  }
  return numbers;
}

// Both renderers address columns the same way. Each bounds the result to its own screen.
function cursorColumn(command: string, col: number, distance: number, second?: number) {
  switch (command) {
    case "C":
    case "a":
      return col + distance;
    case "D":
      return col - distance;
    case "G":
    case "`":
      return distance - 1;
    case "H":
    case "f":
      return (second || 1) - 1;
    case "I":
      return (Math.floor(col / TAB_WIDTH) + distance) * TAB_WIDTH;
    case "Z":
      return Math.max(0, (Math.ceil(col / TAB_WIDTH) - distance) * TAB_WIDTH);
  }
}

// Consecutive deletes leave the cursor in place. Shift the suffix only once.
function deleteRun(text: string, end: number, count: number) {
  while (end < text.length) {
    CSI.lastIndex = end;
    const next = CSI.exec(text);
    if (!next || next[2] || next[3] !== "P") break;
    const params = next[1]!.replaceAll("\0", "");
    if (!/^[\d;]*$/u.test(params)) break;
    count += Number(params.split(";", 1)[0]) || 1;
    end = CSI.lastIndex;
  }
  return { end, count };
}

class Terminal {
  settledHead: string;
  settledTail: string;
  lines: Array<Line>;
  row: number;
  col: number;
  pen: string;
  saved: { row: number; col: number; pen?: string } | null;
  /** Output was discarded on purpose (scrollback cleared or window over budget). */
  dropped = false;
  readonly maxChars: number;
  /** Lines created during this feed, which it may extend in place. */
  private readonly owned = new WeakSet<Line>();
  /** A run of an owned line and its starting column, where the last overwrite began. */
  private runHint: { line: Line; index: number; col: number } | null = null;

  constructor(screen: TerminalScreen, maxChars: number) {
    this.maxChars = maxChars;
    [this.settledHead, this.settledTail] = screen.settled;
    this.lines = screen.lines.slice();
    this.row = screen.row;
    this.col = screen.col;
    this.pen = screen.pen;
    this.saved = screen.saved;
  }

  write(text: string, insert = false): void {
    let line = this.lines[this.row]!;
    const length = lineWidth(line);
    const width = textWidth(text);
    if (this.col >= length && this.owned.has(line)) {
      // A tab or cursor move past the end leaves blanks; padding in place keeps tabbed rows linear.
      appendToLine(
        line as Array<Run>,
        this.col - length,
        { pen: this.pen, text },
        this.col + width,
      );
    } else if (
      insert ||
      !this.owned.has(line) ||
      !this.overwrite(line as Array<Run>, text, width)
    ) {
      line = writeLine(line, this.col, text, this.pen, width, insert);
      this.owned.add(line);
    }
    if (!insert) this.col += width;
    this.lines[this.row] = this.bound(line);
  }

  /** Writes the fields of a printable span from `index` on; returns how many fields it passed. */
  private writeFields(fields: ReadonlyArray<string>, index: number): number {
    const line = this.lines[this.row]!;
    const plan: Array<TabField> = [];
    // What the fields can cross: a trim moves the cursor back, so a tab may then skip more.
    let reach = 0;
    if (this.owned.has(line) && this.col < lineWidth(line)) {
      for (let next = index, tabs = 0; next < fields.length && plan.length < MAX_TAB_FIELDS;) {
        const text = fields[next]!;
        const width = textWidth(text);
        plan.push({ tabs, text, width, index: next });
        reach += width + tabs * TAB_WIDTH;
        tabs = 0;
        do {
          tabs += 1;
          next += 1;
        } while (fields[next] === "");
      }
    }
    const written = plan.length > 1 ? this.overwrite(line as Array<Run>, "", reach, plan) : 0;
    if (written === 0) {
      this.write(fields[index]!);
      return 1;
    }
    this.lines[this.row] = this.bound(line);
    return plan[written - 1]!.index - index + 1;
  }

  /** Keeps a written line within the run and output budgets. */
  private bound(line: Line): Line {
    if (line.length > MAX_LINE_RUNS) {
      // Flatten old runs so later trimming stays cheap.
      const keep = line.length - MAX_LINE_RUNS / 8;
      const plain = line
        .slice(0, keep)
        .map((run) => run.text)
        .join("");
      const columns = lineWidth(line);
      const units = lineLength(line);
      line = [{ pen: "", text: plain }, ...line.slice(keep)];
      lineWidths.set(line, columns);
      lineLengths.set(line, units);
      this.owned.add(line);
    }
    // The output budget is UTF-16 units; cursor positions are terminal columns.
    const current = lineLength(line);
    if (current > this.maxChars) {
      this.trimmed(trimLineStart(line as Array<Run>, current - this.maxChars));
    }
    return line;
  }

  /** Moves the cursors on this row back by the columns trimmed from its start. */
  private trimmed(removed: number): void {
    this.runHint = null;
    this.dropped = true;
    this.col = Math.max(0, this.col - removed);
    if (this.saved !== null && this.saved.row === this.row) {
      this.saved = { ...this.saved, col: Math.max(0, this.saved.col - removed) };
    }
  }

  /**
   * Overwrites an owned line in place, replacing only the runs the text covers, so a redraw that
   * changes colour every cell stays linear. Matches `writeLine` run for run on merged lines.
   * With `fields` it writes those instead of `text`, exactly as one write per field would, with
   * `width` the most columns they can cross. Returns the writes it stood for.
   */
  private overwrite(
    runs: Array<Run>,
    text: string,
    width: number,
    fields?: ReadonlyArray<TabField>,
  ): number {
    // A flatten can leave its plain run unmerged with the next; only `writeLine` re-merges that.
    if (runs.length > 1 && runs[0]!.pen === runs[1]!.pen) return 0;
    const col = this.col;
    let index = 0;
    let start = 0;
    if (this.runHint?.line === runs && this.runHint.col <= col) {
      ({ index, col: start } = this.runHint);
    }
    let end = start + runWidth(runs[index]!);
    while (end <= col) {
      index += 1;
      start = end;
      end += runWidth(runs[index]!);
    }
    // Later runs starting with a zero-width character carry marks for a base this write may replace.
    let last = index + 1;
    while (last < runs.length) {
      const next = runs[last]!.text;
      if (
        end >= col + width &&
        next !== "" &&
        characterWidth(String.fromCodePoint(next.codePointAt(0)!)) > 0
      )
        break;
      end += runWidth(runs[last]!);
      last += 1;
    }
    const covered = runs.slice(index, last);
    let from = Math.max(0, index - 1);
    const to = Math.min(runs.length, last + 1);
    const length = lineWidth(runs);
    let columns = Math.max(length, col + width);
    let hint: typeof this.runHint = {
      line: runs,
      index: from,
      col: index > 0 ? start - runWidth(runs[from]!) : 0,
    };
    const replacement: Array<Run> = index > 0 ? [runs[index - 1]!] : [];
    const kept = sliceLine(covered, 0, col - start, true);
    for (const run of kept) pushRun(replacement, run);
    let written = 1;
    if (fields === undefined) {
      pushRun(replacement, { pen: this.pen, text });
      for (const run of sliceLine(covered, col + width - start, end - start, false)) {
        pushRun(replacement, run);
      }
    } else {
      const old = sliceLine(covered, col - start, end - start, false);
      const cursor = new CellCursor(old);
      // The line's length after each field, as that field's own write would leave it.
      let total = lineLength(runs) - lineLength(covered) + lineLength(kept) + lineLength(old);
      let tail: number | undefined;
      let at = col;
      columns = length;
      for (written = 0; written < fields.length;) {
        const field = fields[written]!;
        let stop = at;
        for (let tab = 0; tab < field.tabs; tab += 1) {
          stop = Math.min(MAX_COLUMN, (Math.floor(stop / TAB_WIDTH) + 1) * TAB_WIDTH);
        }
        // Past the column cap a tab moves back, which one forward pass cannot follow.
        if (stop < at) break;
        const blank = cursor.advance(stop - at, replacement);
        if (blank > 0) pushRun(replacement, { pen: "", text: " ".repeat(blank) });
        cursor.advance(field.width);
        pushRun(replacement, { pen: this.pen, text: field.text });
        total += blank + field.text.length;
        written += 1;
        at = stop + field.width;
        columns = Math.max(columns, at);
        // Flattening restyles runs after the write that crosses its limit, so the pass ends there.
        const [more, pen] = cursor.restRuns(replacement.at(-1)!.pen);
        const after = last < runs.length && runs[last]!.pen !== pen ? 1 : 0;
        if (runs.length - (to - from) + replacement.length + more + after > MAX_LINE_RUNS) break;
        const units = total - cursor.removed;
        if (units <= this.maxChars) continue;
        // That write's trim cuts the line's start, which is all behind the cursor by now, and
        // moves the cursor back, and with it every later tab stop.
        if (from > 0) replacement.unshift(...runs.slice(0, from));
        from = 0;
        if (tail === undefined) {
          tail = 0;
          for (let i = last; i < runs.length; i += 1) tail += runs[i]!.text.length;
        }
        const front = units - cursor.left - tail;
        lineWidths.set(replacement, at);
        lineLengths.set(replacement, front);
        const removed = trimLineStart(replacement, units - this.maxChars, true);
        if (removed < 0) break;
        total -= front - lineLength(replacement);
        columns -= removed;
        this.col = at;
        this.trimmed(removed);
        at = this.col;
        hint = null;
      }
      cursor.rest(replacement);
      this.col = at;
      width = at - col;
    }
    if (last < runs.length) pushRun(replacement, runs[last]!);
    if (hint !== null) {
      // Widths are known in total; measure all but the longest run so a big merged run is not rescanned.
      let longest = 0;
      for (let i = 1; i < replacement.length; i += 1) {
        if (replacement[i]!.text.length > replacement[longest]!.text.length) longest = i;
      }
      let rest =
        (index > 0 ? runWidth(runs[index - 1]!) : 0) +
        (col - start) +
        width +
        Math.max(0, end - col - width) +
        (last < runs.length ? runWidth(runs[last]!) : 0);
      for (let i = 0; i < replacement.length; i += 1) {
        if (i !== longest) rest -= runWidth(replacement[i]!);
      }
      runWidths.set(replacement[longest]!, rest);
    }
    let units = lineLength(runs);
    for (let i = from; i < to; i += 1) units -= runs[i]!.text.length;
    for (const run of replacement) units += run.text.length;
    this.runHint = hint;
    runs.splice(from, to - from, ...replacement);
    lineWidths.set(runs, columns);
    lineLengths.set(runs, units);
    return written;
  }

  newline(): void {
    this.row += 1;
    this.col = 0;
    if (this.row === this.lines.length) this.lines.push([]);
    while (this.lines.length > LIVE_LINES) this.scrollOut();
  }

  scrollOut(): number {
    const line = this.lines.shift()!;
    this.settle(serializeLine(line));
    this.row -= 1;
    if (this.saved !== null) this.saved = { ...this.saved, row: Math.max(0, this.saved.row - 1) };
    return lineLength(line);
  }

  /** Scrolls rows above the cursor out until the window fits the budget; returns its length. */
  scrollOutOverBudget(): number {
    let chars = this.lines.reduce((total, line) => total + lineLength(line), 0);
    while (chars > this.maxChars && this.row > 0) chars -= this.scrollOut();
    return chars;
  }

  settle(text: string): void {
    this.settledTail += `${text}\n`;
    if (this.settledHead.length + this.settledTail.length > 2 * this.maxChars) {
      [this.settledHead, this.settledTail = ""] = terminalOutputTailParts(
        [this.settledHead, this.settledTail],
        this.maxChars,
      ).parts;
      this.dropped = true;
    }
  }

  moveTo(row: number, col: number): void {
    this.row = Math.max(0, Math.min(LIVE_LINES - 1, row));
    while (this.lines.length <= this.row) this.lines.push([]);
    // A huge column (ESC[999999999C) would otherwise pad a line past any string limit.
    this.col = Math.max(0, Math.min(MAX_COLUMN, col));
  }

  /** A restore with nothing saved goes to the terminal's initial cursor: home, default pen. */
  restoreInitialCursor(): void {
    // Rows below the cursor can't scroll out, so trim first or the newest rows pay for the budget.
    if (this.row > 0) this.scrollOutOverBudget();
    this.moveTo(0, 0);
    this.pen = "";
  }

  csi(params: string, final: string): void {
    if (!/^[\d;:]*$/u.test(params) || (final !== "m" && params.includes(":"))) return;
    if (final === "m") {
      const key = `${this.pen}|${params}`;
      let pen = penTransitions.get(key);
      if (pen === undefined) {
        const attributes = parsePen(this.pen);
        applySgr(attributes, params === "" ? [] : csiParams(params));
        pen = formatPen(attributes);
        if (penTransitions.size >= 512) penTransitions.clear();
        penTransitions.set(key, pen);
      }
      this.pen = pen;
      return;
    }
    const numbers = params === "" ? [] : csiParams(params);
    const count = Math.max(1, numbers[0] || 1);
    const column = cursorColumn(final, this.col, count, numbers[1]);
    if (column !== undefined) {
      const row = final === "H" || final === "f" ? count - 1 : this.row;
      return this.moveTo(row, column);
    }
    switch (final) {
      case "@":
        if (this.col < lineWidth(this.lines[this.row]!))
          this.write(" ".repeat(Math.min(count, this.maxChars)), true);
        return;
      case "A":
        return this.moveTo(this.row - count, this.col);
      case "B":
      case "e":
        return this.moveTo(this.row + count, this.col);
      case "E":
        return this.moveTo(this.row + count, 0);
      case "F":
        return this.moveTo(this.row - count, 0);
      case "d":
        return this.moveTo(count - 1, this.col);
      case "b": {
        // REP repeats the cell left of the cursor (two columns for a wide glyph). A cell may hold many
        // combining marks, so the copies are capped at about maxChars UTF-16 units, like ICH.
        const cell = (start: number) =>
          sliceLine(this.lines[this.row]!, Math.max(0, start), this.col, false)
            .map((run) => run.text)
            .join("");
        const wide = cell(this.col - 2);
        const character = wide !== "" && characterWidth(wide) === 2 ? wide : cell(this.col - 1);
        const copies = Math.min(count, Math.ceil(this.maxChars / character.length));
        if (character !== "") this.write(character.repeat(copies));
        return;
      }
      case "X": {
        const line = this.lines[this.row]!;
        const width = Math.min(count, lineWidth(line) - this.col);
        if (width > 0)
          this.lines[this.row] = writeLine(line, this.col, " ".repeat(width), "", width, false);
        return;
      }
      case "K":
        this.lines[this.row] = eraseLine(this.lines[this.row]!, this.col, numbers[0] ?? 0);
        return;
      case "M": {
        // Rows below move up and blank rows refill the bottom, keeping the window's height.
        const deleted = this.lines.splice(this.row, count).length;
        this.lines.push(...Array.from({ length: deleted }, () => []));
        this.col = 0;
        return;
      }
      case "J": {
        const mode = numbers[0] ?? 0;
        if (mode === 0) {
          this.lines[this.row] = eraseLine(this.lines[this.row]!, this.col, 0);
          this.lines.length = this.row + 1;
        } else if (mode === 1) {
          for (let row = 0; row < this.row; row += 1) this.lines[row] = [];
          this.lines[this.row] = eraseLine(this.lines[this.row]!, this.col, 1);
        } else if (mode === 3) {
          if (this.settledHead !== "" || this.settledTail !== "") this.dropped = true;
          this.settledHead = "";
          this.settledTail = "";
        } else if (mode === 2) {
          this.lines = [[]];
          this.row = 0;
          this.col = 0;
        }
        return;
      }
      case "S":
      case "T": {
        // Only the single-parameter forms scroll; a five-parameter CSI T is mouse tracking.
        if (numbers.length > 1) return;
        const rows = Math.min(count, LIVE_LINES);
        if (final === "S") this.lines.splice(0, rows);
        else {
          this.lines.unshift(...Array.from({ length: rows }, () => []));
          this.lines.length = Math.min(this.lines.length, LIVE_LINES);
        }
        // Blanks below the cursor need not materialize. Neither scroll moves the cursor or
        // appends the displaced rows to scrollback.
        while (this.lines.length > this.row + 1 && this.lines.at(-1)!.length === 0)
          this.lines.pop();
        this.moveTo(this.row, this.col);
        return;
      }
      case "L":
        // Lines pushed past the live window fall off, as they do below a screen's bottom.
        this.lines.splice(
          this.row,
          0,
          ...Array.from({ length: Math.min(count, LIVE_LINES) }, () => []),
        );
        this.lines.length = Math.min(this.lines.length, LIVE_LINES);
        this.col = 0;
        return;
      case "s":
        this.saved = { row: this.row, col: this.col };
        return;
      case "u":
        if (this.saved !== null) this.moveTo(this.saved.row, this.saved.col);
        else this.restoreInitialCursor();
        return;
      default:
    }
  }

  escape(sequence: string): void {
    if (sequence[1] === "[") {
      this.csi(sequence.slice(2, -1), sequence.at(-1)!);
    } else if (sequence === `${ESC}c`) {
      // RIS clears like `clear` (ESC[3J ESC[2J) and also resets the pen and saved cursor.
      this.csi("3", "J");
      this.csi("2", "J");
      this.pen = "";
      this.saved = null;
    } else if (sequence === `${ESC}7`) {
      this.saved = { row: this.row, col: this.col, pen: this.pen };
    } else if (sequence === `${ESC}8`) {
      if (this.saved !== null) {
        this.moveTo(this.saved.row, this.saved.col);
        if (this.saved.pen !== undefined) this.pen = this.saved.pen;
      } else this.restoreInitialCursor();
    } else if (sequence === `${ESC}M`) {
      if (this.row > 0) {
        this.moveTo(this.row - 1, this.col);
      } else {
        // At the top edge, reverse index scrolls the live rows down and keeps the cursor; the
        // bottom row falls off when the window is full or it is blank, so the height holds.
        this.lines.unshift([]);
        if (this.lines.length > LIVE_LINES || this.lines.at(-1)?.length === 0) this.lines.pop();
      }
    } else if (sequence === `${ESC}E`) {
      this.newline();
    } else if (sequence === `${ESC}D`) {
      // IND is a line feed that keeps the column.
      const col = this.col;
      this.newline();
      this.col = col;
    }
  }

  private control(code: number): boolean {
    if (code === 0x0a || code === 0x0b || code === 0x0c) this.newline();
    else if (code === 0x0d) this.col = 0;
    else if (code === 0x08) this.col = Math.max(0, this.col - 1);
    else if (code === 0x09) this.csi("", "I");
    else return code === 0x07 || code === 0x00; // BEL and NUL padding have no screen effect.
    return true;
  }

  /** Writes text whose only controls are tabs. */
  private writeTabbed(text: string): void {
    const fields = text.split("\t");
    for (let i = 0; i < fields.length; i += 1) {
      if (i > 0) this.control(0x09);
      if (fields[i]) i += this.writeFields(fields, i) - 1;
    }
  }

  private feedPlainLines(input: string): boolean {
    const lines = input.split(input.includes("\r") ? /\r?\n/ : "\n", MAX_PLAIN_LINES);
    // Tabs widen a line up to eightfold; one that could pass the budget or the column cap needs
    // the parser's trimming.
    const limit = input.includes("\t")
      ? Math.min(this.maxChars, MAX_COLUMN) / TAB_WIDTH
      : this.maxChars;
    if (lines.length === MAX_PLAIN_LINES || lines.some((line) => line.length > limit)) {
      return false;
    }

    // Only the first line can overwrite existing cells, and only the last leaves the cursor.
    this.writeTabbed(lines[0]!);
    const overflow = Math.max(0, this.lines.length + lines.length - 1 - LIVE_LINES);
    for (const line of this.lines.splice(0, overflow)) this.settle(serializeLine(line));
    const last = lines.length - 1;
    for (let i = 1; i < last; i += 1) {
      const text = expandTabs(lines[i]!);
      if (i < lines.length - LIVE_LINES) this.settle(text);
      else this.lines.push(text === "" ? [] : [{ pen: "", text }]);
    }
    this.lines.push([]);
    this.row = this.lines.length - 1;
    this.col = 0;
    this.writeTabbed(lines[last]!);
    return true;
  }

  /** Applies `input`; returns the unfinished escape left at its end. */
  feed(input: string): string {
    if (
      this.pen === "" &&
      this.saved === null &&
      this.row === this.lines.length - 1 &&
      input.includes("\n") &&
      // CR before LF is redundant. Leave lone CR and a pending high surrogate to the parser.
      !/[^\t\n\r -~\xa0-\u{10ffff}]|\r(?!\n)|[\ud800-\udbff]$/u.test(input) &&
      this.feedPlainLines(input)
    ) {
      return "";
    }
    let printable = 0;
    const flush = (end: number) => {
      if (end > printable) this.writeTabbed(input.slice(printable, end));
    };
    for (let index = 0; index < input.length; index += 1) {
      const code = input.charCodeAt(index);
      if (code === 0x09 || (code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f))) {
        continue;
      }
      flush(index);
      printable = index + 1;
      const c1 = C1_INTRODUCERS.has(code) ? String.fromCharCode(code - 0x40) : undefined;
      if (code === 0x1b || c1 !== undefined) {
        // A C1 introducer stands in for ESC plus its 7-bit introducer, so parse it as that pair.
        let start = c1 === undefined ? index + 1 : index;
        while (c1 === undefined && this.control(input.charCodeAt(start))) start += 1;
        const length = escapeLength(input, start - 1, c1);
        const end = length === -1 ? -1 : start - 1 + length;
        const rest = input.slice(
          c1 === undefined ? start : start + 1,
          end === -1 ? input.length : end,
        );
        let sequence = ESC + (c1 ?? "") + rest;
        if (sequence[1] === "[") {
          // Apply controls now and leave them out of the CSI, including any pending fragment.
          sequence = sequence.replace(/[\0\u0007\b\t\n\v\f\r]/gu, (control) => {
            this.control(control.charCodeAt(0));
            return "";
          });
        } else if (!STRING_SEQUENCE_INTRODUCERS.has(sequence[1] ?? "")) {
          // Drop NUL padding before the pending limit so split padding cannot expose the final byte.
          sequence = sequence.replaceAll("\0", "");
        }
        if (end === -1) {
          if (sequence.length <= MAX_PENDING_ESCAPE) return sequence;
          // Retain the introducer and possible ST prefix so long string payloads stay hidden until termination.
          if (STRING_SEQUENCE_INTRODUCERS.has(sequence[1]!)) {
            return sequence.slice(0, 2) + (sequence.endsWith(ESC) ? ESC : "");
          }
          return "";
        }
        const deletion = sequence.endsWith("P") && /^\u001b\[([\d;]*)P$/u.exec(sequence);
        if (deletion) {
          const run = deleteRun(input, end, Number(deletion[1]!.split(";", 1)[0]) || 1);
          const line = this.lines[this.row]!;
          const width = lineWidth(line);
          if (this.col < width) {
            const kept = sliceLine(line, 0, this.col);
            for (const part of sliceLine(line, this.col + run.count, width)) pushRun(kept, part);
            this.lines[this.row] = kept;
          }
          printable = run.end;
        } else {
          this.escape(sequence);
          printable = end;
        }
        index = printable - 1;
      } else if (code === 0x85) {
        this.newline(); // NEL is the C1 form of ESC E.
      } else if (code === 0x84 || code === 0x8d) {
        // IND and RI are the C1 forms of ESC D and ESC M.
        this.escape(`${ESC}${code === 0x84 ? "D" : "M"}`);
      } else {
        this.control(code);
      }
    }
    const last = input.charCodeAt(input.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) {
      flush(input.length - 1);
      return input.slice(-1);
    }
    flush(input.length);
    return "";
  }
}

/** The active style at `index` of `text` and where a cut there may safely start. */
function styleAt(text: string, index: number): { readonly start: number; readonly prefix: string } {
  const lineStart = text.lastIndexOf("\n", index - 1) + 1;
  let prefix = "";
  let cursor = lineStart;
  while (cursor < index) {
    const found = text.indexOf(`${ESC}[`, cursor);
    if (found === -1 || found >= index) break;
    const end = text.indexOf("m", found);
    if (end === -1) break;
    if (end >= index) return { start: end + 1, prefix: text.slice(found, end + 1) };
    prefix = text.slice(found, end + 1);
    cursor = end + 1;
  }
  return { start: index, prefix: prefix === sgr("") ? "" : prefix };
}

/** Keeps the last `maxChars`, preferring to start on a fresh line. */
function terminalOutputTail(
  text: string,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  let start = text.length - maxChars;
  if (text[start - 1] === "\n") return { text: text.slice(start), truncated: true };
  const newline = text.indexOf("\n", start);
  // Drop the partial first line unless that would discard most of the tail.
  if (newline !== -1 && newline - start < maxChars / 4) {
    return { text: text.slice(newline + 1), truncated: true };
  }
  // Cutting inside a line: never split an escape, keep the colour in force, and skip
  // detached marks and modifiers, and lone low surrogates.
  const style = styleAt(text, start);
  let prefix = style.prefix;
  start = style.start;
  while (start < text.length) {
    if (text.startsWith(`${ESC}[`, start)) {
      const end = text.indexOf("m", start + 2);
      if (end === -1) break;
      const seq = text.slice(start, end + 1);
      prefix = seq === sgr("") ? "" : seq;
      start = end + 1;
      continue;
    }
    const character = String.fromCodePoint(text.codePointAt(start)!);
    if (!isDetachedTailStart(character, () => previousCharacters(text, start))) break;
    start += character.length;
  }
  return { text: start < text.length ? prefix + text.slice(start) : "", truncated: true };
}

/**
 * terminalOutputTail of the parts' concatenation, kept as parts. V8 copies a concatenated string
 * the first time it is searched or sliced, so a newline cut slices only the part it lands in.
 */
function terminalOutputTailParts(
  parts: readonly [string, ...Array<string>],
  maxChars: number,
): { readonly parts: readonly [string, ...Array<string>]; readonly truncated: boolean } {
  let total = 0;
  for (const part of parts) total += part.length;
  if (total <= maxChars) return { parts, truncated: false };
  const start = total - maxChars;
  let previousEndedWithNewline = false;
  let offset = 0;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]!;
    if (offset + part.length > start) {
      const localStart = start - offset;
      if (
        localStart >= 0 &&
        (localStart === 0 ? previousEndedWithNewline : part[localStart - 1] === "\n")
      ) {
        return { parts: [part.slice(localStart), ...parts.slice(index + 1)], truncated: true };
      }
      const newline = part.indexOf("\n", Math.max(0, localStart));
      if (newline !== -1) {
        if (offset + newline - start >= maxChars / 4) break;
        return { parts: [part.slice(newline + 1), ...parts.slice(index + 1)], truncated: true };
      }
    }
    if (part.length > 0) previousEndedWithNewline = part.endsWith("\n");
    offset += part.length;
  }
  return { parts: [terminalOutputTail(parts.join(""), maxChars).text], truncated: true };
}

export function appendTerminalOutputScreen(
  state: TerminalOutputScreenState,
  chunk: string,
  maxChars: number = TERMINAL_OUTPUT_TAIL_CHARS,
): TerminalOutputScreenState {
  const input = state.pending + chunk;
  if (input.length === 0) return state;
  const terminal = new Terminal(state.screen, maxChars);
  const pending = terminal.feed(input);
  let truncated = state.truncated;
  const windowChars = terminal.scrollOutOverBudget();
  // Lines below a cursor that moved up can't scroll out; they keep only their ends.
  if (windowChars > maxChars) {
    let budget = maxChars;
    for (let row = 0; row <= terminal.row; row += 1) budget -= lineLength(terminal.lines[row]!);
    for (let row = terminal.row + 1; row < terminal.lines.length; row += 1) {
      const line = terminal.lines[row]!;
      const length = lineLength(line);
      const keep = Math.max(0, Math.min(length, budget));
      if (keep < length) {
        truncated = true;
        const runs = line.slice();
        const removed = trimLineStart(runs, length - keep);
        terminal.lines[row] = runs;
        if (terminal.saved !== null && terminal.saved.row === row) {
          terminal.saved = {
            ...terminal.saved,
            col: Math.max(0, terminal.saved.col - removed),
          };
        }
      }
      budget -= lineLength(terminal.lines[row]!);
    }
  }
  if (terminal.dropped) truncated = true;
  const settled = terminalOutputTailParts([terminal.settledHead, terminal.settledTail], maxChars);
  if (settled.truncated) truncated = true;
  if (!truncated) {
    let total = 0;
    for (const part of settled.parts) total += part.length;
    if (terminal.lines.length > 1) total += terminal.lines.length - 1;
    for (const line of terminal.lines) {
      total += serializedLineLength(line);
      if (total > maxChars) {
        truncated = true;
        break;
      }
    }
  }
  return {
    truncated,
    pending,
    screen: {
      settled: [settled.parts[0], settled.parts[1] ?? ""],
      lines: terminal.lines,
      row: terminal.row,
      col: terminal.col,
      pen: terminal.pen,
      saved: terminal.saved,
    },
  };
}

export function formatTerminalOutput(
  state: TerminalOutputScreenState,
  maxChars: number = TERMINAL_OUTPUT_TAIL_CHARS,
): { readonly text: string; readonly truncated: boolean } {
  const window = state.screen.lines.map(serializeLine).join("\n");
  const tail = terminalOutputTailParts(
    state.screen.settled[1] === ""
      ? [state.screen.settled[0], window]
      : [state.screen.settled[0], state.screen.settled[1], window],
    maxChars,
  );
  return {
    text: tail.parts.reduce((text, part) => text + part, ""),
    truncated: state.truncated || tail.truncated,
  };
}

export function appendTerminalOutput(
  state: TerminalOutputState,
  chunk: string,
  maxChars: number = TERMINAL_OUTPUT_TAIL_CHARS,
): TerminalOutputState {
  if (state.pending.length === 0 && chunk.length === 0) return state;
  const next = appendTerminalOutputScreen(state, chunk, maxChars);
  const formatted = formatTerminalOutput(next, maxChars);
  return {
    ...next,
    text: formatted.text,
    truncated: formatted.truncated,
  };
}

/** Rebuilds state from empty, including cursor/style/pending escapes, so later raw chunks fold identically. */
export function terminalOutputResumeText(state: TerminalOutputScreenState): string {
  const { screen } = state;
  const lastRow = screen.lines.length - 1;
  // A full live window can hide retained scrollback from the display tail until the next redraw.
  let replay = screen.settled.join("");
  if (replay !== "" && lastRow < LIVE_LINES - 1) {
    // Scroll the history out with blank rows, then clear them before replaying the live window.
    replay += "\n".repeat(LIVE_LINES - 1) + `${ESC}[2J`;
  }
  replay += screen.lines.map(serializeLine).join("\n");
  const up = (row: number) => lastRow - row;
  const goTo = (row: number, col: number) =>
    (up(row) > 0 ? `${ESC}[${up(row)}A` : "") + `${ESC}[${col + 1}G`;
  let suffix = "";
  let pen = "";
  if (screen.saved !== null) {
    const save = screen.saved.pen === undefined ? `${ESC}[s` : `${ESC}7`;
    if (screen.saved.pen !== undefined && screen.saved.pen !== "") {
      suffix += sgr(screen.saved.pen);
      pen = screen.saved.pen;
    }
    if (screen.saved.row > lastRow) {
      const extra = screen.saved.row - lastRow;
      suffix +=
        "\n".repeat(extra) +
        `${ESC}[${screen.saved.col + 1}G${save}` +
        `${ESC}[${extra}A${ESC}[${lineWidth(screen.lines[lastRow]!) + 2}G${ESC}[J`;
    } else {
      suffix += `${goTo(screen.saved.row, screen.saved.col)}${save}`;
      if (up(screen.saved.row) > 0) suffix += `${ESC}[${up(screen.saved.row)}B`;
    }
  }
  if (
    screen.saved !== null ||
    screen.row < lastRow ||
    screen.col !== lineWidth(screen.lines[screen.row]!)
  ) {
    suffix += goTo(screen.row, screen.col);
  }
  if (screen.pen !== pen) suffix += sgr(screen.pen);
  return replay + suffix + state.pending;
}

export function normalizeTerminalOutput(
  text: string,
  maxChars: number = TERMINAL_OUTPUT_TAIL_CHARS,
): { readonly text: string; readonly truncated: boolean } {
  const state = appendTerminalOutput(EMPTY_TERMINAL_OUTPUT, text, maxChars);
  return { text: state.text, truncated: state.truncated };
}

export interface TerminalSpan {
  readonly text: string;
  readonly style: TerminalSpanStyle | null;
}

export interface TerminalSpanStyle {
  /** CSS colours, already resolved against the palette. */
  readonly color?: string;
  readonly backgroundColor?: string;
  readonly fontWeight?: "600";
  readonly opacity?: number;
  readonly fontStyle?: "italic";
  readonly textDecorationLine?: "underline" | "line-through" | "underline line-through";
}

export const TERMINAL_PALETTES = {
  dark: [
    "#3b4048",
    "#f47067",
    "#57ab5a",
    "#c69026",
    "#539bf5",
    "#b083f0",
    "#39c5cf",
    "#adbac7",
    "#768390",
    "#ff938a",
    "#6bc46d",
    "#daaa3f",
    "#6cb6ff",
    "#dcbdfb",
    "#56d4dd",
    "#cdd9e5",
  ],
  light: [
    "#24292f",
    "#cf222e",
    "#116329",
    "#7d4e00",
    "#0550ae",
    "#8250df",
    "#1b7c83",
    "#6e7781",
    "#57606a",
    "#a40e26",
    "#1a7f37",
    "#633c01",
    "#0969da",
    "#6639ba",
    "#3192aa",
    "#8c959f",
  ],
} as const;

function xtermColor(index: number, palette: ReadonlyArray<string>): string {
  if (index < 16) return palette[index]!;
  if (index >= 232) {
    const level = 8 + (index - 232) * 10;
    return `rgb(${level},${level},${level})`;
  }
  const cube = index - 16;
  const channel = (value: number) => (value === 0 ? 0 : 55 + value * 40);
  return `rgb(${channel(Math.floor(cube / 36))},${channel(Math.floor(cube / 6) % 6)},${channel(cube % 6)})`;
}

function resolveColor(
  code: string,
  base: number,
  palette: ReadonlyArray<string>,
): string | undefined {
  const parts = code.split(";").map(Number);
  const head = parts[0]!;
  if (head === base + 8) {
    if (parts[1] === 5) return xtermColor(parts[2]!, palette);
    return `rgb(${parts[2]},${parts[3]},${parts[4]})`;
  }
  if (head >= base && head <= base + 7) return palette[head - base];
  if (head >= base + 60 && head <= base + 67) return palette[head - base - 52];
  return undefined;
}

type Rgb = readonly [number, number, number];

function parseCssColor(color: string): Rgb | undefined {
  if (color.startsWith("#") && color.length === 7) {
    return [1, 3, 5].map((offset) =>
      Number.parseInt(color.slice(offset, offset + 2), 16),
    ) as unknown as Rgb;
  }
  const match = /^rgb\((\d+),(\d+),(\d+)\)$/u.exec(color);
  return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3])];
}

function luminance([r, g, b]: Rgb): number {
  const channel = (value: number) => {
    const scaled = value / 255;
    return scaled <= 0.03928 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(a: Rgb, b: Rgb): number {
  const [first, second] = [luminance(a), luminance(b)];
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

function spanStyle(pen: string, palette: ReadonlyArray<string>): TerminalSpanStyle | null {
  if (pen === "") return null;
  const attributes = parsePen(pen);
  let color = attributes.fg === "" ? undefined : resolveColor(attributes.fg, 30, palette);
  let backgroundColor = attributes.bg === "" ? undefined : resolveColor(attributes.bg, 40, palette);
  if (attributes.inverse) {
    [color, backgroundColor] = [backgroundColor, color ?? palette[7]];
  }
  // Badges like "PASS" on green assume a terminal's own palette; keep their text readable.
  if (backgroundColor !== undefined) {
    const background = parseCssColor(backgroundColor);
    const foreground = color === undefined ? undefined : parseCssColor(color);
    if (
      background !== undefined &&
      (foreground === undefined || contrastRatio(foreground, background) < 3)
    ) {
      color = luminance(background) > 0.3 ? "#1f2328" : "#ffffff";
    }
  }
  const textDecorationLine = attributes.underline
    ? attributes.strike
      ? "underline line-through"
      : "underline"
    : attributes.strike
      ? "line-through"
      : undefined;
  return {
    ...(color === undefined ? {} : { color }),
    ...(backgroundColor === undefined ? {} : { backgroundColor }),
    ...(attributes.bold ? { fontWeight: "600" } : {}),
    ...(attributes.dim ? { opacity: 0.65 } : {}),
    ...(attributes.italic ? { fontStyle: "italic" } : {}),
    ...(textDecorationLine === undefined ? {} : { textDecorationLine }),
  };
}

/** Caps styled spans at maxSpans, then emits one plain remainder to bound DOM/native nodes. */
export function terminalOutputSpans(
  text: string,
  palette: ReadonlyArray<string>,
  maxSpans = 2_000,
): ReadonlyArray<TerminalSpan> {
  const spans: Array<TerminalSpan> = [];
  const styles = new Map<string, TerminalSpanStyle | null>();
  let pen = "";
  let cursor = 0;
  const push = (end: number) => {
    if (end <= cursor) return;
    let style = styles.get(pen);
    if (style === undefined) {
      style = spanStyle(pen, palette);
      styles.set(pen, style);
    }
    spans.push({ text: text.slice(cursor, end), style });
  };
  while (cursor < text.length) {
    const escape = text.indexOf(`${ESC}[`, cursor);
    if (escape === -1 || spans.length >= maxSpans) break;
    push(escape);
    const end = text.indexOf("m", escape);
    if (end === -1) break;
    const params = text.slice(escape + 2, end);
    pen = params === "0" ? "" : params.replace(/^0;/u, "");
    cursor = end + 1;
  }
  if (cursor < text.length) {
    if (spans.length >= maxSpans) {
      spans.push({ text: terminalOutputPlainText(text.slice(cursor)), style: null });
    } else {
      push(text.length);
    }
  }
  return spans;
}

// Colours and the cursor, erase and mode controls a saved transcript cannot replay, plus
// charset designations (`tput sgr0` emits ESC ( B) and cursor save/restore and keypad modes.
const PLAIN_TEXT_ESCAPES = new RegExp(`${ESC}(?:\\[[0-?]*[ -/]*[@-~]|[ -/]+[0-~]|[78=>])`, "gu");

export function terminalOutputPlainText(text: string): string {
  return text.replace(PLAIN_TEXT_ESCAPES, "");
}

// tqdm redraws a progress bar after a carriage return; JupyterLab shows only what the last
// redraws leave on the line. Walking the frames from the last keeps this linear.
function lastFrame(line: string): string {
  if (!line.includes("\r")) return line;
  const frames = line.split("\r");
  let row = frames.pop()!;
  // A tab can skip over cells left by an earlier frame.
  if (line.includes("\t")) return replaySavedLine(line, "redraw") ?? row;
  let width = textWidth(row);
  // Marks before a line's first glyph survive every later repaint, as in appendTerminalOutput.
  let leadingMarks = "";
  for (const frame of frames.reverse()) {
    leadingMarks = LEADING_MARKS.exec(frame)![0] + leadingMarks;
    const frameWidth = textWidth(frame);
    if (frameWidth <= width) continue;
    row += sliceLine([{ pen: "", text: frame }], width, frameWidth, false)[0]?.text ?? "";
    width = frameWidth;
  }
  return leadingMarks + row;
}

export function terminalOutputCollapseRedraws(text: string): string {
  if (!/\r(?!\n)/.test(text)) return text;
  const normalized = text.replaceAll("\r\n", "\n");
  let result = "";
  let start = 0;
  for (let at = normalized.indexOf("\r"); at !== -1; at = normalized.indexOf("\r", start)) {
    const line = normalized.lastIndexOf("\n", at) + 1;
    const newline = normalized.indexOf("\n", at);
    const end = newline === -1 ? normalized.length : newline;
    result += normalized.slice(start, line) + lastFrame(normalized.slice(line, end));
    start = end;
  }
  return result + normalized.slice(start);
}

const SAVED_STRING_END = /\u001b(?:\0*\\)?|\u009c|[\u0018\u001a]/gu;
const SAVED_OSC_END = /\u001b(?:\0*\\)?|\u009c|[\u0007\u0018\u001a]/gu;
// One CSI I can ask for any number of stops. Bounding what each may open keeps replay linear.
const SAVED_TAB_REACH = 32 * TAB_WIDTH;

function savedStringTerminator(text: string, start: number, osc: boolean) {
  const end = osc ? SAVED_OSC_END : SAVED_STRING_END;
  end.lastIndex = start;
  return end.exec(text);
}

// Removing a title must not let the next character finish a command its ESC canceled.
// With `pastComplete`, that also holds for a command canceled by the complete escapes that
// end the text, which a later strip removes.
export function beforeCanceledEscapes(text: string, pastComplete = false): string {
  let end = text.length;
  let kept = "";
  for (let at = end - 1; at >= 0 && text[at] !== "\n"; at -= 1) {
    if (text[at] !== ESC && text[at] !== "\u009b") continue;
    const raw = text.slice(at, end);
    const command =
      text[at] === "\u009b" ? ESC + "[" + raw.slice(1) : raw.replace(/^\u001b\0+/u, ESC);
    const size = escapeLength(command, 0);
    if (size !== -1) {
      if (!pastComplete || size !== command.length) break;
      kept = raw + kept;
    }
    end = at;
  }
  return text.slice(0, end) + kept;
}

export function stripSavedOsc(text: string): string {
  const start = /\u001b\0*[\]PX^_]|[\u0090\u0098\u009d-\u009f]/gu;
  let result = "";
  let cursor = 0;
  let interrupted: { from: number; at: number } | undefined;
  for (let match = start.exec(text); match; match = start.exec(text)) {
    const osc = match[0].endsWith("]") || match[0] === "\u009d";
    const terminator = savedStringTerminator(text, start.lastIndex, osc);
    if (!terminator) break;
    const from: number = interrupted?.at === match.index ? interrupted.from : match.index;
    // If an OSC interrupts a string, removing it must not leave the first string open.
    if (terminator[0] === ESC) {
      interrupted = { from, at: terminator.index };
      start.lastIndex = terminator.index;
      continue;
    }
    interrupted = undefined;
    start.lastIndex = terminator.index + terminator[0].length;
    if (!osc) continue;
    result += beforeCanceledEscapes(text.slice(cursor, from));
    cursor = start.lastIndex;
  }
  return result + text.slice(cursor);
}

/** Replays saved horizontal edits in original columns, without a terminal scrollback limit.
 * Undefined when erases would revisit too many columns, so hostile input stays linear. */
export function terminalOutputReplayLineEdits(line: string): string | undefined {
  // Erasing the columns a forward tab skipped can exhaust the budget. The erases still apply
  // without the tabs, and giving up on them would bring erased text back.
  return replaySavedLine(line, "edits") ?? replaySavedLine(line, "edits", false);
}

function replaySavedLine(
  line: string,
  mode: "edits" | "redraw",
  forwardTabs = true,
): string | undefined {
  const replayEdits = mode === "edits";
  let columnLimit = line.length + (line.split("\t").length - 1) * (TAB_WIDTH - 1);
  // Zero is blank, one continues a wide glyph, and other values encode code points.
  let columns = new Uint32Array(0);
  const prefixes = new Map<number, string>();
  const suffixes = new Map<number, string>();
  let base: number | undefined;
  let wrotePrefix = false;
  let length = 0;
  let col = 0;
  let savedCol: number | undefined;
  // Columns in the cleared prefix are blank except for the span written since the erase.
  let clearedPrefix = 0;
  let dirtyStart = Infinity;
  let dirtyEnd = 0;
  let plainParts: string[] | undefined = replayEdits ? [] : undefined;
  let plainStart = 0;
  let eraseBudget = 4 * columnLimit;
  let deleteBudget = 4 * columnLimit;
  // A short REP sequence can draw a full-width rule. Bound expansion including combining marks.
  let repeatBudget = Math.max(256, 4 * line.length);

  const skipControl = (start: number, end: number) => {
    if (start > plainStart) plainParts?.push(line.slice(plainStart, start));
    plainStart = end;
  };

  const moveTo = (next: number) => {
    base = undefined;
    wrotePrefix = false;
    col = next;
  };

  const restoreColumn = () => {
    if (savedCol === undefined) return;
    if (savedCol !== col) plainParts = undefined;
    moveTo(savedCol);
  };

  const clearBoundary = (at: number) => {
    if (columns[at] !== 1) return;
    suffixes.delete(at - 1);
    columns[at - 1] = 0;
    columns[at] = 0;
  };

  const clearRange = (start: number, end: number, keepLeadingMarks = false): boolean => {
    if (start >= end) return true;
    eraseBudget -= end - start;
    if (eraseBudget < 0) return false;
    columns.fill(0, start, end);
    if (prefixes.size > 0 || suffixes.size > 0) {
      for (let at = start; at < end; at += 1) {
        if (at !== 0 || !keepLeadingMarks) prefixes.delete(at);
        suffixes.delete(at);
      }
    }
    return true;
  };

  const erase = (mode: number): boolean => {
    plainParts = undefined;
    if (mode !== 0) base = undefined;
    wrotePrefix = false;
    if (mode === 2) {
      eraseBudget -= length;
      if (eraseBudget < 0) return false;
      columns.fill(0, 0, length);
      length = 0;
      clearedPrefix = 0;
      dirtyStart = Infinity;
      dirtyEnd = 0;
      prefixes.clear();
      suffixes.clear();
      return true;
    }
    const boundary = Math.min(length, mode === 0 ? col : col + 1);
    if (mode === 0) {
      prefixes.delete(length);
      clearBoundary(boundary);
      if (!clearRange(boundary, length)) return false;
      length = boundary;
      clearedPrefix = Math.min(clearedPrefix, boundary);
      dirtyEnd = Math.min(dirtyEnd, boundary);
    } else {
      clearBoundary(boundary);
      if (!clearRange(dirtyStart, Math.min(dirtyEnd, boundary))) return false;
      if (!clearRange(clearedPrefix, boundary)) return false;
      clearedPrefix = Math.max(clearedPrefix, boundary);
      dirtyStart = Math.max(dirtyStart, boundary);
    }
    if (dirtyStart >= dirtyEnd) {
      dirtyStart = Infinity;
      dirtyEnd = 0;
    }
    return true;
  };

  for (let index = 0; index < line.length;) {
    const point = line.codePointAt(index)!;
    if (point === 0x1b || (point >= 0x80 && point <= 0x9f)) {
      const start = index;
      CSI.lastIndex = index;
      const csi = CSI.exec(line);
      if (csi) {
        index = CSI.lastIndex;
        skipControl(start, index);
        if (!replayEdits) continue;
        const [, rawParams, intermediates, command] = csi;
        const params = rawParams!.replaceAll("\0", "");
        if (intermediates || !/^[\d;]*$/u.test(params)) continue;
        const [first, second] = params.split(";", 2).map(Number);
        const distance = first || 1;
        if (command === "K" && (first === 0 || first === 1 || first === 2)) {
          if (!erase(first)) return undefined;
        } else if (command === "J" && first === 0 && second === undefined && col < length) {
          const marks = prefixes.get(col);
          if (marks && col > 0 && columns[col] !== 1) {
            const previous = col - (columns[col - 1] === 1 ? 2 : 1);
            suffixes.set(previous, (suffixes.get(previous) ?? "") + marks);
          }
          if (!erase(0)) return undefined;
        } else if (command === "b") {
          const width = columns[col - 1] === 1 ? 2 : 1;
          const at = col - width;
          // As in live output, an erased cell or a cursor splitting a wide glyph repeats a space.
          const split = columns[col] === 1;
          if (at < 0 || at >= length) continue;
          const cell = columns[at] ?? 0;
          const repeated = split || cell === 0 ? 0x20 : cell - 2;
          plainParts = undefined;
          const marks = split ? undefined : suffixes.get(at);
          const cost = width + (marks?.length ?? 0);
          const copies = Math.min(distance, Math.floor(repeatBudget / cost));
          repeatBudget -= copies * cost;
          eraseBudget += copies * width;
          for (let i = 0; i < copies; i++) write(repeated, marks);
        } else if (command === "X" && col < length) {
          plainParts = undefined;
          const end = Math.min(length, col + distance);
          clearBoundary(col);
          clearBoundary(end);
          if (!clearRange(col, end, true)) return undefined;
        } else if (command === "@" && col < length) {
          plainParts = undefined;
          eraseBudget -= length - col + distance + prefixes.size + suffixes.size;
          if (eraseBudget < 0) return undefined;
          clearBoundary(col);
          const end = length + distance;
          if (end > columns.length) {
            const grown = new Uint32Array(Math.max(end, columns.length * 2));
            grown.set(columns);
            columns = grown;
          }
          columns.copyWithin(col + distance, col, length);
          columns.fill(0, col, col + distance);
          // Marks written at the cursor stay with the glyph before it.
          const shift = (marks: Map<number, string>, from: number) => {
            const moved = [...marks].filter(([at]) => at >= from);
            for (const [at] of moved) marks.delete(at);
            for (const [at, text] of moved) marks.set(at + distance, text);
          };
          shift(prefixes, col + 1);
          shift(suffixes, col);
          length = end;
          base = undefined;
          wrotePrefix = false;
          if (col < clearedPrefix) {
            clearedPrefix = col;
            dirtyEnd = Math.min(dirtyEnd, col);
            if (dirtyStart >= dirtyEnd) {
              dirtyStart = Infinity;
              dirtyEnd = 0;
            }
          }
        } else if (command === "P" && col < length) {
          plainParts = undefined;
          const run = deleteRun(line, index, distance);
          index = run.end;
          const removed = Math.min(length - col, run.count);
          // Deletes have their own budget and are skipped past it, as before CSI P was replayed,
          // so a long run of them cannot exhaust the budget later erases need.
          const cost = length - col + prefixes.size + suffixes.size;
          if (cost > deleteBudget) continue;
          deleteBudget -= cost;
          const delEnd = col + removed;
          const splitStart = columns[col] === 1;
          clearBoundary(col);
          clearBoundary(delEnd);
          const limit = Math.min(length, columns.length);
          if (col < limit) {
            columns.copyWithin(col, Math.min(delEnd, limit), limit);
            columns.fill(0, Math.max(col, limit - removed), limit);
          }
          // Marks written at the cursor stay with the surviving glyph before it.
          const shiftDeleted = (marks: Map<number, string>, from: number, keepFrom: number) => {
            const affected = [...marks].filter(([at]) => at >= from);
            for (const [at] of affected) marks.delete(at);
            for (const [at, text] of affected) {
              if (at >= keepFrom) marks.set(at - removed, text);
            }
          };
          shiftDeleted(prefixes, col === 0 || splitStart ? col : col + 1, delEnd + 1);
          shiftDeleted(suffixes, col, delEnd);
          length -= removed;
          base = undefined;
          wrotePrefix = false;
          if (col < clearedPrefix) {
            clearedPrefix = col;
            dirtyEnd = Math.min(dirtyEnd, col);
            if (dirtyStart >= dirtyEnd) {
              dirtyStart = Infinity;
              dirtyEnd = 0;
            }
          }
        } else if (command === "s") savedCol = col;
        else if (command === "u") restoreColumn();
        else if (command === "E" || command === "F") moveTo(0);
        else {
          const target = cursorColumn(command!, col, distance, second);
          if (target === undefined) continue;
          if (command === "I") {
            if (!forwardTabs) continue;
            const next = Math.min(target, Math.max(length, columnLimit, col + SAVED_TAB_REACH));
            // Count skipped columns like literal tabs for later moves and erases.
            const skipped = Math.min(next - col, SAVED_TAB_REACH);
            columnLimit += skipped;
            eraseBudget += 4 * skipped;
            plainParts = undefined;
            moveTo(next);
          } else {
            if (command === "Z" && target === col) continue;
            if (command !== "H" && command !== "f") plainParts = undefined;
            moveTo(Math.max(0, Math.min(Math.max(length, col, columnLimit), target)));
          }
        }
        continue;
      }
      const esc = point === 0x1b;
      let introducerIndex = index + 1;
      while (esc && line[introducerIndex] === "\0") introducerIndex += 1;
      const introducer = line[introducerIndex] ?? "";
      const osc = point === 0x9d || (esc && introducer === "]");
      if (
        osc ||
        point === 0x90 ||
        point === 0x98 ||
        point === 0x9e ||
        point === 0x9f ||
        (esc && STRING_SEQUENCE_INTRODUCERS.has(introducer))
      ) {
        const terminator = savedStringTerminator(line, esc ? introducerIndex + 1 : index + 1, osc);
        // A bare ESC interrupts the string and begins the next command.
        index = terminator
          ? terminator.index + (terminator[0] === ESC ? 0 : terminator[0].length)
          : line.length;
      } else if (esc) {
        if (replayEdits && introducer === "7") savedCol = col;
        else if (replayEdits && introducer === "8") restoreColumn();
        const escapeStart = introducerIndex - 1;
        const size = escapeLength(line, escapeStart);
        index = size === -1 ? line.length : escapeStart + size;
      } else index += 1;
      skipControl(start, index);
      continue;
    }
    index += point > 0xffff ? 2 : 1;
    if (point === 0x09) {
      moveTo(col + TAB_WIDTH - (col % TAB_WIDTH));
      continue;
    }
    if (point < 0x20) {
      base = undefined;
      wrotePrefix = false;
      if (point === 0x0d) col = 0;
      else if (point === 0x08) {
        plainParts = undefined;
        col = Math.max(0, col - 1);
      }
      continue;
    }
    if (point !== 0x7f) write(point);
  }

  function write(point: number, marks?: string) {
    const character = String.fromCodePoint(point);
    const width = characterWidth(character);
    if (col < clearedPrefix) {
      dirtyStart = Math.min(dirtyStart, col);
      dirtyEnd = Math.max(dirtyEnd, Math.min(clearedPrefix, col + Math.max(1, width)));
    }
    if (width === 0) {
      if (base === undefined) {
        prefixes.set(col, (prefixes.get(col) ?? "") + character);
        wrotePrefix = true;
        length = Math.max(length, col);
      } else suffixes.set(base, (suffixes.get(base) ?? "") + character);
      return;
    }
    const end = col + width;
    if (end > columns.length) {
      const grown = new Uint32Array(Math.max(end, columns.length * 2, 32));
      grown.set(columns);
      columns = grown;
    }
    clearBoundary(col);
    if (columns[end] === 1) columns[end] = 0;
    // Marks before the first cell survive a redraw, just as they do in writeLine.
    if (col !== 0 && !wrotePrefix) prefixes.delete(col);
    if (marks) suffixes.set(col, marks);
    else suffixes.delete(col);
    columns[col] = point + 2;
    if (width === 2) {
      columns[col + 1] = 1;
      prefixes.delete(col + 1);
      suffixes.delete(col + 1);
    }
    base = col;
    wrotePrefix = false;
    col = end;
    length = Math.max(length, end);
  }

  // An apparent edit inside a control string does not activate horizontal replay.
  if (plainParts) {
    plainParts.push(line.slice(plainStart));
    return plainParts.join("");
  }

  const parts: string[] = [];
  let text = "";
  for (let at = 0; at < length; at += 1) {
    const cell = columns[at] ?? 0;
    text +=
      (prefixes.get(at) ?? "") +
      (cell === 0 ? " " : cell === 1 ? "" : String.fromCodePoint(cell - 2)) +
      (suffixes.get(at) ?? "");
    if (text.length >= 4096) {
      parts.push(text);
      text = "";
    }
  }
  parts.push(text, prefixes.get(length) ?? "");
  return parts.join("");
}
