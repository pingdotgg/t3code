import type { BotAvatar, BotAvatarColor, BotAvatarShape } from "@t3tools/contracts";
import { msg } from "gt-react-native";

type Point = readonly [number, number];

export interface BotFaceEyes {
  readonly left: Point;
  readonly right: Point;
  readonly width: number;
  readonly height: number;
  /** Degrees; both eyes lean the same way, which reads as a curious glance. */
  readonly tilt: number;
}

export interface BotFaceGeometry {
  /** Paths filled with the cover color, in a 100×100 view box. */
  readonly body: ReadonlyArray<string>;
  readonly eyes: BotFaceEyes;
  readonly badge: Point;
}

const round = (value: number) => Math.round(value * 100) / 100;
const point = ([x, y]: Point) => `${round(x)} ${round(y)}`;

function toward(from: Point, to: Point, distance: number): Point {
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  const length = Math.hypot(dx, dy);
  const step = Math.min(distance, length / 2);
  return [from[0] + (dx / length) * step, from[1] + (dy / length) * step];
}

/** A closed polygon whose corners are softened by quadratic curves of `radius`. */
export function roundedPolygonPath(points: ReadonlyArray<Point>, radius: number): string {
  const count = points.length;
  const corners = points.map((corner, index) => ({
    start: toward(corner, points[(index + count - 1) % count]!, radius),
    corner,
    end: toward(corner, points[(index + 1) % count]!, radius),
  }));
  return `${corners
    .map(
      (entry, index) =>
        `${index === 0 ? "M" : "L"}${point(entry.start)} Q${point(entry.corner)} ${point(entry.end)}`,
    )
    .join(" ")} Z`;
}

function roundedRectPath(x: number, y: number, width: number, height: number, radius: number) {
  return roundedPolygonPath(
    [
      [x, y],
      [x + width, y],
      [x + width, y + height],
      [x, y + height],
    ],
    radius,
  );
}

function circlePath(cx: number, cy: number, r: number) {
  return `M${round(cx - r)} ${round(cy)} a${r} ${r} 0 1 0 ${r * 2} 0 a${r} ${r} 0 1 0 ${-r * 2} 0 Z`;
}

const EYE = { width: 11, height: 22, tilt: -7 } as const;
const eyes = (left: Point, right: Point): BotFaceEyes => ({ left, right, ...EYE });

export const BOT_FACE_GEOMETRY: Readonly<Record<BotAvatarShape, BotFaceGeometry>> = {
  // A plump pebble, fuller on the lower right.
  circle: {
    body: ["M50 7 C76 7 94 25 93 52 C92 78 74 94 49 93 C23 92 7 76 7 50 C7 24 25 7 50 7 Z"],
    eyes: eyes([37, 50], [61, 50]),
    badge: [84, 15],
  },
  // A cushion with two soft ears on top.
  squircle: {
    body: [circlePath(28, 27, 13), circlePath(72, 27, 13), roundedRectPath(11, 26, 78, 67, 28)],
    eyes: eyes([38, 60], [62, 60]),
    badge: [86, 20],
  },
  square: {
    body: [roundedRectPath(9, 9, 82, 82, 24)],
    eyes: eyes([38, 50], [62, 50]),
    badge: [86, 14],
  },
  hexagon: {
    body: [
      roundedPolygonPath(
        [
          [30, 8],
          [70, 8],
          [94, 50],
          [70, 92],
          [30, 92],
          [6, 50],
        ],
        14,
      ),
    ],
    eyes: eyes([38, 50], [62, 50]),
    badge: [80, 14],
  },
  diamond: {
    body: [
      roundedPolygonPath(
        [
          [50, 3],
          [97, 50],
          [50, 97],
          [3, 50],
        ],
        18,
      ),
    ],
    eyes: eyes([39, 51], [61, 51]),
    badge: [80, 18],
  },
  // A dome with a flared, rounded rim.
  bell: {
    body: [
      "M50 9 C70 9 82 26 82 47 L83 74 C84 80 89 82 92 85 Q96 93 87 93 L13 93 Q4 93 8 85 C11 82 16 80 17 74 L18 47 C18 26 30 9 50 9 Z",
    ],
    eyes: eyes([38, 55], [62, 55]),
    badge: [82, 14],
  },
};

/** A five-pointed star centred on `center`, for the primary bot's badge. */
export function starPath(center: Point, outer: number, inner = outer * 0.45): string {
  const vertices = Array.from({ length: 10 }, (_, index): Point => {
    const angle = -Math.PI / 2 + (index * Math.PI) / 5;
    const r = index % 2 === 0 ? outer : inner;
    return [center[0] + Math.cos(angle) * r, center[1] + Math.sin(angle) * r];
  });
  return `${vertices.map((vertex, index) => `${index === 0 ? "M" : "L"}${point(vertex)}`).join(" ")} Z`;
}

/** Matte tones that hold up on the dark screen surface. */
export const BOT_AVATAR_COLOR_HEX: Readonly<Record<BotAvatarColor, string>> = {
  gray: "#8E8E98",
  red: "#E2716A",
  orange: "#EB9156",
  amber: "#E6AD4E",
  yellow: "#E3C95C",
  lime: "#A8C95C",
  green: "#6DBE7B",
  emerald: "#4FBC98",
  teal: "#4CB2AE",
  cyan: "#56B6CF",
  sky: "#64A8E2",
  blue: "#6F91E8",
  indigo: "#8383E2",
  violet: "#9B7EE4",
  purple: "#B07ADC",
  fuchsia: "#CF77CC",
  pink: "#E27BAC",
  rose: "#E2708A",
  white: "#ECE9E2",
  black: "#2A2A31",
};

const FACE_HEX: Readonly<Partial<Record<BotAvatarColor, string>>> = {
  black: "#141418",
  white: "#F4F1E8",
};

export function botFaceHex(color: BotAvatarColor): string {
  return FACE_HEX[color] ?? BOT_AVATAR_COLOR_HEX[color];
}

function relativeLuminance(hex: string): number {
  const channels = [1, 3, 5].map((offset) => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

/** Obsidian eyes on light covers, ivory eyes on dark ones. */
export function defaultBotFaceColor(cover: BotAvatarColor): BotAvatarColor {
  return relativeLuminance(BOT_AVATAR_COLOR_HEX[cover]) < 0.12 ? "white" : "black";
}

export const BOT_AVATAR_SHAPES: ReadonlyArray<{
  readonly shape: BotAvatarShape;
  readonly label: string;
}> = [
  { shape: "circle", label: msg("Pebble", { $context: "bot face shape, a rounded pebble" }) },
  { shape: "squircle", label: msg("Buddy", { $context: "bot face shape, a cushion with ears" }) },
  { shape: "square", label: msg("Cushion", { $context: "bot face shape, a rounded square" }) },
  { shape: "hexagon", label: msg("Bean", { $context: "bot face shape, a softened hexagon" }) },
  { shape: "diamond", label: msg("Pillow", { $context: "bot face shape, a rounded diamond" }) },
  { shape: "bell", label: msg("Bell", { $context: "bot face shape, a rounded dome" }) },
];

export const BOT_AVATAR_SWATCHES: ReadonlyArray<{
  readonly color: BotAvatarColor;
  readonly label: string;
}> = [
  { color: "sky", label: msg("Sky", { $context: "bot avatar color" }) },
  { color: "indigo", label: msg("Indigo", { $context: "bot avatar color" }) },
  { color: "violet", label: msg("Violet", { $context: "bot avatar color" }) },
  { color: "pink", label: msg("Pink", { $context: "bot avatar color" }) },
  { color: "red", label: msg("Red", { $context: "bot avatar color" }) },
  { color: "orange", label: msg("Orange", { $context: "bot avatar color" }) },
  { color: "amber", label: msg("Amber", { $context: "bot avatar color" }) },
  { color: "lime", label: msg("Lime", { $context: "bot avatar color" }) },
  { color: "emerald", label: msg("Emerald", { $context: "bot avatar color" }) },
  { color: "teal", label: msg("Teal", { $context: "bot avatar color" }) },
  { color: "gray", label: msg("Gray", { $context: "bot avatar color" }) },
  { color: "black", label: msg("Black", { $context: "bot avatar color" }) },
];

export function botAvatarWithCover(avatar: BotAvatar, coverColor: BotAvatarColor): BotAvatar {
  return { ...avatar, coverColor, faceColor: defaultBotFaceColor(coverColor) };
}

export const DEFAULT_BOT_AVATAR: BotAvatar = {
  shape: "squircle",
  coverColor: "sky",
  faceColor: defaultBotFaceColor("sky"),
};
