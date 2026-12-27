/** Command output as chat shows it: colours, and lines that redraw in place. Like other agent
 * clients, this is not a terminal: escapes that move between rows or address the screen are dropped. */

export const TERMINAL_OUTPUT_TAIL_CHARS = 64 * 1024;

export interface TerminalOutputState {
  /** Text whose only escapes are colours and styles (SGR). */
  readonly text: string;
  /** The cursor's place in the last line, if not its end, and any unfinished escape. */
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
const CURSOR_MOVE = new RegExp(`\\r(?!\\n)|\\x08|${ESC}\\[\\d*[CDGK]`, "gu");
const LINE_TOKEN = new RegExp(`${ESC}\\[([\\d;:]*)([CDGKm])|[\\r\\b]|[^\\r\\b${ESC}]+`, "gu");
const UNFINISHED_ESCAPE = new RegExp(`(?:${ESC}(?:\\[[ -?]*|[ -/]*|[\\]PX^_]${ESC}?))?$`, "u");
const CHUNK_BOUNDARY = new RegExp(`\\r(?!\\n)|\\x08|${ESC}(?!\\[[\\d;:]*m)`, "u");
const CONTROL_CHARACTER = /[\0-\u0008\u000b-\u001f\u007f]/u;
/** How far past a line's end the cursor can move. */
const MAX_COLUMN = 256;

function simplifyControl(sequence: string, unfinishedString?: string, escape = ""): string {
  if (unfinishedString !== undefined) return unfinishedString + escape;
  if (KEPT_CONTROL.test(sequence)) return sequence;
  return sequence === `${ESC}[J` || sequence === `${ESC}[0J` ? `${ESC}[K` : "";
}

function penAfter(text: string, pen: Pen): Pen {
  const reset = text.lastIndexOf(PLAIN_SGR);
  if (reset !== -1) {
    pen = {};
    text = text.slice(reset + PLAIN_SGR.length);
  }
  for (const [sequence] of text.matchAll(SGR)) pen = applySgr(pen, sequence);
  return pen;
}

/** Runs one line's cursor moves and erases, so later characters overwrite earlier ones. */
function foldLine(line: string, linePen: Pen) {
  let pen = linePen;
  const reset = line.lastIndexOf("\r");
  // A CRLF split across chunks leaves a pending return on an otherwise unchanged line.
  if (reset > 0 && reset === line.length - 1 && !CONTROL_CHARACTER.test(line.slice(0, reset))) {
    return { text: line.slice(0, reset), cursor: "\r", pen };
  }
  // A full redraw discards the old cells and keeps their last style.
  if (
    reset > 0 &&
    (line.startsWith(`${ESC}[2K`, reset + 1) ||
      line.startsWith(`${ESC}[K`, reset + 1) ||
      line.startsWith(`${ESC}[0K`, reset + 1) ||
      line.endsWith(`${ESC}[2K`, reset))
  ) {
    pen = penAfter(line.slice(0, reset), pen);
    line = line.slice(reset + 1);
  }
  const characters: Array<string> = [];
  const styles: Array<string> = [];
  let style = penSgr(pen);
  let written = pen === linePen ? style : penSgr(linePen);
  let column = 0;
  for (const [token, param = "", final] of line.matchAll(LINE_TOKEN)) {
    const count = Math.max(1, Number(param));
    if (final === "m") {
      pen = applySgr(pen, token);
      style = penSgr(pen);
    } else if (final === "K") {
      if (param === "1") {
        characters.fill(" ", 0, column + 1);
        styles.fill(PLAIN_SGR, 0, column + 1);
      } else {
        characters.length = Number(param) === 0 ? Math.min(characters.length, column) : 0;
      }
    } else if (token === "\r") column = 0;
    else if (token === "\b") column = Math.max(0, column - 1);
    else if (final !== undefined) {
      const target =
        final === "G" ? count - 1 : final === "C" ? column + count : Math.max(0, column - count);
      column = Math.min(target, Math.max(characters.length, MAX_COLUMN));
    } else {
      for (let blank = characters.length; blank < column; blank += 1) {
        characters[blank] = " ";
        styles[blank] = PLAIN_SGR;
      }
      for (const character of token) {
        characters[column] = character;
        styles[column] = style;
        column += 1;
      }
    }
  }
  for (let index = 0; index < characters.length; index++) {
    if (styles[index] === written) continue;
    written = styles[index]!;
    characters[index] = written + characters[index]!;
  }
  const offset = column - characters.length;
  const cursor =
    offset === 0 ? "" : column === 0 ? "\r" : `${ESC}[${Math.abs(offset)}${offset < 0 ? "D" : "C"}`;
  if (style !== written) characters.push(style);
  return { text: characters.join(""), cursor, pen };
}

function foldTerminalOutput(
  raw: string,
  linePen: Pen,
): Pick<TerminalOutputState, "text" | "pending" | "linePen"> {
  if (!CONTROL_CHARACTER.test(raw)) return { text: raw, pending: "", linePen };
  const controlled = raw.replace(CONTROLS, simplifyControl);
  const end = controlled.includes(ESC) ? controlled.search(UNFINISHED_ESCAPE) : controlled.length;
  const complete = controlled.slice(0, end);
  const pending = controlled.slice(end);
  let pen = linePen;
  // A single progress bar in a large log should only allocate cells for its own line.
  let text = "";
  let start = 0;
  for (;;) {
    CURSOR_MOVE.lastIndex = start;
    const move = CURSOR_MOVE.exec(complete);
    const lineStart = complete.lastIndexOf("\n", move?.index ?? complete.length) + 1;
    if (lineStart > start) {
      const settled = complete.slice(start, lineStart);
      pen = penAfter(settled, pen);
      text += settled.replaceAll("\r\n", "\n");
    }
    if (move === null) {
      return { text: text + complete.slice(lineStart), pending, linePen: pen };
    }
    const newline = complete.indexOf("\n", move.index);
    if (newline === -1) {
      const last = foldLine(complete.slice(lineStart), pen);
      return { text: text + last.text, pending: last.cursor + pending, linePen: pen };
    }
    let end = newline;
    while (complete.charCodeAt(end - 1) === 13) end--;
    const line = complete.slice(lineStart, end);
    if (move.index >= end) {
      pen = penAfter(line, pen);
      text += line + "\n";
    } else {
      const folded = foldLine(line, pen);
      text += folded.text + "\n";
      pen = folded.pen;
    }
    start = newline + 1;
  }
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
  const dropped = text.slice(0, start);
  // The restored style can be longer than what was cut, so lengths cannot show whether text was lost.
  let styleChars = 0;
  for (const match of dropped.matchAll(SGR)) {
    if (match.index !== styleChars) break;
    styleChars += match[0].length;
  }
  const style = penSgr(penAfter(dropped, {}));
  return {
    text: (style === PLAIN_SGR ? "" : style) + text.slice(start),
    truncated: start > styleChars,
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
    state.text.slice(settled) + state.pending + chunk,
    state.linePen,
  );
  const full = state.text.slice(0, settled) + folded.text;
  const { text, truncated } = keepTail(full, maxChars);
  const oversized = chunk.length > 2 * maxChars;
  return {
    text: oversized ? copyTail(text) : text,
    pending: oversized ? copyTail(folded.pending) : folded.pending,
    linePen: folded.linePen,
    truncated: state.truncated || truncated,
  };
}

const MAX_BATCH_CHARS = TERMINAL_OUTPUT_TAIL_CHARS / 4;
const MAX_BATCH_CHUNKS = 256;

function batchRoom({ text, pending }: TerminalOutputState): number {
  if (pending !== "") return 0;
  const room = TERMINAL_OUTPUT_TAIL_CHARS - text.length;
  if (room >= MAX_BATCH_CHARS || !text.includes(ESC)) return MAX_BATCH_CHARS;
  // A restored colour can move the next cut. Batch only over lines that keepTail
  // can drop whole without having to restore a style at their end.
  let droppable = 0;
  while (room + droppable < MAX_BATCH_CHARS) {
    const newline = text.indexOf("\n", droppable);
    if (newline === -1 || newline - droppable >= MAX_BATCH_CHARS) break;
    const line = text.slice(droppable, newline);
    const escape = line.lastIndexOf(ESC);
    if (escape !== -1 && !line.startsWith(PLAIN_SGR, escape)) break;
    droppable = newline + 1;
  }
  return Math.min(MAX_BATCH_CHARS, room + droppable);
}

/** Fold a busy command's output at read time, without copying its whole tail for each line. */
export class BufferedTerminalOutput {
  #state = EMPTY_TERMINAL_OUTPUT;
  #buffered = "";
  #chunks = 0;
  #room: number | undefined;

  #fold(chunk: string) {
    this.#state = appendTerminalOutput(this.#state, chunk);
    this.#room = undefined;
  }

  append(chunk: string) {
    if (chunk.length === 0) return;
    const room =
      chunk.length > MAX_BATCH_CHARS || CHUNK_BOUNDARY.test(chunk)
        ? 0
        : (this.#room ??= batchRoom(this.#state));
    if (this.#buffered.length + chunk.length > room) {
      this.read();
      this.#fold(chunk);
      return;
    }
    this.#buffered += chunk;
    // A stream of single-character writes must not keep thousands of strings alive.
    if (++this.#chunks >= MAX_BATCH_CHUNKS) this.read();
  }

  read(): TerminalOutputState {
    if (this.#buffered !== "") {
      this.#fold(this.#buffered);
      this.#buffered = "";
      this.#chunks = 0;
    }
    return this.#state;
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
  return foldTerminalOutput(text, {}).text.replace(SGR, "");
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
  if (!sequence.includes(":")) return sequence.slice(2, -1).split(";").map(Number);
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
  if (sequence === PLAIN_SGR) return {};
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
  if (!text.includes(ESC)) return text === "" ? [] : [{ text, style: null }];
  const spans: Array<TerminalSpan> = [];
  const plain: Pen = {};
  let pen = plain;
  let style: TerminalSpanStyle | null | undefined = null;
  // Build logs repeat the same badges after resets. Cache just those independent
  // formats, with a limit for logs using many different RGB colours.
  const formats = new Map<string, { pen: Pen; style: TerminalSpanStyle | null }>();
  let cursor = 0;
  for (const match of text.matchAll(SGR)) {
    if (match.index > cursor) {
      spans.push({
        text: text.slice(cursor, match.index),
        style: style === undefined ? spanStyle(pen, palette) : style,
      });
    }
    const sequence = match[0];
    cursor = match.index + sequence.length;
    if (spans.length >= maxSpans) {
      pen = plain;
      break;
    }
    if (sequence === PLAIN_SGR || sequence === `${ESC}[m`) {
      pen = plain;
      style = null;
      continue;
    }
    const standalone = pen === plain || sequence.startsWith(`${ESC}[0;`);
    const cached = standalone ? formats.get(sequence) : undefined;
    pen = cached?.pen ?? applySgr(pen, sequence);
    style = cached?.style;
    if (standalone && !cached && formats.size < 32 && text[cursor] !== ESC) {
      style = spanStyle(pen, palette);
      formats.set(sequence, { pen, style });
    }
  }
  const rest = text.slice(cursor).replace(SGR, "");
  if (rest !== "") spans.push({ text: rest, style: spanStyle(pen, palette) });
  return spans;
}
