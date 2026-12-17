// The one-command-per-line grammar follows freefall (github.com/walidboulanouar/freefall, MIT,
// Copyright (c) 2026 Freefall contributors). No freefall code is copied here.

export interface Point {
  readonly x: number;
  readonly y: number;
}

export type ScrollDirection = "up" | "down" | "left" | "right";

/** Something on screen in words, which the click finder turns into a point just before the step. */
export interface Described {
  readonly description: string;
}

export type DesktopCommand =
  | {
      readonly kind: "click";
      readonly at: Point | Described;
      readonly button: "left" | "right";
      readonly count: 1 | 2;
    }
  | { readonly kind: "move"; readonly at: Point | Described }
  | { readonly kind: "drag"; readonly from: Point; readonly to: Point }
  | {
      readonly kind: "scroll";
      readonly direction: ScrollDirection;
      readonly amount: number;
      readonly at: Point | undefined;
    }
  | { readonly kind: "type"; readonly text: string }
  | { readonly kind: "press"; readonly keyCode: number; readonly flags: number }
  | { readonly kind: "open"; readonly app: string }
  | { readonly kind: "wait"; readonly seconds: number }
  /** Moves TruHub's pill so its top centre is here; undefined puts it back above the front window. */
  | { readonly kind: "pill"; readonly at: Point | undefined }
  | { readonly kind: "ink"; readonly ink: Ink }
  | { readonly kind: "clear"; readonly id: number | undefined };

/** `#rrggbb`. Unset means the default: indigo ink, and white text on an indigo box. */
export interface InkColours {
  readonly color?: string | undefined;
  /** Text and labels only: the box behind the words. */
  readonly background?: string | undefined;
}

/** A mark drawn on the overlay, in screenshot pixels until the service maps it to points. */
export type Ink = InkColours &
  (
    | { readonly shape: "point"; readonly at: Point; readonly text: string | undefined }
    | { readonly shape: "text"; readonly at: Point; readonly text: string }
    | { readonly shape: "circle"; readonly at: Point; readonly radius: number }
    | { readonly shape: "arrow"; readonly from: Point; readonly to: Point }
    | {
        readonly shape: "highlight";
        readonly at: Point;
        readonly width: number;
        readonly height: number;
      }
  );

export interface ParsedLine {
  readonly line: string;
  readonly command: DesktopCommand;
}

export type ParseResult =
  | { readonly ok: true; readonly lines: ReadonlyArray<ParsedLine> }
  | { readonly ok: false; readonly line: number; readonly reason: string };

const DEFAULT_SCROLL = 5;

const NAMED_COLOURS: Readonly<Record<string, string>> = {
  black: "#000000",
  white: "#ffffff",
  gray: "#8e8e93",
  grey: "#8e8e93",
  red: "#ff3b30",
  orange: "#ff9500",
  yellow: "#ffcc00",
  gold: "#ffd700",
  green: "#34c759",
  lime: "#a4e400",
  teal: "#30b0c7",
  cyan: "#32ade6",
  blue: "#007aff",
  navy: "#1f3a93",
  indigo: "#4655e8",
  purple: "#af52de",
  violet: "#8e5cf7",
  magenta: "#ff2d92",
  pink: "#ff6fae",
  brown: "#a2845e",
};

function colour(token: string): string | undefined {
  const name = NAMED_COLOURS[token.toLowerCase()];
  if (name !== undefined) return name;
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(token)?.[1]?.toLowerCase();
  if (hex === undefined) return undefined;
  return hex.length === 3 ? `#${[...hex].map((c) => c + c).join("")}` : `#${hex}`;
}

const COLOUR_HINT = `a colour is a name (${Object.keys(NAMED_COLOURS).join(", ")}) or a hex such as #4655e8`;

/** What follows a mark's numbers and words: `[COLOUR]`, and for words `[on COLOUR]` too. */
function colours(tail: ReadonlyArray<string>, verb: string, words: boolean): InkColours | string {
  const on = tail.findIndex((token) => token.toLowerCase() === "on");
  const fore = on === -1 ? tail : tail.slice(0, on);
  const back = on === -1 ? [] : tail.slice(on + 1);
  if (on !== -1 && !words) return `${verb} takes one colour, not "on".`;
  if (fore.length > 1 || (on !== -1 && back.length !== 1)) {
    return words
      ? `${verb} ends with an optional COLOUR and an optional "on COLOUR", such as red on white.`
      : `${verb} ends with one optional colour.`;
  }
  const color = fore[0] === undefined ? undefined : colour(fore[0]);
  if (fore[0] !== undefined && color === undefined)
    return `unknown colour "${fore[0]}"; ${COLOUR_HINT}.`;
  const background = back[0] === undefined ? undefined : colour(back[0]);
  if (back[0] !== undefined && background === undefined)
    return `unknown colour "${back[0]}"; ${COLOUR_HINT}.`;
  return { color, background };
}

/** A leading JSON string and the tokens after it. */
function leadingString(rest: string): { text: string; tail: ReadonlyArray<string> } | undefined {
  const match = /^"(?:[^"\\]|\\.)*"/.exec(rest);
  if (match === null) return undefined;
  const text = quoted(match[0]);
  if (text === undefined) return undefined;
  const after = rest.slice(match[0].length);
  if (after !== "" && !/^\s/.test(after)) return undefined;
  const trimmed = after.trim();
  return { text, tail: trimmed === "" ? [] : trimmed.split(/\s+/) };
}

// macOS virtual key codes for the ANSI layout; CoreGraphics names keys by position, not by letter.
const KEY_CODES: Readonly<Record<string, number>> = {
  a: 0,
  s: 1,
  d: 2,
  f: 3,
  h: 4,
  g: 5,
  z: 6,
  x: 7,
  c: 8,
  v: 9,
  b: 11,
  q: 12,
  w: 13,
  e: 14,
  r: 15,
  y: 16,
  t: 17,
  "1": 18,
  "2": 19,
  "3": 20,
  "4": 21,
  "6": 22,
  "5": 23,
  "=": 24,
  "9": 25,
  "7": 26,
  "-": 27,
  "8": 28,
  "0": 29,
  "]": 30,
  o: 31,
  u: 32,
  "[": 33,
  i: 34,
  p: 35,
  return: 36,
  l: 37,
  j: 38,
  "'": 39,
  k: 40,
  ";": 41,
  "\\": 42,
  ",": 43,
  "/": 44,
  n: 45,
  m: 46,
  ".": 47,
  tab: 48,
  space: 49,
  "`": 50,
  delete: 51,
  escape: 53,
  f5: 96,
  f6: 97,
  f7: 98,
  f3: 99,
  f8: 100,
  f9: 101,
  f11: 103,
  f10: 109,
  f12: 111,
  home: 115,
  pageup: 116,
  "forward-delete": 117,
  f4: 118,
  end: 119,
  f2: 120,
  pagedown: 121,
  f1: 122,
  left: 123,
  right: 124,
  down: 125,
  up: 126,
};

const KEY_ALIASES: Readonly<Record<string, string>> = {
  enter: "return",
  esc: "escape",
  backspace: "delete",
  del: "forward-delete",
  plus: "=",
  minus: "-",
  comma: ",",
  period: ".",
  slash: "/",
};

const MODIFIER_FLAGS: Readonly<Record<string, number>> = {
  cmd: 0x100000,
  command: 0x100000,
  shift: 0x20000,
  ctrl: 0x40000,
  control: 0x40000,
  alt: 0x80000,
  opt: 0x80000,
  option: 0x80000,
  fn: 0x800000,
};

type Field =
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly reason: string };

function coordinate(token: string | undefined, limit: number, axis: "x" | "y"): Field {
  if (token === undefined || !/^\d+$/.test(token)) {
    return { ok: false, reason: `expected a whole-number ${axis}, got ${token ?? "nothing"}.` };
  }
  const value = Number(token);
  if (value >= limit) {
    return {
      ok: false,
      reason: `${axis} ${value} is outside the screenshot (width or height ${limit}).`,
    };
  }
  return { ok: true, value };
}

function point(tokens: ReadonlyArray<string>, start: number, bounds: Bounds): Point | string {
  const x = coordinate(tokens[start], bounds.width, "x");
  if (!x.ok) return x.reason;
  const y = coordinate(tokens[start + 1], bounds.height, "y");
  if (!y.ok) return y.reason;
  return { x: x.value, y: y.value };
}

/** The JSON string after the verb, which must be all that remains of the line. */
function quoted(rest: string): string | undefined {
  try {
    const value: unknown = JSON.parse(rest);
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

function parseKeys(spec: string): DesktopCommand | string {
  const parts = spec.toLowerCase().split("+");
  const keyName = parts.pop() ?? "";
  let flags = 0;
  for (const part of parts) {
    const flag = MODIFIER_FLAGS[part];
    if (flag === undefined) return `unknown modifier "${part}".`;
    flags |= flag;
  }
  const keyCode = KEY_CODES[KEY_ALIASES[keyName] ?? keyName];
  if (keyCode === undefined) return `unknown key "${keyName}".`;
  return { kind: "press", keyCode, flags };
}

export interface Bounds {
  readonly width: number;
  readonly height: number;
}

function parseLine(line: string, bounds: Bounds): DesktopCommand | string {
  const verb = line.split(/\s+/, 1)[0]!.toLowerCase();
  const rest = line.slice(verb.length).trim();
  const tokens = rest === "" ? [] : rest.split(/\s+/);
  const exactly = (count: number) =>
    tokens.length === count ? undefined : `${verb} takes ${count} numbers, got ${tokens.length}.`;

  switch (verb) {
    case "click":
    case "double-click":
    case "right-click":
    case "move": {
      let at: Point | Described | string;
      if (rest.startsWith('"')) {
        const words = leadingString(rest);
        if (words === undefined || words.tail.length > 0 || words.text.trim() === "") {
          return `${verb} takes X Y, or what to ${verb === "move" ? "move to" : "click"} as one JSON string, such as ${verb} "the Send button".`;
        }
        at = { description: words.text.trim() };
      } else {
        const wrong = exactly(2);
        if (wrong) return wrong;
        at = point(tokens, 0, bounds);
      }
      if (typeof at === "string") return at;
      if (verb === "move") return { kind: "move", at };
      return {
        kind: "click",
        at,
        button: verb === "right-click" ? "right" : "left",
        count: verb === "double-click" ? 2 : 1,
      };
    }
    case "drag": {
      const wrong = exactly(4);
      if (wrong) return wrong;
      const from = point(tokens, 0, bounds);
      if (typeof from === "string") return from;
      const to = point(tokens, 2, bounds);
      if (typeof to === "string") return to;
      return { kind: "drag", from, to };
    }
    case "scroll": {
      const direction = tokens[0]?.toLowerCase();
      if (
        direction !== "up" &&
        direction !== "down" &&
        direction !== "left" &&
        direction !== "right"
      ) {
        return "scroll takes up, down, left or right first.";
      }
      const numbers = tokens.slice(1);
      if (
        numbers.length !== 0 &&
        numbers.length !== 1 &&
        numbers.length !== 2 &&
        numbers.length !== 3
      ) {
        return "scroll takes a direction, then an optional amount, then an optional X Y.";
      }
      const hasAmount = numbers.length === 1 || numbers.length === 3;
      const amountToken = hasAmount ? numbers[0]! : undefined;
      if (amountToken !== undefined && !/^\d+$/.test(amountToken)) {
        return `scroll amount must be a whole number, got ${amountToken}.`;
      }
      const amount = amountToken === undefined ? DEFAULT_SCROLL : Number(amountToken);
      if (amount < 1) return "scroll amount must be at least 1.";
      let at: Point | undefined;
      if (numbers.length >= 2) {
        const found = point(numbers, hasAmount ? 1 : 0, bounds);
        if (typeof found === "string") return found;
        at = found;
      }
      return { kind: "scroll", direction, amount, at };
    }
    case "type": {
      const text = quoted(rest);
      if (text === undefined) return 'type takes one JSON string, such as type "hello\\n".';
      if (text.length === 0) return "type needs some text.";
      return { kind: "type", text };
    }
    case "press": {
      if (tokens.length !== 1) return "press takes one key chord, such as press cmd+shift+t.";
      return parseKeys(tokens[0]!);
    }
    case "open": {
      const app = quoted(rest)?.trim();
      if (!app) return 'open takes an app name as a JSON string, such as open "Safari".';
      return { kind: "open", app };
    }
    case "wait": {
      const seconds = Number(tokens[0]);
      if (tokens.length !== 1 || !Number.isFinite(seconds) || seconds < 0) {
        return "wait takes a number of seconds, such as wait 1.5.";
      }
      return { kind: "wait", seconds };
    }
    case "pill": {
      if (tokens.length === 1 && tokens[0]!.toLowerCase() === "home") {
        return { kind: "pill", at: undefined };
      }
      if (tokens.length !== 2) return "pill takes X Y, or home to put it back.";
      const at = point(tokens, 0, bounds);
      if (typeof at === "string") return at;
      return { kind: "pill", at };
    }
    case "point":
    case "text": {
      const match = /^(\S+)\s+(\S+)(?:\s+(.+))?$/.exec(rest);
      const at = match ? point([match[1]!, match[2]!], 0, bounds) : `${verb} takes X Y first.`;
      if (typeof at === "string") return at;
      const after = match?.[3];
      const words = after?.startsWith('"') ? leadingString(after) : undefined;
      if (after?.startsWith('"') && words === undefined) {
        return `${verb}'s words must be one JSON string, such as ${verb} 10 20 "Save".`;
      }
      const tail = words?.tail ?? (after === undefined ? [] : after.split(/\s+/));
      if (verb === "text" && !words?.text) {
        return 'text takes X Y and a JSON string, such as text 10 20 "Click here".';
      }
      if (verb === "point" && words === undefined && tail.some((t) => t.toLowerCase() === "on")) {
        return 'point takes "on COLOUR" only after its label.';
      }
      const paint = colours(tail, verb, words !== undefined);
      if (typeof paint === "string") return paint;
      if (verb === "point") {
        return { kind: "ink", ink: { shape: "point", at, text: words?.text, ...paint } };
      }
      return { kind: "ink", ink: { shape: "text", at, text: words!.text, ...paint } };
    }
    case "circle": {
      if (tokens.length < 3) return exactly(3)!;
      const at = point(tokens, 0, bounds);
      if (typeof at === "string") return at;
      const radius = Number(tokens[2]);
      if (!Number.isFinite(radius) || radius <= 0) return "circle radius must be above 0.";
      const paint = colours(tokens.slice(3), verb, false);
      if (typeof paint === "string") return paint;
      return { kind: "ink", ink: { shape: "circle", at, radius, ...paint } };
    }
    case "arrow": {
      if (tokens.length < 4) return exactly(4)!;
      const from = point(tokens, 0, bounds);
      if (typeof from === "string") return from;
      const to = point(tokens, 2, bounds);
      if (typeof to === "string") return to;
      const paint = colours(tokens.slice(4), verb, false);
      if (typeof paint === "string") return paint;
      return { kind: "ink", ink: { shape: "arrow", from, to, ...paint } };
    }
    case "highlight": {
      if (tokens.length < 4) return exactly(4)!;
      const at = point(tokens, 0, bounds);
      if (typeof at === "string") return at;
      const width = Number(tokens[2]);
      const height = Number(tokens[3]);
      if (!(width > 0) || !(height > 0)) return "highlight width and height must be above 0.";
      const paint = colours(tokens.slice(4), verb, false);
      if (typeof paint === "string") return paint;
      return { kind: "ink", ink: { shape: "highlight", at, width, height, ...paint } };
    }
    case "clear": {
      if (tokens.length === 0) return { kind: "clear", id: undefined };
      const id = /^#?(\d+)$/.exec(tokens[0] ?? "")?.[1];
      if (tokens.length !== 1 || id === undefined)
        return "clear takes nothing, or one mark id such as clear #3.";
      return { kind: "clear", id: Number(id) };
    }
    default:
      return `unknown command "${verb}".`;
  }
}

/** Parses every line before any runs, so one bad line runs nothing. Blank lines are skipped. */
export function parseCommands(source: string, bounds: Bounds): ParseResult {
  const lines: Array<ParsedLine> = [];
  const raw = source.split(/\r?\n/);
  for (let index = 0; index < raw.length; index++) {
    const line = raw[index]!.trim();
    if (line === "") continue;
    const command = parseLine(line, bounds);
    if (typeof command === "string") return { ok: false, line: index + 1, reason: command };
    lines.push({ line, command });
  }
  if (lines.length === 0) return { ok: false, line: 1, reason: "no commands." };
  return { ok: true, lines };
}
