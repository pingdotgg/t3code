/** Command output as chat shows it: colours, and lines that redraw in place. Like other agent
 * clients, this is not a terminal: escapes that move between rows or address the screen are dropped. */

export const TERMINAL_OUTPUT_TAIL_CHARS = 64 * 1024;

export interface TerminalOutputState {
  /** Text whose only escapes are colours and styles (SGR). */
  readonly text: string;
  /** The cursor's place in the last line, if it was redrawn, and any unfinished escape. */
  readonly pending: string;
  /** Earlier output was dropped to keep the tail bounded. */
  readonly truncated: boolean;
  /** The style in effect where the last line starts. */
  readonly linePen: Pen;
  /** Logical columns removed from the start of the still-open line. */
  readonly lineOffset?: number | undefined;
}

export const EMPTY_TERMINAL_OUTPUT: TerminalOutputState = {
  text: "",
  pending: "",
  truncated: false,
  linePen: {},
};

const ESC = "\u001b";
const PLAIN_SGR = penSgr({});
const SGR = new RegExp(`${ESC}\\[[\\d;:]*m`, "gu");

// A new line or escape ends a control string (OSC, DCS, SOS, PM, APC) that never terminates, and
// any character outside its grammar ends an escape, so broken output cannot hide what follows.
// At the end of a chunk, a control string keeps only its opener and an overlong escape is dropped.
const CONTROLS = new RegExp(
  [
    // A complete image may span lines.
    `${ESC}P[^${ESC}]*${ESC}\\\\`,
    `${ESC}[\\]PX^_][^\\u0007${ESC}\\n]*(?:\\u0007|${ESC}\\\\|(?=\\n|${ESC}[^\\\\]))`,
    `(${ESC}[\\]PX^_])[^\\u0007${ESC}\\n]*(${ESC}?)$`,
    `${ESC}\\[[ -?]*(?:[@-~]|(?=[^ -~]))`,
    `${ESC}(?:[ -/]+[0-~]|[0-OQ-WYZ\\\\\`-~]|[ -/]*(?=[^ -~]))`,
    `${ESC}\\[?[ -?]{65,}$`,
    "[\\0-\\u0007\\u000b\\u000c\\u000e-\\u001a\\u001c-\\u001f\\u007f]",
  ].join("|"),
  "gu",
);
const KEPT_CONTROL = new RegExp(`^${ESC}\\[(?:[\\d;:]*m|\\d*[CDGK])$`, "u");
const CURSOR_MOVE = new RegExp(`\\r(?!\\n)|\\x08|${ESC}\\[\\d*[CDGK]`, "u");
const LINE_TOKEN = new RegExp(`${ESC}\\[([\\d;:]*)([CDGKm])|[\\r\\b\\t]|[^\\r\\b\\t${ESC}]+`, "gu");
const UNFINISHED_ESCAPE = new RegExp(`(?:${ESC}(?:\\[[ -?]*|[ -/]*|[\\]PX^_]${ESC}?))?$`, "u");
const SAVED_FORWARD_CURSOR = new RegExp(`^${ESC}\\[(\\d+)C`, "u");
/** How far past a line's end a cursor escape can move. */
const MAX_COLUMN = 256;
const TAB_WIDTH = 8;
/** Pending on a redrawn line whose cursor is at its end. Erasing there changes nothing, but keeps
 * later tabs moving the cursor. */
const REDRAWN = `${ESC}[K`;

function simplifyControl(sequence: string, unfinishedString?: string, escape = ""): string {
  if (unfinishedString !== undefined) return unfinishedString + escape;
  if (KEPT_CONTROL.test(sequence)) return sequence;
  return sequence === `${ESC}[J` || sequence === `${ESC}[0J` ? `${ESC}[K` : "";
}

/** Runs one line's cursor moves and erases, so later characters overwrite earlier ones. */
function foldLine(
  raw: string,
  linePen: Pen,
  lineOffset: number,
  maxChars: number,
  initialColumn = 0,
) {
  // Trailing returns may be part of a split CRLF. Only a later write makes them a redraw.
  let end = raw.length;
  while (end > 0 && raw[end - 1] === "\r") end -= 1;
  const trailingReturn = end < raw.length;
  const line = raw.slice(0, end);
  let pen = linePen;
  if (initialColumn === 0 && !CURSOR_MOVE.test(line)) {
    for (const [sequence] of line.matchAll(SGR)) pen = applySgr(pen, sequence);
    return { text: line, cursor: trailingReturn ? "\r" : "", pen, lineOffset };
  }
  let characters: Array<string> = [];
  let styles: Array<string> = [];
  // A later erase-to-end can reveal a redraw that began in the discarded prefix.
  let redraw: Array<string | undefined> = [];
  let redrawStyles: Array<string | undefined> = [];
  let redrawStart = 0;
  let style = penSgr(pen);
  let written = style;
  let column = initialColumn;
  const padTo = (width: number) => {
    if (width > characters.length && width > maxChars) {
      const drop = width - maxChars;
      if (drop >= characters.length) {
        characters.length = styles.length = 0;
      } else {
        characters = characters.slice(drop);
        styles = styles.slice(drop);
      }
      lineOffset += drop;
      column -= drop;
      redrawStart -= drop;
      width = maxChars;
    }
    for (let blank = characters.length; blank < width; blank += 1) {
      characters[blank] = " ";
      styles[blank] = PLAIN_SGR;
    }
  };
  for (const [token, param = "", final] of line.matchAll(LINE_TOKEN)) {
    const count = Math.max(1, Number(param));
    if (final === "m") {
      pen = applySgr(pen, token);
      style = penSgr(pen);
    } else if (final === "K") {
      if (param === "1") {
        characters.fill(" ", 0, Math.max(0, column + 1));
        styles.fill(PLAIN_SGR, 0, Math.max(0, column + 1));
        if (redraw.length > 0 && column >= redrawStart) {
          const erased = Math.min(redraw.length, column - redrawStart + 1);
          redraw.fill(" ", 0, erased);
          redrawStyles.fill(PLAIN_SGR, 0, erased);
        }
      } else if (Number(param) === 0) {
        characters.length = Math.max(0, Math.min(characters.length, column));
        styles.length = characters.length;
        const end = Math.min(0, column);
        const endIndex = end - redrawStart;
        if (endIndex > 0 && endIndex <= redraw.length) {
          let first = endIndex;
          while (first > 0 && redraw[first - 1] !== undefined) first -= 1;
          if (first < endIndex) {
            characters = (redraw.slice(first, endIndex) as Array<string>).concat(characters);
            styles = (redrawStyles.slice(first, endIndex) as Array<string>).concat(styles);
            lineOffset += redrawStart + first;
            column -= redrawStart + first;
          } else if (column < 0) {
            lineOffset += column;
            column = 0;
          }
        } else if (column < 0) {
          lineOffset += column;
          column = 0;
        }
        redraw.length = redrawStyles.length = 0;
      } else {
        characters.length = styles.length = 0;
        column += lineOffset;
        lineOffset = 0;
        redraw.length = redrawStyles.length = 0;
      }
    } else if (token === "\r") column = -lineOffset;
    else if (token === "\b") column = Math.max(-lineOffset, column - 1);
    else if (token === "\t") {
      column += TAB_WIDTH - ((column + lineOffset) % TAB_WIDTH);
      // Blanks written past the line's end keep the cursor on text, so the next chunk can find it.
      padTo(column);
    } else if (final !== undefined) {
      if (final === "D") {
        column = Math.max(-lineOffset, column - count);
      } else {
        const target = final === "G" ? count - 1 - lineOffset : column + count;
        column = Math.min(target, Math.max(characters.length, MAX_COLUMN - lineOffset));
      }
    } else {
      padTo(column);
      for (const character of token) {
        if (column < 0) {
          if (redraw.length === 0) {
            redrawStart = column;
          } else if (column < redrawStart) {
            const shift = redrawStart - column;
            if (shift + redraw.length <= maxChars) {
              redraw = new Array<string | undefined>(shift).concat(redraw);
              redrawStyles = new Array<string | undefined>(shift).concat(redrawStyles);
              redrawStart = column;
            } else {
              redrawStart = column;
              redraw.length = redrawStyles.length = 0;
            }
          } else if (column - redrawStart >= maxChars) {
            const trim = column - redrawStart - maxChars + 1;
            if (trim >= redraw.length) {
              redrawStart = column;
              redraw.length = redrawStyles.length = 0;
            } else {
              redraw = redraw.slice(trim);
              redrawStyles = redrawStyles.slice(trim);
              redrawStart += trim;
            }
          }
          redraw[column - redrawStart] = character;
          redrawStyles[column - redrawStart] = style;
        } else {
          characters[column] = character;
          styles[column] = style;
        }
        column += 1;
      }
    }
  }
  if (redraw.length > 0 && characters.length === 0 && redrawStart + redraw.length === 0) {
    let first = redraw.length;
    const limit = Math.max(0, redraw.length - maxChars);
    while (first > limit && redraw[first - 1] !== undefined) first -= 1;
    if (first < redraw.length) {
      const revealed = redraw.length - first;
      characters = (redraw.slice(first) as Array<string>).concat(characters);
      styles = (redrawStyles.slice(first) as Array<string>).concat(styles);
      lineOffset -= revealed;
      column += revealed;
      redrawStart += revealed;
      redraw.length = redrawStyles.length = first;
    }
  }
  let text = "";
  for (const [index, character] of characters.entries()) {
    if (styles[index] !== written) text += written = styles[index]!;
    text += character;
  }
  if (style !== written) text += style;
  if (redraw.length > 0) {
    const runs: Array<{ start: number; text: string }> = [];
    let index = 0;
    while (index < redraw.length) {
      if (redraw[index] === undefined) {
        index += 1;
        continue;
      }
      const runStart = index;
      let runText = "";
      let runWritten = PLAIN_SGR;
      while (index < redraw.length && redraw[index] !== undefined) {
        if (redrawStyles[index] !== runWritten) runText += runWritten = redrawStyles[index]!;
        runText += redraw[index]!;
        index += 1;
      }
      if (runWritten !== style) runText += style;
      runs.push({ start: lineOffset + redrawStart + runStart, text: runText });
    }
    if (runs.length > 0) {
      let budget = maxChars;
      const keptRuns: Array<{ start: number; text: string }> = [];
      for (let i = runs.length - 1; i >= 0 && budget > 0; i -= 1) {
        const run = runs[i]!;
        const kept = keepTail(run.text, budget, run.start);
        const restored =
          style !== PLAIN_SGR && !kept.text.startsWith(ESC) ? PLAIN_SGR + kept.text : kept.text;
        keptRuns.push({ start: kept.lineOffset, text: restored });
        budget -= kept.text.length;
        if (kept.truncated) break;
      }
      keptRuns.reverse();
      const serialized = keptRuns.map((run) => `${ESC}[${run.start + 1}G${run.text}`).join("");
      const cursor = `${serialized}${trailingReturn ? "\r" : `${ESC}[${lineOffset + column + 1}G`}`;
      return { text, cursor, pen, lineOffset };
    }
  }
  const offset = column - characters.length;
  const cursor = trailingReturn
    ? "\r"
    : offset === 0
      ? REDRAWN
      : column === -lineOffset
        ? "\r"
        : `${ESC}[${Math.abs(offset)}${offset < 0 ? "D" : "C"}`;
  return { text, cursor, pen, lineOffset };
}

function foldTerminalOutput(
  line: string,
  linePending: string,
  chunk: string,
  linePen: Pen,
  lineOffset = 0,
  maxChars = TERMINAL_OUTPUT_TAIL_CHARS,
) {
  // Only a tab needs to know the line was redrawn, so other chunks do not fold the line again.
  const redrawn = linePending.startsWith(REDRAWN) && !chunk.includes("\t");
  let activePending = redrawn ? linePending.slice(REDRAWN.length) : linePending;
  let initialColumn = 0;
  if (line.replace(SGR, "") === "") {
    const saved = SAVED_FORWARD_CURSOR.exec(activePending);
    if (saved) {
      initialColumn = Number(saved[1]);
      activePending = activePending.slice(saved[0].length);
    }
  }
  const raw = line + activePending + chunk;
  const controlled = raw.replace(CONTROLS, simplifyControl);
  let end = controlled.includes(ESC) ? controlled.search(UNFINISHED_ESCAPE) : controlled.length;
  if (end === controlled.length && end > 0) {
    const lastCode = controlled.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
  }
  const complete = controlled.slice(0, end);
  const pending = controlled.slice(end);
  let pen = linePen;
  // Ordinary logs need no per-line buffers. Only styles before the last line carry into it.
  if (initialColumn === 0 && !CURSOR_MOVE.test(complete)) {
    const settled = complete.slice(0, complete.lastIndexOf("\n") + 1);
    for (const [sequence] of settled.matchAll(SGR)) pen = applySgr(pen, sequence);
    return {
      text: complete.replaceAll("\r\n", "\n"),
      pending: redrawn && settled === "" ? REDRAWN + pending : pending,
      linePen: pen,
      lineOffset: settled === "" ? lineOffset : 0,
    };
  }
  const lines = complete.split("\n");
  const last = lines.pop() ?? "";
  let text = "";
  for (const finished of lines) {
    const folded = foldLine(finished, pen, lineOffset, maxChars, initialColumn);
    lineOffset = 0;
    initialColumn = 0;
    text += `${folded.text}\n`;
    pen = folded.pen;
  }
  const folded = foldLine(last, pen, lineOffset, maxChars, initialColumn);
  return {
    text: text + folded.text,
    pending: folded.cursor + pending,
    linePen: pen,
    lineOffset: folded.lineOffset,
  };
}

// V8 slices can pin a multi-megabyte input in the command history. Joining two nonempty
// pieces copies just the retained UTF-16 units, including any split surrogate.
function copyTail(text: string): string {
  return [text.slice(0, 1), text.slice(1)].join("");
}

/** Keeps the end of the text in its colours, starting on a fresh line when one is near the cut. */
function keepTail(text: string, maxChars: number, lineOffset: number) {
  if (text.length <= maxChars) return { text, truncated: false, lineOffset };
  let start = text.length - maxChars;
  const newline = text.indexOf("\n", start - 1);
  if (newline !== -1 && newline - start < maxChars / 4) {
    start = newline + 1;
  } else {
    const escape = text.lastIndexOf(ESC, start - 1);
    if (escape !== -1) start = Math.max(start, text.indexOf("m", escape) + 1);
    if (/[\udc00-\udfff]/u.test(text[start] ?? "")) start += 1;
  }
  const cut = restoreStyle(text.slice(0, start));
  const open = text.lastIndexOf("\n") + 1;
  if (start > open) {
    const prefix = text.slice(open, start).replace(SGR, "");
    for (const character of prefix) {
      lineOffset += character === "\t" ? TAB_WIDTH - (lineOffset % TAB_WIDTH) : 1;
    }
  }
  return { text: cut.style + text.slice(start), truncated: cut.truncated, lineOffset };
}

/** The style in effect after text cut from the front, and whether the cut lost more than styles. */
function restoreStyle(dropped: string) {
  let pen: Pen = {};
  // The restored style can be longer than what was cut, so lengths cannot show whether text was lost.
  let styleChars = 0;
  for (const [sequence] of dropped.matchAll(SGR)) {
    pen = applySgr(pen, sequence);
    styleChars += sequence.length;
  }
  const style = penSgr(pen);
  return {
    style: style === PLAIN_SGR ? "" : style,
    truncated: dropped.length > styleChars,
  };
}

export function appendTerminalOutput(
  state: TerminalOutputState,
  chunk: string,
  maxChars: number = TERMINAL_OUTPUT_TAIL_CHARS,
): TerminalOutputState {
  // Only the current line can still change.
  const settled = state.text.lastIndexOf("\n") + 1;
  const folded = foldTerminalOutput(
    state.text.slice(settled),
    state.pending,
    chunk,
    state.linePen,
    state.lineOffset,
    maxChars,
  );
  const full = state.text.slice(0, settled) + folded.text;
  const { text, truncated, lineOffset } = keepTail(full, maxChars, folded.lineOffset);
  const oversized = chunk.length > 2 * maxChars;
  return {
    text: oversized ? copyTail(text) : text,
    pending: oversized ? copyTail(folded.pending) : folded.pending,
    linePen: folded.linePen,
    ...(lineOffset ? { lineOffset } : {}),
    truncated: state.truncated || truncated,
  };
}

/** `appendTerminalOutput` for many small writes: each costs its own length and the open line's,
 * not a copy of the whole tail. `read` returns what appending every chunk in turn would. */
export class TerminalOutputBuffer {
  /** The kept text is `style + settled.slice(start) + recent + line`; only `line` can still change. */
  private style = "";
  private settled = "";
  private start = 0;
  private recent = "";
  private line = "";
  private pending = "";
  private linePen: Pen = {};
  private lineOffset = 0;
  private hasDropped = false;
  private readonly maxChars: number;

  constructor(maxChars: number = TERMINAL_OUTPUT_TAIL_CHARS) {
    this.maxChars = maxChars;
  }

  get truncated(): boolean {
    return this.hasDropped;
  }

  append(chunk: string): void {
    const folded = foldTerminalOutput(
      this.line,
      this.pending,
      chunk,
      this.linePen,
      this.lineOffset,
      this.maxChars,
    );
    this.lineOffset = folded.lineOffset;
    const lineStart = folded.text.lastIndexOf("\n") + 1;
    this.recent += folded.text.slice(0, lineStart);
    this.line = folded.text.slice(lineStart);
    this.linePen = folded.linePen;
    const oversized = chunk.length > 2 * this.maxChars;
    this.pending = oversized ? copyTail(folded.pending) : folded.pending;
    if (oversized || !this.dropSettledLines()) {
      const { text, truncated, lineOffset } = keepTail(this.text(), this.maxChars, this.lineOffset);
      this.lineOffset = lineOffset;
      this.hasDropped ||= truncated;
      this.replaceText(oversized ? copyTail(text) : text);
    } else if (this.recent.length > this.maxChars / 4) {
      this.settle();
    }
  }

  read(): TerminalOutputState {
    this.settle();
    return {
      text: this.settled + this.line,
      pending: this.pending,
      truncated: this.hasDropped,
      linePen: this.linePen,
      ...(this.lineOffset ? { lineOffset: this.lineOffset } : {}),
    };
  }

  /** Makes keepTail's cut by moving `start`. False when the cut is not at a line within `settled`. */
  private dropSettledLines(): boolean {
    const { style, settled, start, maxChars } = this;
    const kept = style.length + settled.length - start + this.recent.length + this.line.length;
    if (kept <= maxChars) return true;
    const cut = start + kept - maxChars - style.length;
    const newline = settled.indexOf("\n", Math.max(start, cut - 1));
    if (newline === -1 || newline === settled.length - 1 || newline - cut >= maxChars / 4) {
      return false;
    }
    const dropped = restoreStyle(style + settled.slice(start, newline + 1));
    this.style = dropped.style;
    this.start = newline + 1;
    this.hasDropped ||= dropped.truncated;
    return true;
  }

  private text(): string {
    return this.style + this.settled.slice(this.start) + this.recent + this.line;
  }

  private settle(): void {
    if (this.style === "" && this.start === 0 && this.recent === "") return;
    // Joining copies, so the chunks and the dropped lines can be collected.
    this.settled = [this.style, this.settled.slice(this.start), this.recent].join("");
    this.style = this.recent = "";
    this.start = 0;
  }

  private replaceText(text: string): void {
    const lineStart = text.lastIndexOf("\n") + 1;
    this.settled = text.slice(0, lineStart);
    this.line = text.slice(lineStart);
    this.style = this.recent = "";
    this.start = 0;
  }
}

export function normalizeTerminalOutput(
  text: string,
  maxChars: number = TERMINAL_OUTPUT_TAIL_CHARS,
): { readonly text: string; readonly truncated: boolean } {
  const state = appendTerminalOutput(EMPTY_TERMINAL_OUTPUT, text, maxChars);
  return { text: state.text, truncated: state.truncated };
}

export function terminalOutputPlainText(text: string): string {
  return foldTerminalOutput("", "", text, {}).text.replace(SGR, "");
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

/** Resolves the SGR parameters that set a foreground colour. */
function cssColor(params: string, palette: ReadonlyArray<string>): string {
  const [code = 0, , ...values] = params.split(";").map(Number);
  if (code !== 38) return palette[code < 90 ? code - 30 : code - 82]!;
  if (values.length === 3) return `rgb(${values.join(",")})`;
  const index = values[0]!;
  if (index < 16) return palette[index]!;
  if (index >= 232) {
    const level = 8 + (index - 232) * 10;
    return `rgb(${level},${level},${level})`;
  }
  const cube = index - 16;
  const channel = (value: number) => (value === 0 ? 0 : 55 + value * 40);
  return `rgb(${channel(Math.floor(cube / 36))},${channel(Math.floor(cube / 6) % 6)},${channel(cube % 6)})`;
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

interface Pen {
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  inverse?: boolean;
  /** SGR parameters that select each colour as a foreground. */
  color?: string | undefined;
  backgroundColor?: string | undefined;
}

/** One code per entry; the colon form of a colour also carries a colour space, which is dropped. */
function sgrCodes(sequence: string): Array<number> {
  return sequence
    .slice(2, -1)
    .split(";")
    .flatMap((param) => {
      const parts = param.split(":");
      if (parts[0] === "4" && parts.length > 1) return [parts[1] === "0" ? 24 : 4];
      if (parts[1] === "2" && parts.length > 5) parts.splice(2, 1);
      return parts.map(Number);
    });
}

function applySgr(pen: Pen, sequence: string): Pen {
  const codes = sgrCodes(sequence);
  let next = { ...pen };
  for (let index = 0; index < codes.length; index += 1) {
    const code = codes[index]!;
    if (code === 0) next = {};
    else if (code === 1) next.bold = true;
    else if (code === 2) next.dim = true;
    else if (code === 3) next.italic = true;
    else if (code === 4) next.underline = true;
    else if (code === 7) next.inverse = true;
    else if (code === 9) next.strike = true;
    else if (code === 22) next.bold = next.dim = false;
    else if (code === 23) next.italic = false;
    else if (code === 24) next.underline = false;
    else if (code === 27) next.inverse = false;
    else if (code === 29) next.strike = false;
    else if (code >= 30 && code <= 37) next.color = `${code}`;
    else if (code >= 90 && code <= 97) next.color = `${code}`;
    else if (code >= 40 && code <= 47) next.backgroundColor = `${code - 10}`;
    else if (code >= 100 && code <= 107) next.backgroundColor = `${code - 10}`;
    else if (code === 39) next.color = undefined;
    else if (code === 49) next.backgroundColor = undefined;
    else if (code === 38 || code === 48 || code === 58) {
      const rgb = codes[index + 1] === 2;
      const values = codes.slice(index + 2, index + (rgb ? 5 : 3));
      index += rgb ? 4 : 2;
      if (values.length < (rgb ? 3 : 1) || values.some((value) => value > 255)) continue;
      const color = `38;${rgb ? 2 : 5};${values.join(";")}`;
      // Nothing renders 58, the underline colour.
      if (code === 38) next.color = color;
      if (code === 48) next.backgroundColor = color;
    }
  }
  return next;
}

/** One sequence that sets exactly this pen, whatever was active before. */
function penSgr(pen: Pen): string {
  const codes = [
    "0",
    pen.bold && "1",
    pen.dim && "2",
    pen.italic && "3",
    pen.underline && "4",
    pen.inverse && "7",
    pen.strike && "9",
    pen.color,
    pen.backgroundColor?.replace(/^\d+/u, (code) => `${Number(code) + 10}`),
  ];
  return `${ESC}[${codes.filter(Boolean).join(";")}m`;
}

const DIM_OPACITY = 0.65;

function spanStyle(pen: Pen, palette: ReadonlyArray<string>): TerminalSpanStyle | null {
  let color = pen.color && cssColor(pen.color, palette);
  let backgroundColor = pen.backgroundColor && cssColor(pen.backgroundColor, palette);
  if (pen.inverse) [color, backgroundColor] = [backgroundColor, color ?? palette[7]];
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
  // Span opacity would fade the background too; terminals dim only the text.
  const dimmedForeground =
    pen.dim && backgroundColor !== undefined && color !== undefined
      ? parseCssColor(color)
      : undefined;
  if (dimmedForeground !== undefined) {
    color = `rgba(${dimmedForeground.join(",")},${DIM_OPACITY})`;
  }
  const textDecorationLine = pen.underline
    ? pen.strike
      ? "underline line-through"
      : "underline"
    : pen.strike
      ? "line-through"
      : undefined;
  const style: TerminalSpanStyle = {
    ...(color === undefined ? {} : { color }),
    ...(backgroundColor === undefined ? {} : { backgroundColor }),
    ...(pen.bold ? { fontWeight: "600" } : {}),
    ...(pen.dim && dimmedForeground === undefined ? { opacity: DIM_OPACITY } : {}),
    ...(pen.italic ? { fontStyle: "italic" } : {}),
    ...(textDecorationLine === undefined ? {} : { textDecorationLine }),
  };
  return Object.keys(style).length === 0 ? null : style;
}

/** Caps styled spans at maxSpans, then emits one plain remainder to bound DOM/native nodes. */
export function terminalOutputSpans(
  text: string,
  palette: ReadonlyArray<string>,
  maxSpans = 2_000,
): ReadonlyArray<TerminalSpan> {
  const spans: Array<TerminalSpan> = [];
  let pen: Pen = {};
  let cursor = 0;
  for (const match of text.matchAll(SGR)) {
    if (match.index > cursor) {
      spans.push({ text: text.slice(cursor, match.index), style: spanStyle(pen, palette) });
    }
    cursor = match.index + match[0].length;
    pen = applySgr(pen, match[0]);
    if (spans.length >= maxSpans) {
      pen = {};
      break;
    }
  }
  const rest = text.slice(cursor).replace(SGR, "");
  if (rest !== "") spans.push({ text: rest, style: spanStyle(pen, palette) });
  return spans;
}
