/** Reads `F63`, `#ff6b35`, or `FF6B35` as a lowercase `#rrggbb` colour. */
export function parseProjectIconHexColor(input: string): `#${string}` | null {
  const digits = input.trim().replace(/^#/, "").toLowerCase();
  if (/^[0-9a-f]{6}$/.test(digits)) return `#${digits}`;
  if (/^[0-9a-f]{3}$/.test(digits)) {
    return `#${Array.from(digits, (digit) => digit + digit).join("")}`;
  }
  return null;
}

type Rgb = readonly [number, number, number];

const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const fromLinear = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

function rgbToOklab([r, g, b]: Rgb): Rgb {
  const [lr, lg, lb] = [toLinear(r), toLinear(g), toLinear(b)];
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

function oklabToLinearRgb([L, a, b]: Rgb): Rgb {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

const inGamut = (rgb: Rgb) => rgb.every((c) => c >= -1e-4 && c <= 1 + 1e-4);

/**
 * Keeps a colour's OKLCH hue and chroma but clamps its lightness into [min, max], the same
 * clamp web applies in CSS with `oklch(from …)`. Chroma drops only as far as sRGB needs.
 */
export function clampHexLightness(
  hex: `#${string}`,
  bounds: { readonly min?: number; readonly max?: number },
): `#${string}` {
  const value = Number.parseInt(hex.slice(1), 16);
  const [L, a, b] = rgbToOklab([
    ((value >> 16) & 255) / 255,
    ((value >> 8) & 255) / 255,
    (value & 255) / 255,
  ]);
  const lightness = Math.min(bounds.max ?? 1, Math.max(bounds.min ?? 0, L));
  if (lightness === L) return hex;
  const chroma = Math.hypot(a, b);
  const hue = Math.atan2(b, a);
  const at = (c: number) => oklabToLinearRgb([lightness, c * Math.cos(hue), c * Math.sin(hue)]);
  let low = 0;
  let high = chroma;
  if (!inGamut(at(high))) {
    for (let step = 0; step < 20; step++) {
      const mid = (low + high) / 2;
      if (inGamut(at(mid))) low = mid;
      else high = mid;
    }
    high = low;
  }
  return `#${at(high)
    .map((c) =>
      Math.round(Math.min(1, Math.max(0, fromLinear(Math.min(1, Math.max(0, c))))) * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}
