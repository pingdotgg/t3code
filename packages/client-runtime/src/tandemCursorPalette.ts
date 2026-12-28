import { TANDEM_CURSOR_DEFAULT_COLOR } from "@t3tools/contracts/desktopControl";

/** Every shade of the agent cursor, from the one colour the user picks. */
export interface TandemCursorPalette {
  readonly main: string;
  /** Upper bevel and orbiting arc. */
  readonly hi: string;
  /** Glass refraction and the ripple on dark backdrops. */
  readonly pale: string;
  /** Shadow side and the ripple on light backdrops. */
  readonly deep: string;
  /** Outer contrast edge on white. */
  readonly rimDark: string;
  /** Warm underside of the orb. */
  readonly bounce: string;
  /** The live dot in the named pointer's tag. */
  readonly dot: string;
}

type Hsl = readonly [h: number, s: number, l: number];

const rgbToHsl = (r: number, g: number, b: number): Hsl => {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h =
    max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, s, l];
};

const clamp = (value: number) => Math.max(0, Math.min(1, value));

const hslToHex = (hue: number, saturation: number, lightness: number) => {
  const h = ((hue % 360) + 360) % 360;
  const s = clamp(saturation);
  const l = clamp(lightness);
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const [r, g, b] =
    h < 60
      ? [c, x, 0]
      : h < 120
        ? [x, c, 0]
        : h < 180
          ? [0, c, x]
          : h < 240
            ? [0, x, c]
            : h < 300
              ? [x, 0, c]
              : [c, 0, x];
  const byte = (v: number) =>
    Math.round((v + m) * 255)
      .toString(16)
      .padStart(2, "0");
  return `#${byte(r)}${byte(g)}${byte(b)}`;
};

/** The design's derivation; native/desktop-control/CursorStyle.swift is its macOS twin. */
export const tandemCursorPalette = (color: string): TandemCursorPalette => {
  const main = (/^#[0-9a-f]{6}$/i.test(color) ? color : TANDEM_CURSOR_DEFAULT_COLOR).toLowerCase();
  const channel = (at: number) => Number.parseInt(main.slice(at, at + 2), 16) / 255;
  const [h, s, l] = rgbToHsl(channel(1), channel(3), channel(5));
  return {
    main,
    hi: hslToHex(h, Math.min(1, s * 1.04), Math.min(0.8, l + 0.12)),
    pale: hslToHex(h, Math.min(1, s * 0.92), Math.min(0.91, l + 0.25)),
    deep: hslToHex(h, Math.min(1, s * 1.06), Math.max(0.24, l - 0.16)),
    rimDark: hslToHex(h, Math.min(1, s * 0.95), Math.max(0.15, l - 0.28)),
    bounce: hslToHex(h + 24, Math.min(1, s * 1.02), Math.min(0.66, l + 0.03)),
    dot: s < 0.15 ? "#e2e8f0" : hslToHex(h - 50, Math.min(1, Math.max(0.65, s)), 0.72),
  };
};
