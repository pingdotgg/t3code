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

export type MouseButton = "left" | "right" | "middle";

export type DesktopCommand =
  | {
      readonly kind: "click";
      readonly at: Point | Described;
      readonly button: MouseButton;
      readonly count: 1 | 2;
    }
  /** `ms` sets how long the glide takes; unset is the usual pace. */
  | { readonly kind: "move"; readonly at: Point | Described; readonly ms?: number }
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
  /** Clears one mark by number or name, or every mark when both are unset. */
  | { readonly kind: "clear"; readonly id: number | undefined; readonly name?: string }
  /** Holds a mouse button or keys down until `release`, or the end of the batch. */
  | {
      readonly kind: "hold";
      readonly button?: MouseButton;
      readonly keyCode?: number;
      readonly flags: number;
    }
  | { readonly kind: "release" }
  /** One of macOS's system shortcuts, pressed with whatever keys the user set for it. */
  | { readonly kind: "hotkey"; readonly name: string; readonly id: number }
  /** Shows the user where the next action lands, with a label, and waits so they can stop it. */
  | {
      readonly kind: "confirm";
      readonly seconds: number;
      readonly at: Point;
      readonly label: string;
    };

/** `#rrggbb`. Unset means the default: indigo ink, and white text on an indigo box. */
export interface InkColours {
  readonly color?: string | undefined;
  /** Text and labels only: the box behind the words. */
  readonly background?: string | undefined;
}

/** How any mark may be drawn, besides its colours. Sizes are screenshot pixels. */
export interface InkStyle extends InkColours {
  /** A name the agent gives the mark; drawing another with the same name replaces it. */
  readonly name?: string | undefined;
  /** Line width. */
  readonly stroke?: number | undefined;
  /** Labels: font size, font family, weight, and the width the words wrap at. */
  readonly size?: number | undefined;
  readonly font?: string | undefined;
  readonly bold?: boolean | undefined;
  readonly wrap?: number | undefined;
  /** Platters: corner radius. */
  readonly corner?: number | undefined;
}

/** A mark drawn on the overlay, in screenshot pixels until the service maps it to points. */
export type Ink = InkStyle &
  (
    | { readonly shape: "point"; readonly at: Point; readonly text: string | undefined }
    | { readonly shape: "text"; readonly at: Point; readonly text: string }
    | { readonly shape: "circle"; readonly at: Point; readonly radius: number }
    | { readonly shape: "arrow"; readonly from: Point; readonly to: Point }
    | {
        readonly shape: "highlight" | "rect" | "platter";
        readonly at: Point;
        readonly width: number;
        readonly height: number;
      }
    | { readonly shape: "line"; readonly from: Point; readonly to: Point }
    | { readonly shape: "polyline"; readonly points: ReadonlyArray<Point> }
    | {
        readonly shape: "arc";
        readonly at: Point;
        readonly radius: number;
        /** Degrees, clockwise from 3 o'clock. */
        readonly start: number;
        readonly end: number;
      }
    | { readonly shape: "label"; readonly at: Point; readonly text: string }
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

/** The options a mark takes after its numbers and words. */
interface StyleOptions {
  /** `on COLOUR`: the box behind words. */
  readonly on?: boolean;
  /** `tint COLOUR`: a platter's fill. */
  readonly tint?: boolean;
  /** `width N`: line width. */
  readonly stroke?: boolean;
  /** `size N`, `font "NAME"`, `bold`, `wrap N`. */
  readonly type?: boolean;
  /** `radius N`: a platter's corners. */
  readonly corner?: boolean;
}

const NAME_PATTERN = /^[A-Za-z][\w-]{0,31}$/;

/**
 * What follows a mark's numbers and words: one optional colour, `id NAME`, and the options its
 * shape takes. Every mark takes `id NAME`; another mark with that name replaces it.
 */
function style(
  tail: ReadonlyArray<string>,
  verb: string,
  allowed: StyleOptions,
): InkStyle | string {
  let color: string | undefined;
  let background: string | undefined;
  const out: { -readonly [K in keyof InkStyle]: InkStyle[K] } = {};
  const positive = (token: string | undefined, option: string) => {
    const value = Number(token);
    return Number.isFinite(value) && value > 0
      ? value
      : `${verb} ${option} takes a number above 0.`;
  };
  for (let i = 0; i < tail.length; i++) {
    const token = tail[i]!;
    const word = token.toLowerCase();
    const next = tail[i + 1];
    if ((word === "on" && allowed.on) || (word === "tint" && allowed.tint)) {
      if (background !== undefined) return `${verb} takes one "${word}" colour.`;
      background = next === undefined ? undefined : colour(next);
      if (background === undefined) return `"${word}" takes a colour; ${COLOUR_HINT}.`;
      i++;
    } else if (word === "on" || word === "tint") {
      return allowed.on || allowed.tint
        ? `${verb} takes "${allowed.on ? "on" : "tint"} COLOUR", not "${word}".`
        : `${verb} takes one colour, not "${word}".`;
    } else if (word === "id") {
      if (next === undefined || !NAME_PATTERN.test(next)) {
        return "id takes a name of letters, digits, - and _, starting with a letter, such as id answer.";
      }
      out.name = next;
      i++;
    } else if (word === "width" && allowed.stroke) {
      const value = positive(next, "width");
      if (typeof value === "string") return value;
      out.stroke = value;
      i++;
    } else if (word === "radius" && allowed.corner) {
      const value = Number(next);
      if (!Number.isFinite(value) || value < 0) return `${verb} radius takes a number from 0.`;
      out.corner = value;
      i++;
    } else if ((word === "size" || word === "wrap") && allowed.type) {
      const value = positive(next, word);
      if (typeof value === "string") return value;
      out[word] = value;
      i++;
    } else if (word === "font" && allowed.type) {
      const name = next?.startsWith('"') ? quoted(next) : next;
      if (!name) return 'font takes a font name, such as font "Avenir Next".';
      out.font = name;
      i++;
    } else if (word === "bold" && allowed.type) {
      out.bold = true;
    } else {
      if (color !== undefined) return `${verb} takes one colour; "${token}" is extra.`;
      color = colour(token);
      if (color === undefined) return `unknown colour or option "${token}"; ${COLOUR_HINT}.`;
    }
  }
  return { color, background, ...out };
}

/** Splits a line into words, keeping each JSON string whole. Undefined if a string is broken. */
function splitWords(rest: string): ReadonlyArray<string> | undefined {
  const out: Array<string> = [];
  const pattern = /"(?:[^"\\]|\\.)*"(?=\s|$)|[^\s"]+(?=\s|$)/y;
  let at = 0;
  while (at < rest.length) {
    if (/\s/.test(rest[at]!)) {
      at++;
      continue;
    }
    pattern.lastIndex = at;
    const match = pattern.exec(rest);
    if (match === null) return undefined;
    out.push(match[0]);
    at = pattern.lastIndex;
  }
  return out;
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

const HELD_BUTTONS: Readonly<Record<string, MouseButton>> = {
  mouse: "left",
  "left-mouse": "left",
  "right-mouse": "right",
  "middle-mouse": "middle",
};

// macOS's symbolic hotkey ids (com.apple.symbolichotkeys), the set Skydive offers its agent.
const HOTKEYS: Readonly<Record<string, number>> = {
  focus_menu_bar: 7,
  focus_dock: 8,
  focus_next_window: 9,
  focus_toolbar: 10,
  focus_floating_window: 11,
  toggle_full_keyboard_access: 12,
  focus_next_control: 13,
  toggle_zoom: 15,
  zoom_in: 17,
  zoom_out: 19,
  invert_screen: 21,
  toggle_zoom_smoothing: 23,
  increase_contrast: 25,
  decrease_contrast: 26,
  focus_application_window: 27,
  screenshot: 28,
  screenshot_to_clipboard: 29,
  screenshot_region: 30,
  screenshot_region_to_clipboard: 31,
  mission_control: 32,
  application_windows: 33,
  show_desktop: 36,
  character_viewer: 50,
  toggle_dock_autohide: 52,
  focus_status_items: 57,
  toggle_voice_over: 59,
  previous_input_source: 60,
  next_input_source: 61,
  spotlight: 64,
  spotlight_window: 65,
  look_up_word: 70,
  space_left: 79,
  space_right: 81,
  help: 98,
};

function parseKeys(spec: string): DesktopCommand | string {
  const parts = spec.toLowerCase().split("+");
  const keyName = parts.pop() ?? "";
  let flags = 0;
  for (const part of parts) {
    const flag = MODIFIER_FLAGS[part];
    if (flag === undefined) return `unknown modifier "${part}".`;
    flags |= flag;
  }
  // Only modifiers, as hold uses: no key to tap.
  if (keyName === "" && parts.length > 0) return { kind: "press", keyCode: -1, flags };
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
    case "middle-click":
    case "move": {
      let at: Point | Described | string;
      if (rest.startsWith('"')) {
        const words = leadingString(rest);
        if (words === undefined || words.tail.length > 0 || words.text.trim() === "") {
          return `${verb} takes X Y, or what to ${verb === "move" ? "move to" : "click"} as one JSON string, such as ${verb} "the Send button".`;
        }
        at = { description: words.text.trim() };
      } else if (verb === "move" && tokens.length === 3) {
        const ms = Number(tokens[2]);
        if (!Number.isFinite(ms) || ms < 0) return "move's last number is milliseconds, from 0.";
        at = point(tokens, 0, bounds);
        if (typeof at === "string") return at;
        return { kind: "move", at, ms };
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
        button: verb === "right-click" ? "right" : verb === "middle-click" ? "middle" : "left",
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
      const keys = tokens.length === 1 ? parseKeys(tokens[0]!) : undefined;
      if (
        keys === undefined ||
        (typeof keys !== "string" && keys.kind === "press" && keys.keyCode < 0)
      ) {
        return "press takes one key chord, such as press cmd+shift+t.";
      }
      return keys;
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
    case "text":
    case "label": {
      const match = /^(\S+)\s+(\S+)(?:\s+(.+))?$/.exec(rest);
      const at = match ? point([match[1]!, match[2]!], 0, bounds) : `${verb} takes X Y first.`;
      if (typeof at === "string") return at;
      const after = match?.[3];
      const tail = after === undefined ? [] : splitWords(after);
      if (tail === undefined) {
        return `${verb}'s words must be one JSON string, such as ${verb} 10 20 "Save".`;
      }
      const said = tail[0]?.startsWith('"') ? quoted(tail[0]) : undefined;
      if (verb !== "point" && !said) {
        return `${verb} takes X Y and a JSON string, such as ${verb} 10 20 "Click here".`;
      }
      if (verb === "point" && said === undefined && tail.some((t) => t.toLowerCase() === "on")) {
        return 'point takes "on COLOUR" only after its label.';
      }
      const paint = style(said === undefined ? tail : tail.slice(1), verb, {
        on: said !== undefined,
        type: verb === "label",
      });
      if (typeof paint === "string") return paint;
      if (verb === "point") {
        return { kind: "ink", ink: { shape: "point", at, text: said, ...paint } };
      }
      return { kind: "ink", ink: { shape: verb, at, text: said!, ...paint } };
    }
    case "circle":
    case "arc": {
      const count = verb === "circle" ? 3 : 5;
      if (tokens.length < count) return exactly(count)!;
      const at = point(tokens, 0, bounds);
      if (typeof at === "string") return at;
      const radius = Number(tokens[2]);
      if (!Number.isFinite(radius) || radius <= 0) return `${verb} radius must be above 0.`;
      const paint = style(tokens.slice(count), verb, { stroke: true });
      if (typeof paint === "string") return paint;
      if (verb === "circle") return { kind: "ink", ink: { shape: "circle", at, radius, ...paint } };
      const start = Number(tokens[3]);
      const end = Number(tokens[4]);
      if (!Number.isFinite(start) || !Number.isFinite(end) || start === end) {
        return "arc takes X Y R START END, with START and END in degrees clockwise from 3 o'clock.";
      }
      return { kind: "ink", ink: { shape: "arc", at, radius, start, end, ...paint } };
    }
    case "arrow":
    case "line": {
      if (tokens.length < 4) return exactly(4)!;
      const from = point(tokens, 0, bounds);
      if (typeof from === "string") return from;
      const to = point(tokens, 2, bounds);
      if (typeof to === "string") return to;
      const paint = style(tokens.slice(4), verb, { stroke: true });
      if (typeof paint === "string") return paint;
      return { kind: "ink", ink: { shape: verb, from, to, ...paint } };
    }
    case "polyline": {
      const count = tokens.findIndex((token) => !/^\d+$/.test(token));
      const numbers = count === -1 ? tokens.length : count;
      if (numbers < 4 || numbers % 2 !== 0) {
        return "polyline takes two or more X Y points, such as polyline 10 10 50 40 90 10.";
      }
      const points: Array<Point> = [];
      for (let i = 0; i < numbers; i += 2) {
        const at = point(tokens, i, bounds);
        if (typeof at === "string") return at;
        points.push(at);
      }
      const paint = style(tokens.slice(numbers), verb, { stroke: true });
      if (typeof paint === "string") return paint;
      return { kind: "ink", ink: { shape: "polyline", points, ...paint } };
    }
    case "highlight":
    case "rect":
    case "platter": {
      if (tokens.length < 4) return exactly(4)!;
      const at = point(tokens, 0, bounds);
      if (typeof at === "string") return at;
      const width = Number(tokens[2]);
      const height = Number(tokens[3]);
      if (!(width > 0) || !(height > 0)) return `${verb} width and height must be above 0.`;
      const tail = splitWords(tokens.slice(4).join(" "));
      if (tail === undefined) return `${verb}'s options are words, colours and numbers.`;
      const paint = style(tail, verb, {
        stroke: verb !== "platter",
        tint: verb === "platter",
        corner: verb === "platter",
      });
      if (typeof paint === "string") return paint;
      return { kind: "ink", ink: { shape: verb, at, width, height, ...paint } };
    }
    case "clear": {
      if (tokens.length === 0 || (tokens.length === 1 && tokens[0]!.toLowerCase() === "all")) {
        return { kind: "clear", id: undefined };
      }
      const id = /^#?(\d+)$/.exec(tokens[0] ?? "")?.[1];
      if (tokens.length === 1 && id !== undefined) return { kind: "clear", id: Number(id) };
      if (tokens.length === 1 && NAME_PATTERN.test(tokens[0]!)) {
        return { kind: "clear", id: undefined, name: tokens[0]! };
      }
      return "clear takes nothing, one mark id such as clear #3, or a mark's name.";
    }
    case "hold": {
      if (tokens.length !== 1)
        return "hold takes one mouse button or key chord, such as hold mouse or hold cmd+shift.";
      const held = tokens[0]!.toLowerCase();
      const button = HELD_BUTTONS[held];
      if (button !== undefined) return { kind: "hold", button, flags: 0 };
      const parts = held.split("+");
      const last = parts.at(-1)!;
      const keys = MODIFIER_FLAGS[last] === undefined ? parseKeys(held) : parseKeys(`${held}+`);
      if (typeof keys === "string") return keys.replace("press", "hold");
      if (keys.kind !== "press") return "hold takes a mouse button or a key chord.";
      return {
        kind: "hold",
        ...(keys.keyCode < 0 ? {} : { keyCode: keys.keyCode }),
        flags: keys.flags,
      };
    }
    case "release": {
      if (tokens.length !== 0)
        return "release takes nothing; it lets go of every held key and button.";
      return { kind: "release" };
    }
    case "hotkey": {
      const name = tokens[0]?.toLowerCase().replaceAll("-", "_") ?? "";
      const id = HOTKEYS[name];
      if (tokens.length !== 1 || id === undefined) {
        return `hotkey takes one of: ${Object.keys(HOTKEYS).join(" ")}.`;
      }
      return { kind: "hotkey", name, id };
    }
    case "confirm": {
      const seconds = Number(tokens[0]);
      if (tokens.length < 3 || !Number.isFinite(seconds) || seconds <= 0) {
        return 'confirm takes SECONDS X Y and an optional JSON label, such as confirm 2 400 300 "Send".';
      }
      const at = point(tokens, 1, bounds);
      if (typeof at === "string") return at;
      const after = tokens.slice(3).join(" ");
      const label = after === "" ? "Continue" : quoted(after);
      if (label === undefined || label.trim() === "")
        return "confirm's label must be one JSON string.";
      return { kind: "confirm", seconds, at, label: label.trim() };
    }
    case "sleep": {
      const ms = tokens.length === 0 ? 32 : Number(tokens[0]);
      if (tokens.length > 1 || !Number.isFinite(ms) || ms < 0) {
        return "sleep takes milliseconds, such as sleep 250.";
      }
      return { kind: "wait", seconds: ms / 1000 };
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
