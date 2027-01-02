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
/** How far past a line's end a cursor escape can move. */
const MAX_COLUMN = 256;
const TAB_WIDTH = 8;
/** Pending on a redrawn line whose cursor is at its end. Erasing there changes nothing, but keeps
 * later tabs moving the cursor. */
const REDRAWN = `${ESC}[K`;

/** Anything but Latin, punctuation, arrows, bars and braille spinners, which all take one column. */
const MEASURED = /[^\0-\u02ff\u2010-\u2027\u2190-\u2319\u2500-\u25fc\u2800-\u28ff]/u;
/** Characters that take two columns, as programs assume when they pad or back up over a line. */
const WIDE =
  /[\u1100-\u115f\u2e80-\u3029\u302e-\u303e\u3041-\u3247\u3250-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe1f\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{16fe0}-\u{18dff}\u{1aff0}-\u{1b2ff}\u{1f200}-\u{1f2ff}\u{20000}-\u{3fffd}]|(?![\u{1f1e6}-\u{1f1ff}])\p{Emoji_Presentation}/u;
const ZERO_WIDTH = /[\p{Mn}\p{Me}\u200b-\u200d\u2060]/u;
const EMOJI_STYLE = "\ufe0f";
const JOINER = "\u200d";
const SKIN_TONE_BASE = /\p{Emoji_Modifier_Base}\ufe0f?$/u;
/** Redraws repeat the same few characters, and the Unicode lookups would dominate. */
const widths = new Map<number, number>();

function characterWidth(character: string, code: number): number {
  // Han and Hangul are too many to remember.
  if ((code >= 0x3250 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3)) return 2;
  let width = widths.get(code);
  if (width === undefined) {
    width = ZERO_WIDTH.test(character) ? 0 : WIDE.test(character) ? 2 : 1;
    if (widths.size >= 4_096) widths.clear();
    widths.set(code, width);
  }
  return width;
}

/** Whether a character shares the cell before it: marks, skin tones and joined emoji. */
function joinsCell(cell: string, character: string, code: number, width: number): boolean {
  if (width === 0) return true;
  if (cell.endsWith(JOINER)) return /\p{Extended_Pictographic}/u.test(character);
  return code >= 0x1f3fb && code <= 0x1f3ff && SKIN_TONE_BASE.test(cell);
}

function simplifyControl(sequence: string, unfinishedString?: string, escape = ""): string {
  if (unfinishedString !== undefined) return unfinishedString + escape;
  if (KEPT_CONTROL.test(sequence)) return sequence;
  return sequence === `${ESC}[J` || sequence === `${ESC}[0J` ? `${ESC}[K` : "";
}

/** Runs one line's cursor moves and erases, so later characters overwrite earlier ones. */
function foldLine(raw: string, linePen: Pen) {
  // Trailing returns may be part of a split CRLF. Only a later write makes them a redraw.
  let end = raw.length;
  while (end > 0 && raw[end - 1] === "\r") end -= 1;
  const line = raw.slice(0, end);
  let pen = linePen;
  if (!CURSOR_MOVE.test(line)) {
    for (const [sequence] of line.matchAll(SGR)) pen = applySgr(pen, sequence);
    return { text: line, cursor: "", pen };
  }
  const characters: Array<string> = [];
  const styles: Array<string> = [];
  let style = penSgr(pen);
  let written = style;
  let column = 0;
  const measured = MEASURED.test(line);
  // The second column of a wide character holds "". Changing one half blanks the other.
  const splitWide = (at: number) => {
    if (characters[at] === "") characters[at - 1] = characters[at] = " ";
  };
  const padTo = (width: number) => {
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
      if (Number(param) === 1) {
        splitWide(column + 1);
        characters.fill(" ", 0, column + 1);
        styles.fill(PLAIN_SGR, 0, column + 1);
      } else {
        if (Number(param) === 0) splitWide(column);
        characters.length = Number(param) === 0 ? Math.min(characters.length, column) : 0;
      }
    } else if (token === "\r") column = 0;
    else if (token === "\b") column = Math.max(0, column - 1);
    else if (token === "\t") {
      column += TAB_WIDTH - (column % TAB_WIDTH);
      // Blanks written past the line's end keep the cursor on text, so the next chunk can find it.
      padTo(column);
    } else if (final !== undefined) {
      const target =
        final === "G" ? count - 1 : final === "C" ? column + count : Math.max(0, column - count);
      column = Math.min(target, Math.max(characters.length, MAX_COLUMN));
    } else {
      padTo(column);
      for (const character of token) {
        if (!measured) {
          characters[column] = character;
          styles[column] = style;
          column += 1;
          continue;
        }
        const code = character.codePointAt(0)!;
        const width = code < 0x300 ? 1 : characterWidth(character, code);
        if (code >= 0x300 && column > 0) {
          const base = column - (characters[column - 1] === "" ? 2 : 1);
          if (joinsCell(characters[base]!, character, code, width)) {
            characters[base] += character;
            // An emoji sequence takes two columns even when its first character takes one.
            const widens =
              width === 2 || (character === EMOJI_STYLE && /\p{Emoji}/u.test(characters[base]!));
            if (widens && column - base === 1 && characters[column] !== "") {
              splitWide(column + 1);
              characters[column] = "";
              styles[column] = styles[base]!;
              column += 1;
            }
            continue;
          }
        }
        const end = column + (width === 2 ? 2 : 1);
        splitWide(column);
        splitWide(end);
        characters[column] = character;
        styles[column] = style;
        if (width === 2) {
          characters[column + 1] = "";
          styles[column + 1] = style;
        }
        column = end;
      }
    }
  }
  const offset = column - characters.length;
  let joiner = "";
  if (measured && offset < 0 && column > 0) {
    // Old text follows the cursor. An unfinished emoji sequence must not join it when folded again.
    const base = column - (characters[column - 1] === "" ? 2 : 1);
    const cell = characters[base]!;
    if (cell.length > 1 && cell.endsWith(JOINER)) {
      joiner = JOINER;
      characters[base] = cell.slice(0, -1);
    }
  }
  let text = "";
  for (const [index, character] of characters.entries()) {
    if (styles[index] !== written) text += written = styles[index]!;
    text += character;
  }
  if (style !== written) text += style;
  const cursor =
    offset === 0
      ? REDRAWN
      : column === 0
        ? "\r"
        : `${ESC}[${Math.abs(offset)}${offset < 0 ? "D" : "C"}`;
  return { text, cursor: cursor + joiner, pen };
}

function foldTerminalOutput(
  line: string,
  linePending: string,
  chunk: string,
  linePen: Pen,
): Pick<TerminalOutputState, "text" | "pending" | "linePen"> {
  // Only a tab needs to know the line was redrawn, so other chunks do not fold the line again.
  const redrawn = linePending.startsWith(REDRAWN) && !chunk.includes("\t");
  const raw = line + (redrawn ? linePending.slice(REDRAWN.length) : linePending) + chunk;
  const controlled = raw.replace(CONTROLS, simplifyControl);
  // A chunk can end between the two UTF-16 units of a wide character.
  const end = controlled.includes(ESC) ? controlled.search(UNFINISHED_ESCAPE) : controlled.length;
  const cut = /[\ud800-\udbff]/u.test(controlled[end - 1] ?? "") ? end - 1 : end;
  const complete = controlled.slice(0, cut);
  const pending = controlled.slice(cut);
  let pen = linePen;
  // Ordinary logs need no per-line buffers. Only styles before the last line carry into it.
  if (!CURSOR_MOVE.test(complete)) {
    const settled = complete.slice(0, complete.lastIndexOf("\n") + 1);
    for (const [sequence] of settled.matchAll(SGR)) pen = applySgr(pen, sequence);
    return {
      text: complete.replaceAll("\r\n", "\n"),
      pending: redrawn && settled === "" ? REDRAWN + pending : pending,
      linePen: pen,
    };
  }
  const lines = complete.split("\n");
  const last = lines.pop() ?? "";
  let text = "";
  for (const finished of lines) {
    const folded = foldLine(finished, pen);
    text += `${folded.text}\n`;
    pen = folded.pen;
  }
  const folded = foldLine(last, pen);
  return {
    text: text + folded.text,
    pending: (last.endsWith("\r") ? "\r" : folded.cursor) + pending,
    linePen: pen,
  };
}

// V8 slices can pin a multi-megabyte input in the command history. Joining two nonempty
// pieces copies just the retained UTF-16 units, including any split surrogate.
function copyTail(text: string): string {
  return [text.slice(0, 1), text.slice(1)].join("");
}

/** Keeps the end of the text in its colours, starting on a fresh line when one is near the cut. */
function keepTail(text: string, maxChars: number) {
  if (text.length <= maxChars) return { text, truncated: false };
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
  return { text: cut.style + text.slice(start), truncated: cut.truncated };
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
  const folded = foldTerminalOutput(state.text.slice(settled), state.pending, chunk, state.linePen);
  const full = state.text.slice(0, settled) + folded.text;
  const { text, truncated } = keepTail(full, maxChars);
  const oversized = chunk.length > 2 * maxChars;
  return {
    text: oversized ? copyTail(text) : text,
    pending: oversized ? copyTail(folded.pending) : folded.pending,
    // Truncating past the last newline leaves the open line starting with its own restored style.
    linePen: truncated && !text.includes("\n") ? {} : folded.linePen,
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
  private hasDropped = false;
  private readonly maxChars: number;

  constructor(maxChars: number = TERMINAL_OUTPUT_TAIL_CHARS) {
    this.maxChars = maxChars;
  }

  get truncated(): boolean {
    return this.hasDropped;
  }

  append(chunk: string): void {
    const folded = foldTerminalOutput(this.line, this.pending, chunk, this.linePen);
    const lineStart = folded.text.lastIndexOf("\n") + 1;
    this.recent += folded.text.slice(0, lineStart);
    this.line = folded.text.slice(lineStart);
    this.linePen = folded.linePen;
    const oversized = chunk.length > 2 * this.maxChars;
    this.pending = oversized ? copyTail(folded.pending) : folded.pending;
    if (oversized || !this.dropSettledLines()) {
      const { text, truncated } = keepTail(this.text(), this.maxChars);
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
    if (lineStart === 0) this.linePen = {};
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
