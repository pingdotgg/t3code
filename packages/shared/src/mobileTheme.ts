import type { ProjectIconColor } from "@t3tools/contracts/project";
import { MAX_APPEARANCE_CONTRAST, MIN_APPEARANCE_CONTRAST } from "@t3tools/contracts/settings";
import {
  BUILT_IN_THEMES,
  T3_CHAT_THEME,
  T3_CODE_LIGHT_THEME_COLORS,
  T3_CODE_DARK_THEME_COLORS,
  getThemeColorsForAppearance,
  MOBILE_DEFAULT_THEME_ID,
  MOBILE_THEME_IDS as SHARED_MOBILE_THEME_IDS,
  RESERVED_THEME_IDS,
  THEME_COLOR_ROLES,
  type MobileThemeId as SharedMobileThemeId,
  type ThemeAppearance,
  type ThemeColorRole,
  type ThemeColors,
  type ThemeDefinition,
} from "@t3tools/shared/themePalettes";
import {
  STANDARD_THEME_PREVIEW_COLORS,
  type ThemePreviewColors,
} from "@t3tools/shared/themePreview";

export const PROJECT_ICON_COLORS: Record<ProjectIconColor, string> = {
  gray: "#6b7280",
  red: "#ef4444",
  orange: "#f97316",
  amber: "#f59e0b",
  yellow: "#eab308",
  lime: "#84cc16",
  green: "#22c55e",
  emerald: "#10b981",
  teal: "#14b8a6",
  cyan: "#06b6d4",
  sky: "#0ea5e9",
  blue: "#3b82f6",
  indigo: "#6366f1",
  violet: "#8b5cf6",
  purple: "#a855f7",
  fuchsia: "#d946ef",
  pink: "#ec4899",
  rose: "#f43f5e",
};

export const DEFAULT_MOBILE_THEME_ID = MOBILE_DEFAULT_THEME_ID;
export const MOBILE_THEME_IDS = [...SHARED_MOBILE_THEME_IDS, "material-you"] as const;
/** A theme the user added. The prefix keeps it apart from "t3-code" and "material-you". */
export type CustomMobileThemeId = `custom:${string}`;
export type MobileThemeId = SharedMobileThemeId | "material-you" | CustomMobileThemeId;
export type MobileThemeAppearance = ThemeAppearance;
export type MobileThemeMode = MobileThemeAppearance | "system";
export type MobileThemeIds = Readonly<Record<MobileThemeAppearance, MobileThemeId>>;

export const MOBILE_THEME_OPTIONS: ReadonlyArray<{
  readonly id: MobileThemeId;
  readonly label: string;
}> = [
  { id: DEFAULT_MOBILE_THEME_ID, label: "T3 Code" },
  { id: "material-you", label: "Material You" },
  ...BUILT_IN_THEMES.map((theme) => ({ id: theme.id as MobileThemeId, label: theme.label })),
];

export type MobileThemeVariable = keyof ReturnType<typeof createMobileThemeVariables>;
export type MobileThemeVariables = Readonly<Record<MobileThemeVariable, string>>;

type CustomThemes = ReadonlyArray<ThemeDefinition>;
const NO_CUSTOM_THEMES: CustomThemes = [];

export function customMobileThemeId(theme: { readonly id: string }): CustomMobileThemeId {
  return `custom:${theme.id}`;
}

function isCustomMobileThemeId(value: unknown): value is CustomMobileThemeId {
  return typeof value === "string" && value.startsWith("custom:");
}

export function isMobileThemeId(value: unknown): value is MobileThemeId {
  return isCustomMobileThemeId(value) || (MOBILE_THEME_IDS as readonly unknown[]).includes(value);
}

export function findCustomMobileTheme(
  themeId: MobileThemeId,
  customThemes: CustomThemes,
): ThemeDefinition | undefined {
  return customThemes.find((theme) => customMobileThemeId(theme) === themeId);
}

function customThemeColors(
  themeId: CustomMobileThemeId,
  appearance: MobileThemeAppearance,
  customThemes: CustomThemes,
): ThemeColors | null {
  const theme = findCustomMobileTheme(themeId, customThemes);
  return theme === undefined ? null : getThemeColorsForAppearance(theme, appearance);
}

/** The saved theme for one appearance, or the default when it is gone or has no such palette. */
function availableMobileThemeId(
  value: unknown,
  appearance: MobileThemeAppearance,
  customThemes: CustomThemes,
): MobileThemeId {
  if (!isMobileThemeId(value)) return DEFAULT_MOBILE_THEME_ID;
  return isCustomMobileThemeId(value) && !customThemeColors(value, appearance, customThemes)
    ? DEFAULT_MOBILE_THEME_ID
    : value;
}

export function mobileThemeAppearances(
  theme: ThemeDefinition,
): ReadonlyArray<MobileThemeAppearance> {
  return (["light", "dark"] as const).filter(
    (appearance) => getThemeColorsForAppearance(theme, appearance) !== null,
  );
}

function readSavedThemeColors(
  value: unknown,
  appearance: MobileThemeAppearance,
): ThemeColors | null {
  if (typeof value !== "object" || value === null) return null;
  const saved = value as Partial<Record<ThemeColorRole, unknown>>;
  const fallback = appearance === "dark" ? T3_CODE_DARK_THEME_COLORS : T3_CODE_LIGHT_THEME_COLORS;
  return Object.fromEntries(
    THEME_COLOR_ROLES.map((role) => {
      const color = saved[role];
      return [
        role,
        typeof color === "string" && OKLCH_PATTERN.test(color) ? color : fallback[role],
      ];
    }),
  ) as ThemeColors;
}

/**
 * Themes from this device's preferences, dropping unreadable ones. It runs at launch, so it only
 * checks the form colors are saved in instead of parsing CSS.
 */
export function readSavedMobileThemes(value: unknown): CustomThemes {
  if (!Array.isArray(value)) return NO_CUSTOM_THEMES;
  const themes: ThemeDefinition[] = [];
  for (const entry of value as ReadonlyArray<unknown>) {
    if (typeof entry !== "object" || entry === null) continue;
    const { id, label, appearance, colors, variants, managed } = entry as Record<string, unknown>;
    if (typeof id !== "string" || id === "" || RESERVED_THEME_IDS.has(id)) continue;
    if (typeof label !== "string" || (appearance !== "light" && appearance !== "dark")) continue;
    if (themes.some((theme) => theme.id === id)) continue;
    const base = readSavedThemeColors(colors, appearance);
    if (base === null) continue;
    const other = appearance === "light" ? "dark" : "light";
    const variant = readSavedThemeColors(
      typeof variants === "object" && variants !== null
        ? (variants as Record<string, unknown>)[other]
        : null,
      other,
    );
    themes.push({
      id,
      label,
      appearance,
      colors: base,
      ...(variant === null ? {} : { variants: { [other]: variant } }),
      ...(managed === true ? { managed: true } : {}),
    });
  }
  return themes;
}

export function normalizeMobileThemeMode(value: unknown): MobileThemeMode {
  return value === "light" || value === "dark" || value === "system" ? value : "system";
}

export function resolveMobileThemeIds(preferences: {
  readonly themeId?: unknown;
  readonly lightThemeId?: unknown;
  readonly darkThemeId?: unknown;
  readonly customThemes?: CustomThemes;
}): MobileThemeIds {
  const customThemes = preferences.customThemes ?? NO_CUSTOM_THEMES;
  return {
    light: availableMobileThemeId(
      preferences.lightThemeId ?? preferences.themeId,
      "light",
      customThemes,
    ),
    dark: availableMobileThemeId(
      preferences.darkThemeId ?? preferences.themeId,
      "dark",
      customThemes,
    ),
  };
}

/** Saves the added themes, uses `selected` where it has a palette, and leaves removed ones. */
export function customThemesPatch(
  preferences: Parameters<typeof resolveMobileThemeIds>[0],
  customThemes: CustomThemes,
  selected?: ThemeDefinition,
) {
  const themeIds = resolveMobileThemeIds({ ...preferences, customThemes });
  const themeIdFor = (appearance: MobileThemeAppearance) =>
    selected && mobileThemeAppearances(selected).includes(appearance)
      ? customMobileThemeId(selected)
      : themeIds[appearance];
  return {
    customThemes,
    lightThemeId: themeIdFor("light"),
    darkThemeId: themeIdFor("dark"),
  };
}

export function createMobileThemeSelectionPatch(
  themeIds: MobileThemeIds,
  activeAppearance: MobileThemeAppearance,
  selectedAppearance: MobileThemeAppearance,
  value: MobileThemeId,
) {
  const nextThemeIds: MobileThemeIds = {
    light: selectedAppearance === "light" ? value : themeIds.light,
    dark: selectedAppearance === "dark" ? value : themeIds.dark,
  };
  return {
    lightThemeId: nextThemeIds.light,
    darkThemeId: nextThemeIds.dark,
    themeId: nextThemeIds[activeAppearance],
  };
}

export function createMobileThemePairPatch(value: MobileThemeId) {
  return {
    lightThemeId: value,
    darkThemeId: value,
    themeId: value,
  };
}

const OKLCH_PATTERN =
  /^oklch\(\s*((?:\d+(?:\.\d*)?|\.\d+))\s+((?:\d+(?:\.\d*)?|\.\d+))\s+(-?(?:\d+(?:\.\d*)?|\.\d+))(?:\s*\/\s*((?:\d+(?:\.\d*)?|\.\d+)))?\s*\)$/;

function linearToSrgb(value: number): number {
  const converted = value <= 0.0031308 ? 12.92 * value : 1.055 * value ** (1 / 2.4) - 0.055;
  return Math.round(Math.min(1, Math.max(0, converted)) * 255);
}

function oklabToLinearSrgb(lightness: number, a: number, b: number) {
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ] as const;
}

function oklabToSrgb(lightness: number, a: number, b: number) {
  const [red, green, blue] = oklabToLinearSrgb(lightness, a, b);
  return [linearToSrgb(red), linearToSrgb(green), linearToSrgb(blue)] as const;
}

/** React Native does not accept OKLCH ColorValues, so palettes cross the app boundary as sRGB. */
export function themeColorToNativeColor(value: string): string {
  const match = OKLCH_PATTERN.exec(value);
  if (!match) return value;

  const lightness = Number(match[1]);
  const chroma = Number(match[2]);
  const hue = (Number(match[3]) * Math.PI) / 180;
  const alpha = match[4] === undefined ? 1 : Number(match[4]);
  const [red, green, blue] = oklabToSrgb(lightness, chroma * Math.cos(hue), chroma * Math.sin(hue));

  return alpha < 1
    ? `rgba(${red}, ${green}, ${blue}, ${Number(alpha.toFixed(4))})`
    : `#${[red, green, blue].map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
}

export function nativeColors(colors: ThemeColors): ThemeColors {
  return Object.fromEntries(
    Object.entries(colors).map(([role, color]) => [role, themeColorToNativeColor(color)]),
  ) as ThemeColors;
}

function withAlpha(color: string, alpha: number): string {
  const hex = color.startsWith("#") ? color.slice(1) : "";
  if (hex.length !== 6) return color;
  const [red, green, blue] = [0, 2, 4].map((offset) =>
    Number.parseInt(hex.slice(offset, offset + 2), 16),
  );
  return `rgba(${red}, ${green}, ${blue}, ${alpha})`;
}

function rgbChannels(color: string): readonly [number, number, number] | null {
  const match = /^#([\da-f]{2})([\da-f]{2})([\da-f]{2})(?:[\da-f]{2})?$/i.exec(color);
  if (!match) return null;
  const [, red = "0", green = "0", blue = "0"] = match;
  return [Number.parseInt(red, 16), Number.parseInt(green, 16), Number.parseInt(blue, 16)];
}

/** Native chips require opaque hex; flatten translucent roles. */
export function flattenThemeColor(color: string, surface: string): string {
  const alphaHex = /^#([\da-f]{6})([\da-f]{2})$/i.exec(color);
  if (alphaHex) {
    const channels = rgbChannels(color)!;
    return flattenThemeColor(
      `rgba(${channels[0]}, ${channels[1]}, ${channels[2]}, ${Number.parseInt(alphaHex[2]!, 16) / 255})`,
      surface,
    );
  }
  const match = /^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+))?\s*\)$/i.exec(
    color.trim(),
  );
  if (!match) return color;
  const alpha = match[4] === undefined ? 1 : Number(match[4]);
  const behind = rgbChannels(surface) ?? [0, 0, 0];
  const channels = [match[1], match[2], match[3]].map((channel, index) =>
    Math.max(0, Math.min(255, Math.round(Number(channel) * alpha + behind[index]! * (1 - alpha)))),
  );
  return `#${channels.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
}

function srgbToLinear(channel: number): number {
  const value = channel / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function srgbToOklab(channels: readonly [number, number, number]) {
  const [red = 0, green = 0, blue = 0] = channels.map(srgbToLinear);
  const l = Math.cbrt(0.4122214708 * red + 0.5363325363 * green + 0.0514459929 * blue);
  const m = Math.cbrt(0.2119034982 * red + 0.6806995451 * green + 0.1073969566 * blue);
  const s = Math.cbrt(0.0883024619 * red + 0.2817188376 * green + 0.6299787005 * blue);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ] as const;
}

function relativeLuminance(channels: readonly [number, number, number]): number {
  const [red, green, blue] = channels.map(srgbToLinear);
  return 0.2126 * red! + 0.7152 * green! + 0.0722 * blue!;
}

export function isDarkThemeColor(color: string): boolean {
  const channels = rgbChannels(color);
  return channels !== null && relativeLuminance(channels) < 0.18;
}

function contrastRatio(
  first: readonly [number, number, number],
  second: readonly [number, number, number],
): number {
  const firstLuminance = relativeLuminance(first);
  const secondLuminance = relativeLuminance(second);
  return (
    (Math.max(firstLuminance, secondLuminance) + 0.05) /
    (Math.min(firstLuminance, secondLuminance) + 0.05)
  );
}

export function themeColorContrastRatio(first: string, second: string): number {
  const firstChannels = rgbChannels(first);
  const secondChannels = rgbChannels(second);
  return firstChannels && secondChannels ? contrastRatio(firstChannels, secondChannels) : 1;
}

export function themeColorWithContrast(
  accent: string,
  surface: string | ReadonlyArray<string>,
  minimum = 4.5,
): string {
  const accentChannels = rgbChannels(accent);
  const surfaceChannels = (typeof surface === "string" ? [surface] : surface)
    .map(rgbChannels)
    .filter((channels) => channels !== null);
  const minimumContrast = (channels: readonly [number, number, number]) =>
    Math.min(...surfaceChannels.map((surface) => contrastRatio(channels, surface)));
  if (
    !accentChannels ||
    surfaceChannels.length === 0 ||
    minimumContrast(accentChannels) >= minimum
  ) {
    return accent;
  }

  const black = [0, 0, 0] as const;
  const white = [255, 255, 255] as const;
  const target = minimumContrast(black) >= minimumContrast(white) ? black : white;
  let readable: readonly [number, number, number] = target;
  let lowerAmount = 0;
  let upperAmount = 1;
  for (let index = 0; index < 12; index += 1) {
    const amount = (lowerAmount + upperAmount) / 2;
    const candidate: readonly [number, number, number] = [
      Math.round(accentChannels[0] + (target[0] - accentChannels[0]) * amount),
      Math.round(accentChannels[1] + (target[1] - accentChannels[1]) * amount),
      Math.round(accentChannels[2] + (target[2] - accentChannels[2]) * amount),
    ];
    if (minimumContrast(candidate) >= minimum) {
      readable = candidate;
      upperAmount = amount;
    } else {
      lowerAmount = amount;
    }
  }
  return `#${readable.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Unlike `themeColorWithContrast`, which blends toward black or white and greys the color out,
 * this moves only OKLCH lightness and takes the most chroma sRGB allows at each step, so a vivid
 * accent stays vivid at the contrast it needs.
 */
export function themeAccentWithContrast(
  accent: string,
  surfaces: ReadonlyArray<string>,
  minimum = 4.5,
): string {
  const accentChannels = rgbChannels(accent);
  const surfaceChannels = surfaces.map(rgbChannels).filter((channels) => channels !== null);
  const minimumContrast = (channels: readonly [number, number, number]) =>
    Math.min(...surfaceChannels.map((surface) => contrastRatio(channels, surface)));
  if (
    !accentChannels ||
    surfaceChannels.length === 0 ||
    minimumContrast(accentChannels) >= minimum
  ) {
    return accent;
  }

  const [lightness, a, b] = srgbToOklab(accentChannels);
  const hue = Math.atan2(b, a);
  const inGamut = (channels: ReadonlyArray<number>) =>
    channels.every((channel) => channel >= -1e-4 && channel <= 1 + 1e-4);
  const mostVivid = (stepLightness: number) => {
    let chroma = 0;
    let lower = 0;
    let upper = Math.max(Math.hypot(a, b), 0.2);
    for (let index = 0; index < 20; index += 1) {
      const candidate = (lower + upper) / 2;
      if (
        inGamut(
          oklabToLinearSrgb(stepLightness, candidate * Math.cos(hue), candidate * Math.sin(hue)),
        )
      ) {
        chroma = candidate;
        lower = candidate;
      } else {
        upper = candidate;
      }
    }
    return oklabToSrgb(stepLightness, chroma * Math.cos(hue), chroma * Math.sin(hue));
  };

  const lighten = minimumContrast([255, 255, 255]) >= minimumContrast([0, 0, 0]);
  const step = lighten ? 0.002 : -0.002;
  for (let next = lightness; lighten ? next <= 1 : next >= 0; next += step) {
    const candidate = mostVivid(next);
    if (minimumContrast(candidate) >= minimum) {
      return `#${candidate.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
    }
  }
  return lighten ? "#ffffff" : "#000000";
}

// CSS named colours, as six hex digits each.
const NAMED_COLORS: Readonly<Record<string, string>> = {
  aliceblue: "f0f8ff",
  antiquewhite: "faebd7",
  aqua: "00ffff",
  aquamarine: "7fffd4",
  azure: "f0ffff",
  beige: "f5f5dc",
  bisque: "ffe4c4",
  black: "000000",
  blanchedalmond: "ffebcd",
  blue: "0000ff",
  blueviolet: "8a2be2",
  brown: "a52a2a",
  burlywood: "deb887",
  cadetblue: "5f9ea0",
  chartreuse: "7fff00",
  chocolate: "d2691e",
  coral: "ff7f50",
  cornflowerblue: "6495ed",
  cornsilk: "fff8dc",
  crimson: "dc143c",
  cyan: "00ffff",
  darkblue: "00008b",
  darkcyan: "008b8b",
  darkgoldenrod: "b8860b",
  darkgray: "a9a9a9",
  darkgreen: "006400",
  darkgrey: "a9a9a9",
  darkkhaki: "bdb76b",
  darkmagenta: "8b008b",
  darkolivegreen: "556b2f",
  darkorange: "ff8c00",
  darkorchid: "9932cc",
  darkred: "8b0000",
  darksalmon: "e9967a",
  darkseagreen: "8fbc8f",
  darkslateblue: "483d8b",
  darkslategray: "2f4f4f",
  darkslategrey: "2f4f4f",
  darkturquoise: "00ced1",
  darkviolet: "9400d3",
  deeppink: "ff1493",
  deepskyblue: "00bfff",
  dimgray: "696969",
  dimgrey: "696969",
  dodgerblue: "1e90ff",
  firebrick: "b22222",
  floralwhite: "fffaf0",
  forestgreen: "228b22",
  fuchsia: "ff00ff",
  gainsboro: "dcdcdc",
  ghostwhite: "f8f8ff",
  gold: "ffd700",
  goldenrod: "daa520",
  gray: "808080",
  green: "008000",
  greenyellow: "adff2f",
  grey: "808080",
  honeydew: "f0fff0",
  hotpink: "ff69b4",
  indianred: "cd5c5c",
  indigo: "4b0082",
  ivory: "fffff0",
  khaki: "f0e68c",
  lavender: "e6e6fa",
  lavenderblush: "fff0f5",
  lawngreen: "7cfc00",
  lemonchiffon: "fffacd",
  lightblue: "add8e6",
  lightcoral: "f08080",
  lightcyan: "e0ffff",
  lightgoldenrodyellow: "fafad2",
  lightgray: "d3d3d3",
  lightgreen: "90ee90",
  lightgrey: "d3d3d3",
  lightpink: "ffb6c1",
  lightsalmon: "ffa07a",
  lightseagreen: "20b2aa",
  lightskyblue: "87cefa",
  lightslategray: "778899",
  lightslategrey: "778899",
  lightsteelblue: "b0c4de",
  lightyellow: "ffffe0",
  lime: "00ff00",
  limegreen: "32cd32",
  linen: "faf0e6",
  magenta: "ff00ff",
  maroon: "800000",
  mediumaquamarine: "66cdaa",
  mediumblue: "0000cd",
  mediumorchid: "ba55d3",
  mediumpurple: "9370db",
  mediumseagreen: "3cb371",
  mediumslateblue: "7b68ee",
  mediumspringgreen: "00fa9a",
  mediumturquoise: "48d1cc",
  mediumvioletred: "c71585",
  midnightblue: "191970",
  mintcream: "f5fffa",
  mistyrose: "ffe4e1",
  moccasin: "ffe4b5",
  navajowhite: "ffdead",
  navy: "000080",
  oldlace: "fdf5e6",
  olive: "808000",
  olivedrab: "6b8e23",
  orange: "ffa500",
  orangered: "ff4500",
  orchid: "da70d6",
  palegoldenrod: "eee8aa",
  palegreen: "98fb98",
  paleturquoise: "afeeee",
  palevioletred: "db7093",
  papayawhip: "ffefd5",
  peachpuff: "ffdab9",
  peru: "cd853f",
  pink: "ffc0cb",
  plum: "dda0dd",
  powderblue: "b0e0e6",
  purple: "800080",
  rebeccapurple: "663399",
  red: "ff0000",
  rosybrown: "bc8f8f",
  royalblue: "4169e1",
  saddlebrown: "8b4513",
  salmon: "fa8072",
  sandybrown: "f4a460",
  seagreen: "2e8b57",
  seashell: "fff5ee",
  sienna: "a0522d",
  silver: "c0c0c0",
  skyblue: "87ceeb",
  slateblue: "6a5acd",
  slategray: "708090",
  slategrey: "708090",
  snow: "fffafa",
  springgreen: "00ff7f",
  steelblue: "4682b4",
  tan: "d2b48c",
  teal: "008080",
  thistle: "d8bfd8",
  tomato: "ff6347",
  turquoise: "40e0d0",
  violet: "ee82ee",
  wheat: "f5deb3",
  white: "ffffff",
  whitesmoke: "f5f5f5",
  yellow: "ffff00",
  yellowgreen: "9acd32",
};

const RGB_FUNCTION =
  /^rgba?\(\s*([\d.]+%?)[\s,]+([\d.]+%?)[\s,]+([\d.]+%?)(?:[\s,/]+[\d.]+%?)?\s*\)$/i;

function rgbFunctionChannel(value: string): number {
  const channel = value.endsWith("%") ? (Number(value.slice(0, -1)) * 255) / 100 : Number(value);
  return Math.max(0, Math.min(255, Math.round(channel)));
}

/**
 * The colour at the given opacity, replacing any opacity it already has. Never append hex alpha
 * digits to a theme colour instead: a colour that is not six hex digits becomes an invalid string
 * there, which native views reject. A colour in a form not handled here comes back unchanged.
 */
export function themeColorWithAlpha(color: string, alpha: number): string {
  const channels = rgbChannels(color);
  if (channels) {
    return `rgba(${channels[0]}, ${channels[1]}, ${channels[2]}, ${alpha})`;
  }
  const rgb = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/.exec(color);
  if (rgb) return `rgba(${rgb[1]}, ${rgb[2]}, ${rgb[3]}, ${alpha})`;

  const value = themeColorToNativeColor(color.trim());
  if (value !== color) return themeColorWithAlpha(value, alpha);
  const shortHex = /^#([\da-f])([\da-f])([\da-f])[\da-f]?$/i.exec(value);
  if (shortHex) {
    const [, red = "0", green = "0", blue = "0"] = shortHex;
    return themeColorWithAlpha(`#${red}${red}${green}${green}${blue}${blue}`, alpha);
  }
  const rgbFunction = RGB_FUNCTION.exec(value);
  if (rgbFunction) {
    const [, red = "0", green = "0", blue = "0"] = rgbFunction;
    return `rgba(${rgbFunctionChannel(red)}, ${rgbFunctionChannel(green)}, ${rgbFunctionChannel(blue)}, ${alpha})`;
  }
  const named = NAMED_COLORS[value.toLowerCase()];
  return named === undefined ? color : themeColorWithAlpha(`#${named}`, alpha);
}

export function createMobileThemeVariables(
  colors: ThemeColors,
  appearance: MobileThemeAppearance,
  groupedCardColor = colors.surface,
  prominentAction: readonly [string, string] = [colors.text, colors.canvas],
) {
  const c = nativeColors(colors);
  const groupedCard = themeColorToNativeColor(groupedCardColor);
  const textSurfaces = [
    c.canvas,
    c.surface,
    c.surfaceRaised,
    c.chrome,
    c.sidebar,
    c.secondary,
    groupedCard,
  ];
  return {
    "--color-screen": c.canvas,
    "--color-sheet": withAlpha(c.chrome, 0.98),
    "--color-sheet-solid": c.chrome,
    "--color-card": c.surface,
    "--color-grouped-card": groupedCard,
    "--color-card-alt": c.surfaceRaised,
    "--color-card-translucent": withAlpha(c.surface, 0.8),
    "--color-thread-canvas": c.canvas,
    "--color-thread-selected": c.sidebarRowActive,
    "--color-thread-selected-foreground": c.sidebarForeground,
    "--color-thread-selected-foreground-muted": themeColorWithContrast(
      c.sidebarMutedForeground,
      c.sidebarRowActive,
    ),
    "--color-thread-hover": c.sidebarRowHover,
    "--color-row-hover": c.toolbarControlHover,
    "--color-composer-panel": themeColorWithAlpha(c.canvas, appearance === "dark" ? 0.92 : 0.88),
    "--color-composer-surface": themeColorWithAlpha(
      groupedCard,
      appearance === "dark" ? 0.9 : 0.94,
    ),
    "--color-composer-border": themeColorWithAlpha(
      c.border,
      groupedCard === c.surface ? (appearance === "dark" ? 0.46 : 0.54) : 0.8,
    ),
    "--color-foreground": c.text,
    "--color-foreground-secondary": themeColorWithContrast(c.textMuted, textSurfaces),
    "--color-foreground-muted": themeColorWithContrast(c.mutedForeground, textSurfaces),
    "--color-foreground-tertiary": c.secondaryLabel,
    "--color-border": c.border,
    "--color-focus": c.focus,
    "--color-border-subtle": withAlpha(c.border, 0.7),
    "--color-separator": withAlpha(c.border, 0.55),
    "--color-subtle": c.muted,
    "--color-subtle-strong": c.secondary,
    "--color-inline-skill-background": c.accentSurface,
    "--color-inline-skill-border": withAlpha(c.accent, 0.42),
    "--color-inline-skill-foreground": c.accentSurfaceForeground,
    "--color-primary": c.messageAction,
    "--color-prominent-action": themeColorToNativeColor(prominentAction[0]),
    "--color-prominent-action-foreground": themeColorToNativeColor(prominentAction[1]),
    "--color-primary-foreground": c.messageActionForeground,
    "--color-primary-text": themeColorWithContrast(c.messageAction, textSurfaces),
    "--color-primary-shadow": "#000000",
    "--color-secondary": c.secondary,
    "--color-secondary-foreground": c.secondaryForeground,
    "--color-secondary-border": c.border,
    "--color-switch-active-track": c.messageAction,
    "--color-switch-active-thumb": c.messageActionForeground,
    "--color-switch-inactive-track": c.secondary,
    "--color-switch-inactive-thumb": c.mutedForeground,
    "--color-warning": c.warningSurface,
    "--color-warning-border": withAlpha(c.warning, 0.32),
    "--color-warning-foreground": c.warningForeground,
    "--color-danger": c.errorSurface,
    "--color-danger-border": withAlpha(c.error, 0.32),
    "--color-danger-foreground": c.errorForeground,
    "--color-update": c.updateSurface,
    "--color-update-foreground": c.updateForeground,
    "--color-input": c.surface,
    "--color-input-border": c.input,
    "--color-sidebar-search": c.sidebarControlSurface,
    "--color-placeholder": themeColorWithContrast(c.placeholder, textSurfaces),
    "--color-icon": c.text,
    "--color-icon-muted": c.iconMuted,
    "--color-icon-subtle": c.secondaryLabel,
    "--color-header": withAlpha(c.toolbar, 0.97),
    "--color-header-foreground": c.toolbarForeground,
    "--color-header-border": c.toolbarBorder,
    "--color-glass-surface": withAlpha(c.surfaceOverlay, 0.74),
    "--color-glass-fallback": themeColorWithAlpha(groupedCard, appearance === "dark" ? 0.9 : 0.94),
    "--color-glass-tint": withAlpha(c.surfaceOverlay, 0.22),
    "--color-status-bar": c.canvas,
    "--color-md-body": c.text,
    "--color-md-strong": c.text,
    "--color-md-link": themeColorWithContrast(c.messageAction, c.canvas),
    "--color-md-blockquote-border": c.border,
    "--color-md-blockquote-bg": c.muted,
    "--color-md-code-bg": c.codeBackground,
    "--color-md-code-text": c.codeForeground,
    "--color-md-user-code-bg": withAlpha(c.messageForeground, 0.18),
    "--color-md-user-code-text": c.messageForeground,
    "--color-md-user-fence-bg": withAlpha("#000000", appearance === "dark" ? 0.28 : 0.16),
    "--color-md-user-fence-text": c.messageForeground,
    "--color-md-hr": c.border,
    "--color-user-bubble": c.messageSurface,
    "--color-user-bubble-foreground": c.messageForeground,
    "--color-user-bubble-foreground-muted": withAlpha(c.messageForeground, 0.78),
    "--color-user-bubble-skill-foreground": themeColorWithContrast(
      c.messageAction,
      c.messageSurface,
    ),
    "--color-backdrop": withAlpha("#000000", appearance === "dark" ? 0.48 : 0.22),
    "--color-drawer": c.sidebar,
    "--color-drawer-foreground": c.sidebarForeground,
    "--color-drawer-foreground-muted": themeColorWithContrast(c.sidebarMutedForeground, [
      c.sidebar,
      c.sidebarRowHover,
    ]),
    "--color-drawer-border": c.sidebarBorder,
    "--color-drawer-shadow": withAlpha("#000000", appearance === "dark" ? 0.32 : 0.12),
    "--color-dot-separator": withAlpha(c.textMuted, 0.35),
    "--color-wordmark": c.text,
    "--color-chevron": withAlpha(c.textMuted, 0.42),
  };
}

export function getMobileThemeColors(
  themeId: Exclude<MobileThemeId, "material-you">,
  appearance: MobileThemeAppearance,
  customThemes: CustomThemes = NO_CUSTOM_THEMES,
): ThemeColors {
  if (isCustomMobileThemeId(themeId)) {
    const custom = customThemeColors(themeId, appearance, customThemes);
    return custom ?? getMobileThemeColors(DEFAULT_MOBILE_THEME_ID, appearance);
  }
  if (themeId === DEFAULT_MOBILE_THEME_ID) {
    return appearance === "dark" ? T3_CODE_DARK_THEME_COLORS : T3_CODE_LIGHT_THEME_COLORS;
  }
  const theme = BUILT_IN_THEMES.find((candidate) => candidate.id === themeId) ?? T3_CHAT_THEME;
  return getThemeColorsForAppearance(theme, appearance) ?? theme.colors;
}

/** Grouped rows in the first color that stands out from the page; an imported theme can repeat it. */
function customGroupedCard(colors: ThemeColors): string {
  const canvas = themeColorToNativeColor(colors.canvas);
  const candidates = [colors.muted, colors.toolbarControlHover, colors.surface, colors.secondary];
  return (
    candidates.find(
      (color) =>
        themeColorContrastRatio(
          flattenThemeColor(themeColorToNativeColor(color), canvas),
          canvas,
        ) >= 1.04,
    ) ?? colors.muted
  );
}

export function getCustomMobileThemeVariables(
  colors: ThemeColors,
  appearance: MobileThemeAppearance,
): MobileThemeVariables {
  const canvas = themeColorToNativeColor(colors.canvas);
  return createMobileThemeVariables(
    colors,
    appearance,
    flattenThemeColor(themeColorToNativeColor(customGroupedCard(colors)), canvas),
    [colors.messageAction, colors.messageActionForeground],
  );
}

export function getMobileThemeVariables(
  themeId: Exclude<MobileThemeId, "material-you">,
  appearance: MobileThemeAppearance,
  customThemes: CustomThemes = NO_CUSTOM_THEMES,
): MobileThemeVariables {
  if (isCustomMobileThemeId(themeId)) {
    const custom = customThemeColors(themeId, appearance, customThemes);
    return custom === null
      ? getMobileThemeVariables(DEFAULT_MOBILE_THEME_ID, appearance)
      : getCustomMobileThemeVariables(custom, appearance);
  }
  const colors = getMobileThemeColors(themeId, appearance);
  const groupedCard =
    themeId === DEFAULT_MOBILE_THEME_ID
      ? appearance === "light"
        ? colors.toolbarControlHover
        : colors.sidebarRowActive
      : themeId === "t3-chat"
        ? appearance === "light"
          ? colors.toolbarControl
          : colors.surface
        : colors.muted;
  const mobileColors =
    themeId === DEFAULT_MOBILE_THEME_ID
      ? {
          ...colors,
          messageSurface: flattenThemeColor(
            themeColorWithAlpha(
              appearance === "dark" ? colors.sidebarRowActive : colors.border,
              0.3,
            ),
            colors.messageSurface,
          ),
        }
      : colors;
  return createMobileThemeVariables(
    mobileColors,
    appearance,
    groupedCard,
    themeId === "t3-chat" && appearance === "dark"
      ? [colors.messageActionForeground, colors.messageAction]
      : themeId !== DEFAULT_MOBILE_THEME_ID && themeId !== "t3-chat"
        ? [colors.messageAction, colors.messageActionForeground]
        : undefined,
  );
}

export function getMobileThemePreviewColors(
  themeId: MobileThemeId,
  appearance: MobileThemeAppearance,
  customThemes: CustomThemes = NO_CUSTOM_THEMES,
): ThemePreviewColors {
  if (themeId === DEFAULT_MOBILE_THEME_ID || themeId === "material-you")
    return STANDARD_THEME_PREVIEW_COLORS[appearance];
  const colors = getMobileThemeColors(themeId, appearance, customThemes);
  return {
    canvas: themeColorToNativeColor(colors.canvas),
    accent: themeColorToNativeColor(colors.accent),
    messageAction: themeColorToNativeColor(colors.messageAction),
  };
}

type Rgba = readonly [number, number, number, number];

function parseRgba(color: string): Rgba | null {
  const opaque = /^rgba\(([\d.]+), ([\d.]+), ([\d.]+), 1\)$/.exec(themeColorWithAlpha(color, 1));
  if (!opaque) return null;
  const alphaHex = /^#[\da-f]{6}([\da-f]{2})$/i.exec(color);
  const alphaValue = /^rgba?\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\s*\)$/i.exec(color);
  const alpha = alphaHex
    ? Number.parseInt(alphaHex[1]!, 16) / 255
    : alphaValue
      ? Number(alphaValue[1])
      : 1;
  return [Number(opaque[1]), Number(opaque[2]), Number(opaque[3]), alpha];
}

function formatRgba([red, green, blue, alpha]: Rgba): string {
  return alpha >= 1
    ? `#${[red, green, blue].map((channel) => channel.toString(16).padStart(2, "0")).join("")}`
    : `rgba(${red}, ${green}, ${blue}, ${Number(alpha.toFixed(4))})`;
}

/** CSS `color-mix(in oklab | srgb, first, second amount)`, with the same premultiplied alpha. */
function mixColors(space: "oklab" | "srgb", first: Rgba, second: Rgba, amount: number): Rgba {
  if (amount <= 0) return first;
  if (amount >= 1) return second;
  const alpha = first[3] * (1 - amount) + second[3] * amount;
  if (alpha <= 0) return [first[0], first[1], first[2], 0];
  const channels = (color: Rgba) =>
    space === "oklab" ? srgbToOklab([color[0], color[1], color[2]]) : color;
  const from = channels(first);
  const to = channels(second);
  const mixed = (index: 0 | 1 | 2) =>
    (from[index] * first[3] * (1 - amount) + to[index] * second[3] * amount) / alpha;
  const [red, green, blue] =
    space === "oklab"
      ? oklabToSrgb(mixed(0), mixed(1), mixed(2))
      : ([Math.round(mixed(0)), Math.round(mixed(1)), Math.round(mixed(2))] as const);
  return [red, green, blue, alpha];
}

export const THEME_CONTRAST_STEP = 5;

/** A saved Contrast setting, or 100 when it is missing or out of range. */
export function normalizeThemeContrast(value: unknown): number {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_APPEARANCE_CONTRAST &&
    value <= MAX_APPEARANCE_CONTRAST
    ? value
    : 100;
}

const CONTRAST_TEXT_ROLES: ReadonlyArray<
  readonly [surface: MobileThemeVariable, roles: ReadonlyArray<MobileThemeVariable>]
> = [
  [
    "--color-screen",
    [
      "--color-foreground",
      "--color-foreground-secondary",
      "--color-foreground-muted",
      "--color-foreground-tertiary",
      "--color-placeholder",
      "--color-icon",
      "--color-icon-muted",
      "--color-icon-subtle",
      "--color-chevron",
      "--color-dot-separator",
      "--color-wordmark",
      "--color-md-body",
      "--color-md-strong",
    ],
  ],
  ["--color-md-code-bg", ["--color-md-code-text"]],
  ["--color-header", ["--color-header-foreground"]],
  ["--color-secondary", ["--color-secondary-foreground"]],
  ["--color-drawer", ["--color-drawer-foreground", "--color-drawer-foreground-muted"]],
  [
    "--color-thread-selected",
    ["--color-thread-selected-foreground", "--color-thread-selected-foreground-muted"],
  ],
  [
    "--color-user-bubble",
    [
      "--color-user-bubble-foreground",
      "--color-user-bubble-foreground-muted",
      "--color-md-user-code-text",
      "--color-md-user-fence-text",
    ],
  ],
];

const CONTRAST_BORDER_ROLES: ReadonlyArray<
  readonly [foreground: MobileThemeVariable, roles: ReadonlyArray<MobileThemeVariable>]
> = [
  [
    "--color-foreground",
    [
      "--color-border",
      "--color-border-subtle",
      "--color-separator",
      "--color-composer-border",
      "--color-secondary-border",
      "--color-input-border",
      "--color-md-hr",
      "--color-md-blockquote-border",
    ],
  ],
  ["--color-header-foreground", ["--color-header-border"]],
  ["--color-drawer-foreground", ["--color-drawer-border"]],
];

/**
 * The Contrast setting: web's `--contrast-*` rules. Below 100, text fades into its surface and
 * borders into nothing. Above 100, text moves to black or white and borders to the text color.
 * Web picks black or white by appearance; here each surface picks the one that reads on it, since a
 * mobile theme can put light text on a dark bubble in light mode.
 */
export function withThemeContrast(
  variables: MobileThemeVariables,
  contrast: number,
): MobileThemeVariables {
  if (contrast === 100) return variables;
  const kept = Math.min(contrast, 100) / 100;
  const boost = Math.max(contrast - 100, 0) / 100;
  const screen = variables["--color-screen"];
  const next: Record<MobileThemeVariable, string> = { ...variables };
  for (const [surfaceRole, roles] of CONTRAST_TEXT_ROLES) {
    const surface = parseRgba(flattenThemeColor(variables[surfaceRole], screen));
    if (!surface) continue;
    for (const role of roles) {
      const color = parseRgba(variables[role]);
      if (!color) continue;
      const faded = mixColors("oklab", surface, color, kept);
      const channels = [color[0], color[1], color[2]] as const;
      const target: Rgba =
        relativeLuminance(channels) >= relativeLuminance([surface[0], surface[1], surface[2]])
          ? [255, 255, 255, 1]
          : [0, 0, 0, 1];
      next[role] = formatRgba(mixColors("oklab", faded, target, boost));
    }
  }
  for (const [foregroundRole, roles] of CONTRAST_BORDER_ROLES) {
    const foreground = parseRgba(variables[foregroundRole]);
    if (!foreground) continue;
    for (const role of roles) {
      const color = parseRgba(variables[role]);
      if (!color) continue;
      const faded: Rgba = [color[0], color[1], color[2], color[3] * kept];
      next[role] = formatRgba(mixColors("srgb", faded, foreground, boost / 4));
    }
  }
  return next;
}
