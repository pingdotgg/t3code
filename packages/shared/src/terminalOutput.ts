/** Command output as chat shows it: colours, and lines that redraw in place. Like other agent
 * clients, this is not a terminal: escapes that move between rows or address the screen are dropped. */

export const TERMINAL_OUTPUT_TAIL_CHARS = 64 * 1024;

export interface TerminalOutputState {
  /** Text whose only escapes are colours and styles (SGR). */
  readonly text: string;
  /** A trailing carriage return or unfinished escape, whose meaning depends on the next chunk. */
  readonly pending: string;
  /** Earlier output was dropped to keep the tail bounded. */
  readonly truncated: boolean;
}

export const EMPTY_TERMINAL_OUTPUT: TerminalOutputState = {
  text: "",
  pending: "",
  truncated: false,
};

const ESC = "\u001b";
const SGR = `${ESC}\\[[\\d;:]*m`;
const ERASE_LINE = `${ESC}[2K`;
const ERASE_TO_END = `${ESC}[K`;

// A new line or escape ends a control string (OSC, DCS, SOS, PM, APC) that never terminates, and
// any character outside its grammar ends an escape, so broken output cannot hide what follows.
// At the end of a chunk, a control string keeps only its opener and an overlong escape is dropped.
const CONTROLS = new RegExp(
  [
    `${ESC}[\\]PX^_][^\\u0007${ESC}\\n]*(?:\\u0007|${ESC}\\\\|(?=\\n|${ESC}[^\\\\]))`,
    `(${ESC}[\\]PX^_])[^\\u0007${ESC}\\n]*(${ESC}?)$`,
    `${ESC}\\[[ -?]*(?:[@-~]|(?=[^ -~]))`,
    `${ESC}(?:[ -/]+[0-~]|[0-OQ-WYZ\\\\\`-~]|[ -/]*(?=[^ -~]))`,
    `${ESC}\\[?[ -?]{65,}$`,
    "[\\0-\\u0007\\u000b\\u000c\\u000e-\\u001a\\u001c-\\u001f\\u007f]",
  ].join("|"),
  "gu",
);
const SGR_ONLY = new RegExp(SGR, "gu");
const SGR_RESET = new RegExp(`^${ESC}\\[0*[;m]`, "u");
const ERASED_AFTER_RETURN = new RegExp(`\\r((?:${SGR})*)${ESC}\\[K`, "gu");
const LAST_REDRAW = new RegExp(`^.*\\r(?=(?:${SGR})*[^\\r${ESC}])`, "su");
const STYLED_CHARACTER = new RegExp(`((?:${SGR})*)(.|$)`, "gsu");
const PENDING = new RegExp(
  `(?:\\r(?:\\r|${SGR})*)?(?:${ESC}(?:\\[[ -?]*|[ -/]*|[\\]PX^_]${ESC}?))?$`,
  "u",
);

function simplifyControl(sequence: string, unfinishedString?: string, escape = ""): string {
  if (unfinishedString !== undefined) return unfinishedString + escape;
  if (sequence.endsWith("m") && sequence.search(SGR_ONLY) === 0) return sequence;
  switch (sequence) {
    case `${ESC}[G`:
    case `${ESC}[1G`:
      return "\r";
    case ERASE_LINE:
      return ERASE_LINE;
    case `${ESC}[K`:
    case `${ESC}[0K`:
    case `${ESC}[J`:
    case `${ESC}[0J`:
      return ERASE_TO_END;
    default:
      return "";
  }
}

/** The styles that text leaves active, so dropping the text does not recolour what follows. */
function activeSgr(text: string): string {
  const sequences = text.match(SGR_ONLY) ?? [];
  const reset = sequences.findLastIndex((sequence) => SGR_RESET.test(sequence));
  const active = reset === -1 ? sequences : sequences.slice(reset);
  // A repeated sequence only matters where it last appears.
  return [...new Set(active.reverse())].reverse().join("");
}

function applyBackspaces(line: string): string {
  const kept: Array<readonly [style: string, character: string]> = [];
  let style = "";
  for (const [, sgr = "", character = ""] of line.matchAll(STYLED_CHARACTER)) {
    if (character === "\b") {
      style = activeSgr((kept.pop()?.[0] ?? "") + style + sgr);
    } else {
      kept.push([style + sgr, character]);
      style = "";
    }
  }
  return kept.map(([sgr, character]) => sgr + character).join("") + style;
}

function foldLine(line: string): string {
  const erase = line.lastIndexOf(ERASE_LINE);
  if (erase !== -1) line = activeSgr(line.slice(0, erase)) + line.slice(erase + ERASE_LINE.length);
  const redrawn = LAST_REDRAW.exec(line)?.[0];
  if (redrawn !== undefined) line = activeSgr(redrawn) + line.slice(redrawn.length);
  return line.includes("\b") ? applyBackspaces(line) : line;
}

function foldTerminalOutput(raw: string): Pick<TerminalOutputState, "text" | "pending"> {
  const lines = raw
    .replace(CONTROLS, simplifyControl)
    .replace(ERASED_AFTER_RETURN, `$1${ERASE_LINE}`)
    .replaceAll(ERASE_TO_END, "")
    .split("\n")
    .map((line, index, all) =>
      index === all.length - 1 ? foldLine(line) : foldLine(line).replaceAll("\r", ""),
    );
  const text = lines.join("\n");
  const end = text.search(PENDING);
  return { text: text.slice(0, end), pending: text.slice(end) };
}

/** Keeps the end of the text, starting on a fresh line when one is near the cut. */
function keepTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  const newline = text.indexOf("\n", start - 1);
  if (newline !== -1 && newline - start < maxChars / 4) return text.slice(newline + 1);
  const escape = text.lastIndexOf(ESC, start - 1);
  if (escape !== -1) start = Math.max(start, text.indexOf("m", escape) + 1);
  if (/[\udc00-\udfff]/u.test(text[start] ?? "")) start += 1;
  return text.slice(start);
}

export function appendTerminalOutput(
  state: TerminalOutputState,
  chunk: string,
  maxChars: number = TERMINAL_OUTPUT_TAIL_CHARS,
): TerminalOutputState {
  // Only the current line can still change.
  const settled = state.text.lastIndexOf("\n") + 1;
  const folded = foldTerminalOutput(state.text.slice(settled) + state.pending + chunk);
  const full = state.text.slice(0, settled) + folded.text;
  const text = keepTail(full, maxChars);
  return {
    text,
    pending: folded.pending,
    truncated: state.truncated || text.length < full.length,
  };
}

export function normalizeTerminalOutput(
  text: string,
  maxChars: number = TERMINAL_OUTPUT_TAIL_CHARS,
): { readonly text: string; readonly truncated: boolean } {
  const state = appendTerminalOutput(EMPTY_TERMINAL_OUTPUT, text, maxChars);
  return { text: state.text, truncated: state.truncated };
}

export function terminalOutputPlainText(text: string): string {
  return foldTerminalOutput(text).text.replace(SGR_ONLY, "");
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

function applySgr(pen: Pen, sequence: string, palette: ReadonlyArray<string>): Pen {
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
    else if (code >= 30 && code <= 37) next.color = palette[code - 30];
    else if (code >= 90 && code <= 97) next.color = palette[code - 82];
    else if (code >= 40 && code <= 47) next.backgroundColor = palette[code - 40];
    else if (code >= 100 && code <= 107) next.backgroundColor = palette[code - 92];
    else if (code === 39) next.color = undefined;
    else if (code === 49) next.backgroundColor = undefined;
    else if (code === 38 || code === 48 || code === 58) {
      const rgb = codes[index + 1] === 2;
      const values = codes.slice(index + 2, index + (rgb ? 5 : 3));
      index += rgb ? 4 : 2;
      if (values.length < (rgb ? 3 : 1) || values.some((value) => value > 255)) continue;
      const color = rgb ? `rgb(${values.join(",")})` : xtermColor(values[0]!, palette);
      // Nothing renders 58, the underline colour.
      if (code === 38) next.color = color;
      if (code === 48) next.backgroundColor = color;
    }
  }
  return next;
}

function spanStyle(pen: Pen, palette: ReadonlyArray<string>): TerminalSpanStyle | null {
  let { color, backgroundColor } = pen;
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
    ...(pen.dim ? { opacity: 0.65 } : {}),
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
  for (const match of text.matchAll(SGR_ONLY)) {
    if (match.index > cursor) {
      spans.push({ text: text.slice(cursor, match.index), style: spanStyle(pen, palette) });
    }
    cursor = match.index + match[0].length;
    pen = applySgr(pen, match[0], palette);
    if (spans.length >= maxSpans) {
      pen = {};
      break;
    }
  }
  const rest = text.slice(cursor).replace(SGR_ONLY, "");
  if (rest !== "") spans.push({ text: rest, style: spanStyle(pen, palette) });
  return spans;
}
