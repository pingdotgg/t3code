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
export type MoveSpeedPreset = "balanced" | "deliberate" | "fast";
export type RasterTool =
  | "pen"
  | "pen2"
  | "pen3"
  | "pen4"
  | "pen5"
  | "pen6"
  | "pen7"
  | "marker"
  | "eraser";

export type DesktopCommand =
  | {
      readonly kind: "click";
      /** Undefined means click in place at the agent cursor's current location. */
      readonly at: Point | Described | undefined;
      readonly button: MouseButton;
      readonly count: 1 | 2;
    }
  /** `ms` sets duration; `preset` or `speed` (pt/s) overrides pace; `relativeX`/`relativeY` for +/- offsets. */
  | {
      readonly kind: "move";
      readonly at: Point | Described;
      readonly ms?: number;
      readonly preset?: MoveSpeedPreset;
      readonly speed?: number;
      readonly relativeX?: boolean;
      readonly relativeY?: boolean;
    }
  /** Sets the default pointer speed preset for subsequent moves (`balanced` = 5200, `deliberate` = 2600, `fast` = immediate). */
  | { readonly kind: "speed"; readonly preset: MoveSpeedPreset }
  /** Sets the agent cursor tilt in degrees (-360..360). */
  | { readonly kind: "angle"; readonly degrees: number }
  | { readonly kind: "drag"; readonly from: Point; readonly to: Point }
  | {
      readonly kind: "scroll";
      readonly direction: ScrollDirection;
      readonly amount: number;
      readonly at: Point | undefined;
      readonly pixels?: boolean;
    }
  | { readonly kind: "type"; readonly text: string }
  | { readonly kind: "press"; readonly keyCode: number; readonly flags: number }
  | { readonly kind: "open"; readonly app: string }
  | { readonly kind: "wait"; readonly seconds: number }
  /** Moves Tandem's pill so its top centre is here; undefined puts it back above the front window. */
  | { readonly kind: "pill"; readonly at: Point | undefined }
  | { readonly kind: "ink"; readonly ink: Ink }
  /** Freehand physics-brushed raster ink (`pen`..`pen7`, `marker`, `eraser`). */
  | {
      readonly kind: "raster";
      readonly tool: RasterTool;
      readonly phase: "stroke" | "continue" | "up";
      readonly points: ReadonlyArray<Point>;
      readonly color?: string;
      readonly size?: number;
      readonly speed?: number;
    }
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
  /** Shows a floating countdown pill with Tab-to-continue, or cancels a pending review. */
  | {
      readonly kind: "confirm";
      readonly cancel?: boolean;
      readonly seconds: number;
      readonly at: Point;
      readonly label: string;
    };

/** `#rrggbb`, `#rrggbbaa`, or a semantic AppKit colour name (`primary`, `accent`, etc.). */
export interface InkColours {
  readonly color?: string | undefined;
  /** Fill colour for closed vector shapes (`rect`, `box`, `circle`). */
  readonly fill?: string | undefined;
  /** Text and labels only: the box behind the words, or a platter's tint (`none` for clear glass). */
  readonly background?: string | undefined;
}

/** How any mark may be drawn, besides its colours. Sizes are screenshot pixels. */
export interface InkStyle extends InkColours {
  /** A name the agent gives the mark; drawing another with the same name replaces it. */
  readonly name?: string | undefined;
  /** Line width. */
  readonly stroke?: number | undefined;
  /** Labels: Dynamic Type text style, font size, font family, weight, and the width the words wrap at. */
  readonly textStyle?: string | undefined;
  readonly size?: number | undefined;
  readonly font?: string | undefined;
  readonly bold?: boolean | undefined;
  /** Text and labels without a box: a thick contrasting outline, readable over anything. */
  readonly outline?: boolean | undefined;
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
    | {
        /** Words on a glass card the helper sizes and places beside the anchor, never over it. */
        readonly shape: "callout";
        readonly at: Point;
        readonly width: number;
        readonly height: number;
        readonly text: string;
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

const SEMANTIC_COLOURS = new Set([
  "primary",
  "secondary",
  "tertiary",
  "quaternary",
  "primaryfill",
  "secondaryfill",
  "tertiaryfill",
  "quaternaryfill",
  "accent",
  "link",
  "separator",
  "placeholder",
]);

const TEXT_STYLES: Readonly<Record<string, string>> = {
  largetitle: "largeTitle",
  title1: "title1",
  title2: "title2",
  title3: "title3",
  headline: "headline",
  body: "body",
  callout: "callout",
  subheadline: "subheadline",
  footnote: "footnote",
  caption1: "caption1",
  caption2: "caption2",
};

function colour(token: string): string | undefined {
  const lower = token.toLowerCase();
  if (SEMANTIC_COLOURS.has(lower)) return lower;
  const name = NAMED_COLOURS[lower];
  if (name !== undefined) return name;
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(token)?.[1]?.toLowerCase();
  if (hex === undefined) return undefined;
  return hex.length === 3 ? `#${[...hex].map((c) => c + c).join("")}` : `#${hex}`;
}

const COLOUR_HINT = `a colour is a name (${Object.keys(NAMED_COLOURS).join(", ")}, primary, secondary, accent, etc.) or a hex such as #4655e8 or #4655e880`;

/** The options a mark takes after its numbers and words. */
interface StyleOptions {
  /** `on COLOUR`: the box behind words. */
  readonly on?: boolean;
  /** `tint COLOUR|none`: a platter's fill. */
  readonly tint?: boolean;
  /** `fill COLOUR`: closed shape interior fill. */
  readonly fill?: boolean;
  /** `width N`: line width. */
  readonly stroke?: boolean;
  /** `style STYLE`, `size N`, `font "NAME"`, `bold`/`emphasized`, `wrap N`. */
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
  let fill: string | undefined;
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
      background =
        word === "tint" && next?.toLowerCase() === "none"
          ? "none"
          : next === undefined
            ? undefined
            : colour(next);
      if (background === undefined) return `"${word}" takes a colour; ${COLOUR_HINT}.`;
      i++;
    } else if (word === "on" || word === "tint") {
      return allowed.on || allowed.tint
        ? `${verb} takes "${allowed.on ? "on" : "tint"} COLOUR", not "${word}".`
        : `${verb} takes one colour, not "${word}".`;
    } else if (word === "fill" && allowed.fill) {
      if (fill !== undefined) return `${verb} takes one "fill" colour.`;
      fill = next === undefined ? undefined : colour(next);
      if (fill === undefined) return `"fill" takes a colour; ${COLOUR_HINT}.`;
      i++;
    } else if (word === "stroke" && allowed.stroke) {
      if (color !== undefined) return `${verb} takes one stroke colour.`;
      color = next === undefined ? undefined : colour(next);
      if (color === undefined) return `"stroke" takes a colour; ${COLOUR_HINT}.`;
      i++;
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
    } else if (word === "style" && allowed.type) {
      const mapped = next === undefined ? undefined : TEXT_STYLES[next.toLowerCase()];
      if (mapped === undefined) {
        return `style takes one of: ${Object.values(TEXT_STYLES).join(", ")}.`;
      }
      out.textStyle = mapped;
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
    } else if ((word === "bold" || word === "emphasized") && allowed.type) {
      out.bold = true;
    } else if (word === "outline" && allowed.on) {
      out.outline = true;
    } else {
      if (color !== undefined) return `${verb} takes one colour; "${token}" is extra.`;
      color = colour(token);
      if (color === undefined) return `unknown colour or option "${token}"; ${COLOUR_HINT}.`;
    }
  }
  return {
    ...(color === undefined ? {} : { color }),
    ...(fill === undefined ? {} : { fill }),
    ...(background === undefined ? {} : { background }),
    ...out,
  };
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
  "right-cmd": 54,
  "right-shift": 60,
  "right-opt": 61,
  "right-ctrl": 62,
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
  "right-command": "right-cmd",
  right_cmd: "right-cmd",
  right_command: "right-cmd",
  right_shift: "right-shift",
  "right-option": "right-opt",
  "right-alt": "right-opt",
  right_opt: "right-opt",
  right_option: "right-opt",
  "right-control": "right-ctrl",
  right_ctrl: "right-ctrl",
  right_control: "right-ctrl",
};

const MODIFIER_FLAGS: Readonly<Record<string, number>> = {
  cmd: 0x100000,
  command: 0x100000,
  "right-cmd": 0x100000,
  "right-command": 0x100000,
  shift: 0x20000,
  "right-shift": 0x20000,
  ctrl: 0x40000,
  control: 0x40000,
  "right-ctrl": 0x40000,
  "right-control": 0x40000,
  alt: 0x80000,
  opt: 0x80000,
  option: 0x80000,
  "right-alt": 0x80000,
  "right-opt": 0x80000,
  "right-option": 0x80000,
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

const SPEED_PRESETS = new Set<MoveSpeedPreset>(["balanced", "deliberate", "fast"]);

const RASTER_TOOLS: Readonly<Record<string, RasterTool>> = {
  pen: "pen",
  pen2: "pen2",
  pen3: "pen3",
  pen4: "pen4",
  pen5: "pen5",
  pen6: "pen6",
  pen7: "pen7",
  marker: "marker",
  bg: "marker",
  eraser: "eraser",
  erase: "eraser",
};

function moveAxis(
  token: string | undefined,
  limit: number,
  axis: "x" | "y",
):
  | { readonly ok: true; readonly value: number; readonly relative: boolean }
  | { readonly ok: false; readonly reason: string } {
  if (token !== undefined && /^[+-]\d+$/.test(token)) {
    return { ok: true, value: Number(token), relative: true };
  }
  const abs = coordinate(token, limit, axis);
  return abs.ok ? { ok: true, value: abs.value, relative: false } : abs;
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
      if (verb !== "move" && tokens.length === 0) {
        return {
          kind: "click",
          at: undefined,
          button: verb === "right-click" ? "right" : verb === "middle-click" ? "middle" : "left",
          count: verb === "double-click" ? 2 : 1,
        };
      }
      let at: Point | Described | string;
      let relativeX = false;
      let relativeY = false;
      if (rest.startsWith('"')) {
        const words = leadingString(rest);
        if (words === undefined || words.tail.length > 0 || words.text.trim() === "") {
          return `${verb} takes X Y, or what to ${verb === "move" ? "move to" : "click"} as one JSON string, such as ${verb} "the Send button".`;
        }
        at = { description: words.text.trim() };
      } else if (verb === "move" && (tokens.length === 2 || tokens.length === 3)) {
        const mx = moveAxis(tokens[0], bounds.width, "x");
        if (!mx.ok) return mx.reason;
        const my = moveAxis(tokens[1], bounds.height, "y");
        if (!my.ok) return my.reason;
        relativeX = mx.relative;
        relativeY = my.relative;
        at = { x: mx.value, y: my.value };
        if (tokens.length === 3) {
          const third = tokens[2]!.toLowerCase();
          if (SPEED_PRESETS.has(third as MoveSpeedPreset)) {
            return {
              kind: "move",
              at,
              preset: third as MoveSpeedPreset,
              ...(relativeX ? { relativeX: true } : {}),
              ...(relativeY ? { relativeY: true } : {}),
            };
          }
          if (third.startsWith("@")) {
            const speed = Number(third.slice(1));
            if (!Number.isFinite(speed) || speed < 1) {
              return "move @SPEED must be at least 1 point per second.";
            }
            return {
              kind: "move",
              at,
              speed,
              ...(relativeX ? { relativeX: true } : {}),
              ...(relativeY ? { relativeY: true } : {}),
            };
          }
          const ms = Number(tokens[2]);
          if (!Number.isFinite(ms) || ms < 0) return "move's last number is milliseconds, from 0.";
          return {
            kind: "move",
            at,
            ms,
            ...(relativeX ? { relativeX: true } : {}),
            ...(relativeY ? { relativeY: true } : {}),
          };
        }
      } else {
        const wrong = exactly(2);
        if (wrong) return wrong;
        at = point(tokens, 0, bounds);
      }
      if (typeof at === "string") return at;
      if (verb === "move") {
        return {
          kind: "move",
          at,
          ...(relativeX ? { relativeX: true } : {}),
          ...(relativeY ? { relativeY: true } : {}),
        };
      }
      return {
        kind: "click",
        at,
        button: verb === "right-click" ? "right" : verb === "middle-click" ? "middle" : "left",
        count: verb === "double-click" ? 2 : 1,
      };
    }
    case "speed": {
      const preset = tokens[0]?.toLowerCase() as MoveSpeedPreset | undefined;
      if (tokens.length !== 1 || preset === undefined || !SPEED_PRESETS.has(preset)) {
        return "speed takes balanced, deliberate, or fast.";
      }
      return { kind: "speed", preset };
    }
    case "angle": {
      const degrees = Number(tokens[0]);
      if (tokens.length !== 1 || !Number.isFinite(degrees) || Math.abs(degrees) > 360) {
        return "angle takes degrees between -360 and 360.";
      }
      return { kind: "angle", degrees };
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
      let pixels = false;
      let amount = DEFAULT_SCROLL;
      if (amountToken !== undefined) {
        const pxMatch = /^(\d+)px$/i.exec(amountToken);
        if (pxMatch !== null) {
          pixels = true;
          amount = Number(pxMatch[1]);
        } else if (/^\d+$/.test(amountToken)) {
          amount = Number(amountToken);
        } else {
          return `scroll amount must be a whole number, got ${amountToken}.`;
        }
      }
      if (amount < 1) return "scroll amount must be at least 1.";
      let at: Point | undefined;
      if (numbers.length >= 2) {
        const found = point(numbers, hasAmount ? 1 : 0, bounds);
        if (typeof found === "string") return found;
        at = found;
      }
      return { kind: "scroll", direction, amount, at, ...(pixels ? { pixels: true } : {}) };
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
    case "callout": {
      const match = /^(\S+)\s+(\S+)(?:\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?))?\s+(".*)$/.exec(rest);
      const usage =
        'callout takes X Y, an optional W H of the thing it is about, then a JSON string, such as callout 400 220 120 24 "Waiting on review".';
      if (!match) return usage;
      const at = point([match[1]!, match[2]!], 0, bounds);
      if (typeof at === "string") return at;
      const tail = splitWords(match[5]!);
      const said = tail?.[0] === undefined ? undefined : quoted(tail[0]);
      if (tail === undefined || said === undefined) return usage;
      const paint = style(tail.slice(1), verb, { type: true, tint: true, corner: true });
      if (typeof paint === "string") return paint;
      const width = match[3] === undefined ? 0 : Number(match[3]);
      const height = match[4] === undefined ? 0 : Number(match[4]);
      return { kind: "ink", ink: { shape: "callout", at, width, height, text: said, ...paint } };
    }
    case "circle":
    case "arc": {
      const count = verb === "circle" ? 3 : 5;
      if (tokens.length < count) return exactly(count)!;
      const at = point(tokens, 0, bounds);
      if (typeof at === "string") return at;
      const radius = Number(tokens[2]);
      if (!Number.isFinite(radius) || radius <= 0) return `${verb} radius must be above 0.`;
      const paint = style(tokens.slice(count), verb, {
        stroke: true,
        fill: verb === "circle",
      });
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
    case "box":
    case "platter": {
      if (tokens.length < 4) return exactly(4)!;
      const at = point(tokens, 0, bounds);
      if (typeof at === "string") return at;
      const width = Number(tokens[2]);
      const height = Number(tokens[3]);
      if (!(width > 0) || !(height > 0)) return `${verb} width and height must be above 0.`;
      const tail = splitWords(tokens.slice(4).join(" "));
      if (tail === undefined) return `${verb}'s options are words, colours and numbers.`;
      const shape = verb === "box" ? "rect" : verb;
      const paint = style(tail, verb, {
        stroke: shape !== "platter",
        fill: shape === "rect",
        tint: shape === "platter",
        corner: shape === "platter",
      });
      if (typeof paint === "string") return paint;
      return { kind: "ink", ink: { shape, at, width, height, ...paint } };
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
      if (tokens.length === 1 && tokens[0]!.toLowerCase() === "cancel") {
        return { kind: "confirm", cancel: true, seconds: 0, at: { x: 0, y: 0 }, label: "" };
      }
      const seconds = Number(tokens[0]);
      if (tokens.length < 3 || !Number.isFinite(seconds) || seconds <= 0) {
        return 'confirm takes SECONDS X Y and an optional JSON label, such as confirm 2 400 300 "Send", or confirm cancel.';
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
    default: {
      const rasterTool = RASTER_TOOLS[verb];
      if (rasterTool !== undefined) {
        if (tokens.length === 0) {
          return `${verb} takes coordinates or "up", such as ${verb} red 10 20 80 60.`;
        }
        if (tokens[0]!.toLowerCase() === "up") {
          if (tokens.length === 1) {
            return { kind: "raster", tool: rasterTool, phase: "up", points: [] };
          }
          if (tokens.length !== 3) return `${verb} up takes nothing or one X Y point.`;
          const upPoint = point(tokens, 1, bounds);
          if (typeof upPoint === "string") return upPoint;
          return { kind: "raster", tool: rasterTool, phase: "up", points: [upPoint] };
        }
        let color: string | undefined;
        let size: number | undefined;
        let speed: number | undefined;
        let phase: "stroke" | "continue" = "stroke";
        const work = [...tokens];
        if (work.at(-1) === "+") {
          phase = "continue";
          work.pop();
        }
        let index = 0;
        while (index < work.length && !/^\d+$/.test(work[index]!)) {
          const token = work[index]!;
          const lower = token.toLowerCase();
          if (lower === "size") {
            const value = Number(work[index + 1]);
            if (!Number.isFinite(value) || value <= 0)
              return `${verb} size takes a number above 0.`;
            size = value;
            index += 2;
          } else if (token.startsWith("@")) {
            const value = Number(token.slice(1));
            if (!Number.isFinite(value) || value < 1 || value > 10_000) {
              return `${verb} @SPEED must be between 1 and 10000.`;
            }
            speed = value;
            index += 1;
          } else {
            if (rasterTool === "eraser") return `${verb} does not take a colour.`;
            if (color !== undefined) return `${verb} takes one colour; "${token}" is extra.`;
            color = colour(token);
            if (color === undefined) return `unknown colour or option "${token}"; ${COLOUR_HINT}.`;
            index += 1;
          }
        }
        const coords = work.slice(index);
        if (coords.length < 2 || coords.length % 2 !== 0) {
          return `${verb} takes one or more X Y points, such as ${verb} 10 20 80 60.`;
        }
        const points: Array<Point> = [];
        for (let i = 0; i < coords.length; i += 2) {
          const p = point(coords, i, bounds);
          if (typeof p === "string") return p;
          points.push(p);
        }
        return {
          kind: "raster",
          tool: rasterTool,
          phase,
          points,
          ...(color === undefined ? {} : { color }),
          ...(size === undefined ? {} : { size }),
          ...(speed === undefined ? {} : { speed }),
        };
      }
      return `unknown command "${verb}".`;
    }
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
