import { t } from "~/i18n";
import type { ThreadStatusSalience } from "@t3tools/client-runtime/state/thread-status";
import { THEME_CSS_MAX_LENGTH, type EnvironmentTheme } from "@t3tools/contracts";
import { pipe } from "effect/Function";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";

import "culori/css";
import { converter, parse } from "culori/fn";
import {
  BUILT_IN_THEMES,
  EMBER_THEME,
  GROVE_THEME,
  IRIS_THEME,
  OCEAN_THEME,
  T3_CHAT_THEME,
  T3_CODE_LIGHT_THEME_COLORS,
  T3_CODE_DARK_THEME_COLORS,
  RESERVED_THEME_IDS,
  TERMINAL_ANSI_COLOR_COUNT,
  THEME_COLOR_ROLES,
  DIFF_SURFACE_MIX,
  HUNK_SURFACE_MIX,
  HUNK_TEXT_MIX,
  THEME_DIFF_TOOL_ROLES,
  type ThemeAppearance,
  type ThemeColorRole,
  type ThemeColors,
  type ThemeDefinition,
  type ThemeDiffToolRole,
  type ThemeDiffToolRoles,
  type ThemeStatusRole,
  type ThemeStatusRoles,
  type ThemeVariants,
} from "@t3tools/shared/themePalettes";
import { terminalAnsiVariable } from "./lib/terminalAnsiVariable";
import {
  CONTEXT_CHIP_ACCENTS,
  contextChipColorVariable,
  type ContextChipAccentKind,
} from "./lib/contextChipAccents";

import { appAtomRegistry, subscribeAtomChanges } from "./rpc/atomRegistry";
import { applyThemeBackground } from "./themeBackground";
import { applyThemeCss } from "./themeCss";
import { themeServerEnvironmentThemesAtom } from "./state/server";

export { EMBER_THEME, GROVE_THEME, IRIS_THEME, OCEAN_THEME, T3_CHAT_THEME, THEME_COLOR_ROLES };
export type { ThemeAppearance, ThemeColorRole, ThemeColors, ThemeDefinition, ThemeVariants };

const T3_CHAT_THEME_ID = "t3-chat" as const;
const GROVE_THEME_ID = "grove" as const;
const OCEAN_THEME_ID = "ocean" as const;
const EMBER_THEME_ID = "ember" as const;
const IRIS_THEME_ID = "iris" as const;
export const THEME_FILE_VERSION = 1 as const;
export const CUSTOM_THEMES_STORAGE_KEY = "t3code:themes:v1";
export const THEME_FOLLOW_SYSTEM_STORAGE_KEY = "t3code:theme-follow-system";
export const THEME_APPEARANCE_MODE_STORAGE_KEY = "t3code:theme-appearance-mode";
export const THEME_HALVES_STORAGE_KEY = "t3code:theme-halves:v1";
export const ENVIRONMENT_THEMES_STORAGE_KEY = "t3code:environment-themes:v1";
export const THEME_SCHEDULE_STORAGE_KEY = "t3code:theme-schedule:v1";

const LEGACY_T3_CHAT_DARK_THEME_ID = "t3-chat-dark";

export const ThemePreference = Schema.String;
export type ThemePreference = typeof ThemePreference.Type;

const THEME_COLOR_ROLE_SET: ReadonlySet<string> = new Set(THEME_COLOR_ROLES);
export type ThemeColorOverrides = Readonly<Partial<Record<ThemeColorRole, string>>>;
export type ThemeVariantOverrides = Readonly<Partial<Record<ThemeAppearance, ThemeColorOverrides>>>;
/** "scheduled" switches between light (day) and dark (night) at local clock times. */
export type ThemePreferenceMode = ThemeAppearance | "system" | "scheduled";
export type ThemeCollection = Readonly<{ id: string; label: string }>;
export type ThemeFile = Readonly<{
  version: typeof THEME_FILE_VERSION;
  id: string;
  name: string;
  appearance: ThemeAppearance;
  colors: ThemeColorOverrides;
  variants?: ThemeVariantOverrides;
  collection?: ThemeCollection;
  managed?: boolean;
  css?: string;
  statusRoles?: ThemeDefinition["statusRoles"];
  diffToolRoles?: ThemeDefinition["diffToolRoles"];
}>;

const THEME_STATUS_ROLE_NAMES = [
  "calmForeground",
  "attentionForeground",
  "alarmForeground",
  "doneUnreadForeground",
  "attentionSurface",
  "alarmSurface",
  "doneUnreadSurface",
] as const satisfies ReadonlyArray<ThemeStatusRole>;

const customThemeListeners = new Set<() => void>();
type CustomThemeLibrarySnapshot =
  | Readonly<{
      status: "ready";
      storedThemes: ReadonlyArray<unknown>;
      themes: ReadonlyArray<ThemeDefinition>;
    }>
  | Readonly<{ status: "unavailable"; reason: "malformed" }>
  | Readonly<{ status: "unavailable"; reason: "storage-unavailable"; cause: unknown }>;

type ThemePreviewState =
  | Readonly<{
      kind: "editor";
      appearance: ThemeAppearance;
    }>
  | Readonly<{
      kind: "palette";
      theme: ThemePreference;
      appearance: ThemeAppearance;
      sidebarArtwork: boolean;
      signature: string;
    }>;

let customThemeLibrarySnapshot: CustomThemeLibrarySnapshot | null = null;
const themePreviewListeners = new Set<() => void>();
let themePreviewState: ThemePreviewState | null = null;

export function getThemePreviewAppearance(): ThemeAppearance | null {
  return themePreviewState?.appearance ?? null;
}

export function getThemePreviewKind(): "editor" | "palette" | null {
  return themePreviewState?.kind ?? null;
}

export function getThemePalettePreview(): Readonly<{
  theme: ThemePreference;
  appearance: ThemeAppearance;
}> | null {
  return themePreviewState?.kind === "palette"
    ? { theme: themePreviewState.theme, appearance: themePreviewState.appearance }
    : null;
}

export function getThemePreviewSidebarArtwork(): boolean | null {
  if (themePreviewState === null) return null;
  return themePreviewState.kind === "editor" ? false : themePreviewState.sidebarArtwork;
}

export function isThemePalettePreviewing(
  theme: ThemePreference,
  appearance: ThemeAppearance,
): boolean {
  return (
    themePreviewState?.kind === "palette" &&
    themePreviewState.theme === theme &&
    themePreviewState.appearance === appearance &&
    themePreviewState.signature === getThemePalettePreviewSignature(theme, appearance)
  );
}

export function subscribeToThemePreview(listener: () => void): () => void {
  themePreviewListeners.add(listener);
  return () => themePreviewListeners.delete(listener);
}

function themePreviewStatesEqual(
  left: ThemePreviewState | null,
  right: ThemePreviewState | null,
): boolean {
  if (left === right) return true;
  if (left === null || right === null || left.kind !== right.kind) return false;
  if (left.kind === "editor" && right.kind === "editor") {
    return left.appearance === right.appearance;
  }
  return (
    left.kind === "palette" &&
    right.kind === "palette" &&
    left.theme === right.theme &&
    left.appearance === right.appearance &&
    left.sidebarArtwork === right.sidebarArtwork &&
    left.signature === right.signature
  );
}

function setThemePreviewState(next: ThemePreviewState | null): void {
  if (themePreviewStatesEqual(themePreviewState, next)) return;
  themePreviewState = next;
  for (const listener of themePreviewListeners) listener();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isThemeAppearance(value: unknown): value is ThemeAppearance {
  return value === "light" || value === "dark";
}

export function isThemeColor(value: unknown): value is string {
  return typeof value === "string" && toCanonicalThemeColor(value) !== null;
}

function isThemeId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9](?:[a-z0-9-]{0,47})$/.test(value);
}

function isThemeLabel(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= 48;
}

function isThemeCss(value: unknown): value is string {
  return typeof value === "string" && value.length <= THEME_CSS_MAX_LENGTH;
}

function parseThemeCollection(value: unknown): ThemeCollection | undefined {
  return isRecord(value) &&
    typeof value.id === "string" &&
    /^[a-z0-9][a-z0-9.:-]{0,127}$/i.test(value.id) &&
    isThemeLabel(value.label)
    ? { id: value.id, label: value.label.trim() }
    : undefined;
}

function lenientThemeColorOverrides(
  value: Readonly<Record<string, unknown>>,
): Partial<Record<ThemeColorRole, string>> {
  const overrides: Partial<Record<ThemeColorRole, string>> = {};
  for (const [role, color] of Object.entries(value)) {
    const normalized = toCanonicalThemeColor(color);
    if (THEME_COLOR_ROLE_SET.has(role) && normalized) {
      overrides[role as ThemeColorRole] = normalized;
    }
  }
  return overrides;
}

/** Keeps the appearances and role names it knows and the colours it can parse; drops the rest. */
function parseThemeStatusRoles(value: unknown): ThemeDefinition["statusRoles"] | undefined {
  if (!isRecord(value)) return undefined;
  const parsed: Partial<Record<ThemeAppearance, ThemeStatusRoles>> = {};
  for (const appearance of ["light", "dark"] as const) {
    const roles = value[appearance];
    if (!isRecord(roles)) continue;
    const kept: Partial<Record<ThemeStatusRole, string>> = {};
    for (const role of THEME_STATUS_ROLE_NAMES) {
      const normalized = toCanonicalThemeColor(roles[role]);
      if (normalized) kept[role] = normalized;
    }
    if (Object.keys(kept).length > 0) parsed[appearance] = kept;
  }
  return Object.keys(parsed).length > 0 ? parsed : undefined;
}

/** Keeps the appearances and role names it knows and the colours it can parse; drops the rest. */
function parseThemeDiffToolRoles(value: unknown): ThemeDefinition["diffToolRoles"] | undefined {
  if (!isRecord(value)) return undefined;
  const parsed: Partial<Record<ThemeAppearance, ThemeDiffToolRoles>> = {};
  for (const appearance of ["light", "dark"] as const) {
    const roles = value[appearance];
    if (!isRecord(roles)) continue;
    const kept: Partial<Record<ThemeDiffToolRole, string>> = {};
    for (const role of THEME_DIFF_TOOL_ROLES) {
      const normalized = toCanonicalThemeColor(roles[role]);
      if (normalized) kept[role] = normalized;
    }
    if (Object.keys(kept).length > 0) parsed[appearance] = kept;
  }
  return Object.keys(parsed).length > 0 ? parsed : undefined;
}

function parseStoredThemeColors(value: unknown, appearance: ThemeAppearance): ThemeColors | null {
  if (!isRecord(value)) return null;
  return { ...getDefaultThemeColors(appearance), ...lenientThemeColorOverrides(value) };
}

function parseStoredThemeVariants(
  value: unknown,
  baseAppearance: ThemeAppearance,
): ThemeVariants | null | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return null;

  const variants: Partial<Record<ThemeAppearance, ThemeColors>> = {};
  for (const [appearance, colors] of Object.entries(value)) {
    if (!isThemeAppearance(appearance)) return null;
    // Base colors shadow a matching variant; drop it for parseThemeFile round-trips.
    if (appearance === baseAppearance) continue;
    const parsedColors = parseStoredThemeColors(colors, appearance);
    if (!parsedColors) return null;
    variants[appearance] = parsedColors;
  }
  return Object.keys(variants).length > 0 ? variants : undefined;
}

function parseStoredTheme(value: unknown): ThemeDefinition | null {
  if (!isRecord(value)) return null;
  if (!isThemeId(value.id) || RESERVED_THEME_IDS.has(value.id)) return null;
  if (!isThemeLabel(value.label) || !isThemeAppearance(value.appearance)) return null;
  const colors = parseStoredThemeColors(value.colors, value.appearance);
  if (!colors) return null;
  const variants = parseStoredThemeVariants(value.variants, value.appearance);
  if (value.variants !== undefined && variants === null) return null;
  const collection = parseThemeCollection(value.collection);
  const statusRoles = parseThemeStatusRoles(value.statusRoles);
  const diffToolRoles = parseThemeDiffToolRoles(value.diffToolRoles);

  return {
    id: value.id,
    label: value.label.trim(),
    appearance: value.appearance,
    colors,
    ...(variants ? { variants } : {}),
    ...(collection ? { collection } : {}),
    ...(statusRoles ? { statusRoles } : {}),
    ...(diffToolRoles ? { diffToolRoles } : {}),
    ...(value.managed === true ? { managed: true } : {}),
    ...(isThemeCss(value.css) && value.css.length > 0 ? { css: value.css } : {}),
  };
}

function parseStoredThemes(storedThemes: ReadonlyArray<unknown>): ReadonlyArray<ThemeDefinition> {
  const themes: ThemeDefinition[] = [];
  for (const value of storedThemes) {
    const theme = parseStoredTheme(value);
    if (theme && !themes.some((existing) => existing.id === theme.id)) {
      themes.push(theme);
    }
  }
  return themes;
}

function readCustomThemeLibrarySnapshot(): CustomThemeLibrarySnapshot {
  if (typeof window === "undefined") {
    return { status: "ready", storedThemes: [], themes: [] };
  }

  let raw: string | null;
  try {
    raw = window.localStorage.getItem(CUSTOM_THEMES_STORAGE_KEY);
  } catch (cause) {
    return { status: "unavailable", reason: "storage-unavailable", cause };
  }
  if (!raw) return { status: "ready", storedThemes: [], themes: [] };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: "unavailable", reason: "malformed" };
  }
  if (!Array.isArray(parsed)) return { status: "unavailable", reason: "malformed" };

  return { status: "ready", storedThemes: parsed, themes: parseStoredThemes(parsed) };
}

function getCustomThemeLibrarySnapshot(): CustomThemeLibrarySnapshot {
  if (customThemeLibrarySnapshot === null) {
    customThemeLibrarySnapshot = readCustomThemeLibrarySnapshot();
  }
  return customThemeLibrarySnapshot;
}

function notifyCustomThemeListeners() {
  for (const listener of customThemeListeners) listener();
}

export function invalidateCustomThemes() {
  customThemeLibrarySnapshot = null;
  notifyCustomThemeListeners();
}

const EMPTY_CUSTOM_THEMES: ReadonlyArray<ThemeDefinition> = [];

export function getCustomThemes(): ReadonlyArray<ThemeDefinition> {
  const snapshot = getCustomThemeLibrarySnapshot();
  return snapshot.status === "ready" ? snapshot.themes : EMPTY_CUSTOM_THEMES;
}

function publishedThemeColors(
  theme: EnvironmentTheme,
  appearance: ThemeAppearance,
  colors: Readonly<Record<string, string>> | undefined,
): ThemeColors {
  // A variant builds on that appearance's stock defaults: the generator follows
  // the seed canvas's luminance, so dark seeds would give a light variant
  // unreadable colors.
  const base =
    appearance === theme.appearance && theme.canvas !== undefined && theme.accent !== undefined
      ? createVividThemeColors(appearance, theme.canvas, theme.accent)
      : getDefaultThemeColors(appearance);
  return { ...base, ...lenientThemeColorOverrides(colors ?? {}) };
}

function environmentThemeDefinition(theme: EnvironmentTheme): ThemeDefinition {
  const variants: Partial<Record<ThemeAppearance, ThemeColors>> = {};
  for (const [variantAppearance, variantColors] of Object.entries(theme.variants ?? {})) {
    if (variantAppearance === theme.appearance) continue;
    variants[variantAppearance as ThemeAppearance] = publishedThemeColors(
      theme,
      variantAppearance as ThemeAppearance,
      variantColors,
    );
  }

  return {
    id: theme.id,
    label: theme.name,
    appearance: theme.appearance,
    colors: publishedThemeColors(theme, theme.appearance, theme.colors),
    ...(Object.keys(variants).length > 0 ? { variants } : {}),
    // Only the pure seeded form is guided-generator output. An exported file,
    // or seeds carrying explicit role overrides, must open Duplicate in the
    // advanced editor -- the guided one regenerates from canvas and accent and
    // would discard whatever the machine hand-tuned.
    ...(theme.canvas !== undefined &&
    theme.accent !== undefined &&
    theme.colors === undefined &&
    theme.variants === undefined
      ? { managed: true }
      : {}),
    ...(theme.css ? { css: theme.css } : {}),
  };
}

/**
 * Published palettes this client can render. Reserved ids are dropped here rather
 * than rendered: a published `t3-iris.json` would show this palette on its
 * card while "Use" resolved the built-in, and a published `dark.json` would
 * capture everyone whose stored preference is the stock `"dark"`.
 */
export function publishedThemeDefinitions(
  themes: ReadonlyArray<EnvironmentTheme>,
): ReadonlyArray<ThemeDefinition> {
  return themes
    .filter((theme) => {
      if (isReservedThemeId(theme.id)) return false;
      if (theme.canvas !== undefined && theme.accent !== undefined) return true;
      const otherAppearance = theme.appearance === "dark" ? "light" : "dark";
      return [theme.colors, theme.variants?.[otherAppearance]].some(
        (colors) =>
          colors !== undefined && Object.keys(lenientThemeColorOverrides(colors)).length > 0,
      );
    })
    .map(environmentThemeDefinition);
}

// Every reconnect snapshot delivers a fresh but usually identical array; keeping the
// previous one skips regenerating palettes and repainting the document for it.
const publishedThemesAtom = Atom.make((get): ReadonlyArray<EnvironmentTheme> | null => {
  const next = get(themeServerEnvironmentThemesAtom);
  const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentTheme> | null>());
  return previous !== null && Equal.equals(previous, next) ? previous : next;
}).pipe(Atom.withLabel("web-published-environment-themes"));

function readStoredEnvironmentThemes(): ReadonlyArray<ThemeDefinition> {
  try {
    const parsed: unknown = JSON.parse(
      window.localStorage.getItem(ENVIRONMENT_THEMES_STORAGE_KEY) ?? "null",
    );
    return Array.isArray(parsed) ? parseStoredThemes(parsed) : [];
  } catch {
    return [];
  }
}

/**
 * Falls back to the last published set while the server connects, so boot and the
 * first render paint the selected palette. Kept alive because theme lookups read it
 * outside React on every repaint.
 */
export const environmentThemeDefinitionsAtom = Atom.make((get) => {
  const published = get(publishedThemesAtom);
  const definitions =
    published === null ? readStoredEnvironmentThemes() : publishedThemeDefinitions(published);
  const previous = Option.getOrNull(get.self<ReadonlyArray<ThemeDefinition>>());
  return previous !== null && Equal.equals(previous, definitions) ? previous : definitions;
}).pipe(Atom.keepAlive, Atom.withLabel("web-environment-theme-definitions"));

export function storePublishedEnvironmentThemes(definitions: ReadonlyArray<ThemeDefinition>) {
  if (appAtomRegistry.get(publishedThemesAtom) === null) return;
  try {
    window.localStorage.setItem(ENVIRONMENT_THEMES_STORAGE_KEY, JSON.stringify(definitions));
  } catch {
    // Without the stored copy the next launch paints stock colors until connect.
  }
}

function getEnvironmentThemes(): ReadonlyArray<ThemeDefinition> {
  return appAtomRegistry.get(environmentThemeDefinitionsAtom);
}

export function isReservedThemeId(themeId: string): boolean {
  return RESERVED_THEME_IDS.has(themeId);
}

export function getStoredCustomThemeCollection(
  collectionId: string,
): ReadonlyArray<ThemeDefinition> {
  return readWritableCustomThemeLibrary().themes.filter(
    (theme) => theme.collection?.id === collectionId,
  );
}

export function subscribeToCustomThemes(listener: () => void): () => void {
  customThemeListeners.add(listener);
  const unsubscribeEnvironment = subscribeAtomChanges(environmentThemeDefinitionsAtom, () =>
    listener(),
  );
  if (typeof window === "undefined") {
    return () => {
      customThemeListeners.delete(listener);
      unsubscribeEnvironment();
    };
  }
  const handleStorage = (event: StorageEvent) => {
    if (event.key === CUSTOM_THEMES_STORAGE_KEY || event.key === null) {
      invalidateCustomThemes();
    }
  };
  window.addEventListener("storage", handleStorage);

  return () => {
    customThemeListeners.delete(listener);
    unsubscribeEnvironment();
    window.removeEventListener("storage", handleStorage);
  };
}

const LEGACY_THEME_ID_ALIASES: Readonly<Record<string, string>> = {
  [LEGACY_T3_CHAT_DARK_THEME_ID]: T3_CHAT_THEME_ID,
  "t3-grove": GROVE_THEME_ID,
  "t3-ocean": OCEAN_THEME_ID,
  "t3-ember": EMBER_THEME_ID,
  "t3-iris": IRIS_THEME_ID,
};

function normalizeThemeId(themeId: string): string {
  return Object.hasOwn(LEGACY_THEME_ID_ALIASES, themeId)
    ? (LEGACY_THEME_ID_ALIASES[themeId] ?? themeId)
    : themeId;
}

export function canonicalThemePreference(theme: string): string {
  return theme === LEGACY_T3_CHAT_DARK_THEME_ID ? theme : normalizeThemeId(theme);
}

function themeIdFromPreference(theme: ThemePreference): string {
  return normalizeThemeId(theme);
}

function legacyThemeMode(theme: ThemePreference): ThemeAppearance | null {
  return theme === LEGACY_T3_CHAT_DARK_THEME_ID ? "dark" : null;
}

export function getStandardThemeColors(appearance: ThemeAppearance): ThemeColors {
  if (appearance === "dark") {
    return (standardDarkThemeColors ??= decodeThemeColors({
      ...T3_CODE_DARK_THEME_COLORS,
      canvas: "#101216",
      chrome: "#101216",
      toolbar: "#101216",
      surface: "#191c22",
      surfaceRaised: "#191c22",
      surfaceOverlay: "#191c22",
      textMuted: "#a3a3a3",
      mutedForeground: "#a3a3a3",
      placeholder: "#a3a3a3",
      secondaryLabel: "#a3a3a3",
      sidebar: "#0c0e12",
      sidebarControlSurface: "#15181e",
      messageSurface: "#232731",
    }));
  }
  return (standardLightThemeColors ??= decodeThemeColors(T3_CODE_LIGHT_THEME_COLORS));
}

// The web bubble differs from the shared light palette.
export function getStandardPaintedThemeColors(appearance: ThemeAppearance): ThemeColors {
  const colors = getStandardThemeColors(appearance);
  return appearance === "light" ? { ...colors, messageSurface: "#ebebed" } : colors;
}

type ThemeRgbColor = {
  r: number;
  g: number;
  b: number;
};

type ThemeOklch = { L: number; C: number; h: number };
type ParsedThemeColor = { color: ThemeOklch; alpha: number };

let standardLightThemeColors: ThemeColors | undefined;
let standardDarkThemeColors: ThemeColors | undefined;

const THEME_LIGHT_FOREGROUND: ThemeRgbColor = { r: 255, g: 250, b: 255 };
const THEME_DARK_FOREGROUND: ThemeRgbColor = { r: 36, g: 21, b: 35 };
const THEME_WHITE_FOREGROUND: ThemeRgbColor = { r: 255, g: 255, b: 255 };
const THEME_BLACK_FOREGROUND: ThemeRgbColor = { r: 0, g: 0, b: 0 };

const convertToOklch = converter("oklch");

function parseThemeColor(value: unknown): ParsedThemeColor | null {
  if (typeof value !== "string") return null;
  const input = value.trim();
  const parsed = parse(input);
  if (!parsed) return null;
  const color = convertToOklch(parsed);
  const lightness = color.l ?? 0;
  const chroma = color.c ?? 0;
  const hue = color.h ?? 0;
  // Missing CSS components are zero; Culori omits none alpha, so distinguish it from absent alpha.
  const alpha = /\/\s*none\s*\)$/i.test(input) ? 0 : (color.alpha ?? 1);
  if (![lightness, chroma, hue, alpha].every(Number.isFinite)) return null;
  return {
    color: {
      L: Math.min(1, Math.max(0, lightness)),
      C: Math.max(0, chroma),
      h: hue,
    },
    alpha: Math.min(1, Math.max(0, alpha)),
  };
}

function formatThemeColorNumber(value: number, precision: number): string {
  const rounded = Math.abs(value) < 10 ** -precision / 2 ? 0 : value;
  return rounded.toFixed(precision).replace(/(?:\.0+|(?:(\.[0-9]*?)0+))$/, "$1");
}

function formatOklchThemeColor(color: ThemeOklch, alpha = 1): string {
  const normalizedHue = color.C < 0.0000005 ? 0 : ((color.h % 360) + 360) % 360;
  const body = `${formatThemeColorNumber(color.L, 6)} ${formatThemeColorNumber(color.C, 6)} ${formatThemeColorNumber(normalizedHue, 3)}`;
  return alpha < 1 ? `oklch(${body} / ${formatThemeColorNumber(alpha, 4)})` : `oklch(${body})`;
}

export function toCanonicalThemeColor(value: unknown): string | null {
  const parsed = parseThemeColor(value);
  return parsed ? formatOklchThemeColor(parsed.color, parsed.alpha) : null;
}

export function themeColorToHex(value: string): string | null {
  const color = parseThemeColor(value);
  const parsed = color ? { rgb: themeOklchToRgb(color.color), alpha: color.alpha } : null;
  if (!parsed) return null;

  const opaque = themeRgbToHexColor(parsed.rgb);
  if (parsed.alpha >= 1) return opaque;
  const alpha = Math.round(parsed.alpha * 255)
    .toString(16)
    .padStart(2, "0");
  return `${opaque}${alpha}`;
}

function parseThemeRgbColor(value: string, fallback: ThemeRgbColor): ThemeRgbColor {
  const parsed = parseThemeColor(value);
  return parsed ? themeOklchToRgb(parsed.color) : fallback;
}

function themeRgbToHexColor(color: ThemeRgbColor): string {
  return `#${[color.r, color.g, color.b]
    .map((channel) =>
      Math.round(Math.min(255, Math.max(0, channel)))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

function themeRgbToThemeColor(color: ThemeRgbColor): string {
  return formatOklchThemeColor(themeRgbToOklch(color));
}

function decodeThemeColors(colors: ThemeColors): ThemeColors {
  return Object.fromEntries(
    THEME_COLOR_ROLES.map((role) => {
      const color = toCanonicalThemeColor(colors[role]);
      if (!color) {
        throw new Error(
          t('The color for "{role}" must be a literal CSS color such as oklch(0.62 0.2 280).', {
            role,
          }),
        );
      }
      return [role, color];
    }),
  ) as Record<ThemeColorRole, string>;
}

function canonicalizeThemeDefinition(theme: ThemeDefinition): ThemeDefinition {
  return {
    ...theme,
    colors: decodeThemeColors(theme.colors),
    ...(theme.variants
      ? {
          variants: Object.fromEntries(
            Object.entries(theme.variants).map(([appearance, colors]) => [
              appearance,
              decodeThemeColors(colors),
            ]),
          ) as ThemeVariants,
        }
      : {}),
  };
}

function mixThemeRgbColors(
  base: ThemeRgbColor,
  overlay: ThemeRgbColor,
  amount: number,
): ThemeRgbColor {
  return {
    r: base.r + (overlay.r - base.r) * amount,
    g: base.g + (overlay.g - base.g) * amount,
    b: base.b + (overlay.b - base.b) * amount,
  };
}

function themeRelativeLuminance(color: ThemeRgbColor): number {
  const linearize = (channel: number) => {
    const normalized = channel / 255;
    return normalized <= 0.03928 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
  };

  return 0.2126 * linearize(color.r) + 0.7152 * linearize(color.g) + 0.0722 * linearize(color.b);
}

function srgbChannelToLinear(channel: number): number {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function linearChannelToSrgb(channel: number, round = true): number {
  const c = channel <= 0.0031308 ? channel * 12.92 : 1.055 * channel ** (1 / 2.4) - 0.055;
  const srgb = Math.min(1, Math.max(0, c)) * 255;
  return round ? Math.round(srgb) : srgb;
}

function themeRgbToOklch(color: ThemeRgbColor): ThemeOklch {
  const r = srgbChannelToLinear(color.r);
  const g = srgbChannelToLinear(color.g);
  const b = srgbChannelToLinear(color.b);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const bb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return { L, C: Math.hypot(a, bb), h: (Math.atan2(bb, a) * 180) / Math.PI };
}

function oklchToRgbUnclamped({ L, C, h }: ThemeOklch): { r: number; g: number; b: number } {
  const hr = (h * Math.PI) / 180;
  const a = C * Math.cos(hr);
  const bb = C * Math.sin(hr);
  const l = (L + 0.3963377774 * a + 0.2158037573 * bb) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * bb) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * bb) ** 3;
  return {
    r: 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    g: -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    b: -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  };
}

function mapThemeOklchToSrgbGamut(color: ThemeOklch): ThemeOklch {
  const isInGamut = (C: number) => {
    const linear = oklchToRgbUnclamped({ ...color, C });
    return [linear.r, linear.g, linear.b].every(
      (channel) => channel >= -0.0001 && channel <= 1.0001,
    );
  };
  if (isInGamut(color.C)) return color;

  let low = 0;
  let high = color.C;
  const chromaResolution = 0.000001;
  const steps = Math.max(
    1,
    Math.ceil(Math.log2(Math.max(color.C, chromaResolution)) - Math.log2(chromaResolution)),
  );
  for (let step = 0; step < steps; step += 1) {
    const mid = (low + high) / 2;
    if (isInGamut(mid)) low = mid;
    else high = mid;
  }
  return { ...color, C: low };
}

function themeOklchToRgb(color: ThemeOklch, round = true): ThemeRgbColor {
  const linear = oklchToRgbUnclamped(mapThemeOklchToSrgbGamut(color));
  return {
    r: linearChannelToSrgb(linear.r, round),
    g: linearChannelToSrgb(linear.g, round),
    b: linearChannelToSrgb(linear.b, round),
  };
}

function themeOklchToThemeColor(color: ThemeOklch): string {
  return formatOklchThemeColor(mapThemeOklchToSrgbGamut(color));
}

function solveOklchLightness(
  base: ThemeOklch,
  against: ReadonlyArray<ThemeRgbColor>,
  minContrast: number,
  direction: "lighter" | "darker",
): ThemeOklch {
  const contrastOf = (color: ThemeOklch) =>
    Math.min(...against.map((surface) => themeContrastRatio(themeOklchToRgb(color), surface)));
  let low = direction === "lighter" ? base.L : 0;
  let high = direction === "lighter" ? 1 : base.L;
  let candidate = { ...base };
  if (contrastOf(candidate) >= minContrast) return candidate;
  for (let step = 0; step < 18; step += 1) {
    const mid = (low + high) / 2;
    candidate = { ...base, L: mid };
    if (contrastOf(candidate) >= minContrast) {
      if (direction === "lighter") high = mid;
      else low = mid;
    } else {
      if (direction === "lighter") low = mid;
      else high = mid;
    }
  }
  return { ...base, L: direction === "lighter" ? high : low };
}

/**
 * Moves only the lightness, so a color that is too dim on its surfaces keeps its
 * hue instead of collapsing to black or white. With several surfaces it moves
 * toward whichever of white or black reads better on all of them.
 */
export function readableThemeColorOn(
  color: string,
  surfaces: string | ReadonlyArray<string>,
  minContrast: number,
): string {
  const parsedColor = parseThemeColor(color);
  const parsedSurfaces = (typeof surfaces === "string" ? [surfaces] : surfaces).map(
    parseThemeColor,
  );
  if (!parsedColor || parsedSurfaces.length === 0) return color;
  const surfaceRgbs: ThemeRgbColor[] = [];
  for (const parsed of parsedSurfaces) {
    if (!parsed) return color;
    surfaceRgbs.push(themeOklchToRgb(parsed.color));
  }
  const worstContrast = (rgb: ThemeRgbColor) =>
    Math.min(...surfaceRgbs.map((surface) => themeContrastRatio(rgb, surface)));
  if (worstContrast(themeOklchToRgb(parsedColor.color)) >= minContrast) return color;
  const direction =
    worstContrast(THEME_WHITE_FOREGROUND) >= worstContrast(THEME_BLACK_FOREGROUND)
      ? "lighter"
      : "darker";
  const solved = solveOklchLightness(parsedColor.color, surfaceRgbs, minContrast, direction);
  // Return the 8-bit color the solver measured: the unrounded OKLCH can round
  // to a neighbor just under the target once it is stored and read back.
  return themeRgbToHexColor(themeOklchToRgb(solved));
}

/** A chip kind's per-theme contrast-solved lightness with `color`'s hue and chroma. */
export function contextChipAccentWithHueOf(
  kind: ContextChipAccentKind,
  color: string,
): string | null {
  const parsed = parseThemeColor(color);
  if (!parsed) return null;
  const { C, h } = parsed.color;
  return `oklch(from var(${contextChipColorVariable(kind)}) l ${formatThemeColorNumber(C, 4)} ${formatThemeColorNumber(h, 2)})`;
}

const CONTEXT_CHIP_CONTRAST = 5;
const CONTEXT_CHIP_MESSAGE_VARIABLE = "--context-chip-message";
const CONTEXT_CHIP_INVALID_VARIABLE = "--context-chip-invalid";

export function contextChipVariables(colors: ThemeColors): Readonly<Record<string, string>> {
  // CSS paints surfaces from their unrounded OKLCH, so measure them unrounded.
  const parsedCanvas = parseThemeColor(colors.canvas);
  const canvas = parsedCanvas ? themeOklchToRgb(parsedCanvas.color, false) : THEME_WHITE_FOREGROUND;
  const onCanvas = (value: string) => {
    const parsed = parseThemeColor(value);
    return parsed
      ? mixThemeRgbColors(canvas, themeOklchToRgb(parsed.color, false), parsed.alpha)
      : canvas;
  };
  const isDark = (color: ThemeRgbColor) => themeRelativeLuminance(color) < 0.179;
  const messageMatchesCanvas = isDark(onCanvas(colors.messageSurface)) === isDark(canvas);
  const surfaces = [canvas, onCanvas(colors.surface), onCanvas(colors.surfaceRaised)];
  if (messageMatchesCanvas) surfaces.push(onCanvas(colors.messageSurface));
  const contrastOnSurfaces = (color: ThemeRgbColor) =>
    Math.min(...surfaces.map((surface) => themeContrastRatio(color, surface)));
  const blackContrast = contrastOnSurfaces(THEME_BLACK_FOREGROUND);
  const whiteContrast = contrastOnSurfaces(THEME_WHITE_FOREGROUND);
  const direction = blackContrast >= whiteContrast ? "darker" : "lighter";
  const minContrast = Math.min(CONTEXT_CHIP_CONTRAST, Math.max(blackContrast, whiteContrast));
  const accents: Array<[string, string]> = [
    ...(Object.entries(CONTEXT_CHIP_ACCENTS) as Array<[ContextChipAccentKind, string]>).map(
      ([kind, accent]): [string, string] => [contextChipColorVariable(kind), accent],
    ),
    [CONTEXT_CHIP_INVALID_VARIABLE, colors.errorForeground],
  ];
  const variables: Record<string, string> = Object.fromEntries(
    accents.flatMap(([variable, accent]) => {
      const parsed = parseThemeColor(accent);
      if (!parsed) return [];
      const solved = solveOklchLightness(parsed.color, surfaces, minContrast, direction);
      return [[variable, themeRgbToHexColor(themeOklchToRgb(solved))]];
    }),
  );
  if (!messageMatchesCanvas) variables[CONTEXT_CHIP_MESSAGE_VARIABLE] = colors.messageForeground;
  return variables;
}

function applyContextChipVariables(root: HTMLElement, colors: ThemeColors): void {
  const variables = contextChipVariables(colors);
  root.style.removeProperty(CONTEXT_CHIP_MESSAGE_VARIABLE);
  root.style.removeProperty(CONTEXT_CHIP_INVALID_VARIABLE);
  for (const [variable, value] of Object.entries(variables)) {
    root.style.setProperty(variable, value);
  }
}

// AA asks 4.5:1; the margin survives surfaces painted from rounded 8-bit colors.
const CALM_STATUS_CONTRAST = 4.6;

/** The colors the Calm look paints a status salience with; index.css maps them to `calm-*` tokens. */
export const CALM_STATUS_VARIABLES = {
  calm: "--calm-status-quiet",
  attention: "--calm-status-attention",
  alarm: "--calm-status-alarm",
} as const satisfies Record<ThreadStatusSalience, string>;

export const CALM_DONE_UNREAD_VARIABLE = "--calm-status-done-unread";

/** Surfaces a theme may tint per salience; index.css falls back to the warning, error and accent surfaces. */
const STATUS_SURFACE_VARIABLES = {
  attentionSurface: "--status-attention-surface",
  alarmSurface: "--status-alarm-surface",
  doneUnreadSurface: "--status-done-unread-surface",
} as const satisfies Partial<Record<ThemeStatusRole, string>>;

/**
 * Each calm color is solved for every surface status text sits on (rows, lists, palette), keeping
 * its hue. A theme's status roles replace the base hue; its surface for a role joins that role's.
 */
export function calmStatusVariables(
  colors: ThemeColors,
  roles: ThemeStatusRoles = {},
): Readonly<
  Record<
    (typeof CALM_STATUS_VARIABLES)[ThreadStatusSalience] | typeof CALM_DONE_UNREAD_VARIABLE,
    string
  >
> {
  const opaque = (value: string, under: ThemeRgbColor, coverage = 1) => {
    const parsed = parseThemeColor(value);
    return parsed
      ? mixThemeRgbColors(under, themeOklchToRgb(parsed.color, false), parsed.alpha * coverage)
      : under;
  };
  const canvas = opaque(colors.canvas, THEME_WHITE_FOREGROUND);
  const sidebar = opaque(colors.sidebar, canvas);
  const popover = opaque(colors.surfaceOverlay, canvas);
  const surfaces = [
    canvas,
    sidebar,
    opaque(colors.sidebarRowHover, sidebar),
    opaque(colors.sidebarRowActive, sidebar),
    opaque(colors.sidebarRowSelected, sidebar),
    opaque(colors.accentSurface, canvas),
    popover,
    opaque(colors.text, popover, 0.06),
    opaque(colors.text, popover, 0.09),
    opaque(colors.accentSurface, popover),
  ];
  const contrastOnSurfaces = (color: ThemeRgbColor, on: ReadonlyArray<ThemeRgbColor>) =>
    Math.min(...on.map((surface) => themeContrastRatio(color, surface)));
  const solve = (value: string, surfaceRole?: keyof typeof STATUS_SURFACE_VARIABLES) => {
    const roleSurface = surfaceRole ? roles[surfaceRole] : undefined;
    const on =
      roleSurface !== undefined && isThemeColor(roleSurface)
        ? [...surfaces, opaque(roleSurface, canvas), opaque(roleSurface, sidebar)]
        : surfaces;
    const blackContrast = contrastOnSurfaces(THEME_BLACK_FOREGROUND, on);
    const whiteContrast = contrastOnSurfaces(THEME_WHITE_FOREGROUND, on);
    const direction = blackContrast >= whiteContrast ? "darker" : "lighter";
    const minContrast = Math.min(CALM_STATUS_CONTRAST, Math.max(blackContrast, whiteContrast));
    const parsed = parseThemeColor(value);
    const base = parsed?.color ?? themeRgbToOklch(canvas);
    const solved = solveOklchLightness(base, on, minContrast, direction);
    return themeRgbToHexColor(themeOklchToRgb(solved));
  };
  const role = (value: string | undefined, fallback: string) =>
    value !== undefined && isThemeColor(value) ? value : fallback;
  return {
    [CALM_STATUS_VARIABLES.calm]: solve(role(roles.calmForeground, colors.mutedForeground)),
    [CALM_STATUS_VARIABLES.attention]: solve(
      role(roles.attentionForeground, colors.warningForeground),
      "attentionSurface",
    ),
    [CALM_STATUS_VARIABLES.alarm]: solve(
      role(roles.alarmForeground, colors.errorForeground),
      "alarmSurface",
    ),
    [CALM_DONE_UNREAD_VARIABLE]: solve(
      role(roles.doneUnreadForeground, role(roles.calmForeground, colors.mutedForeground)),
      "doneUnreadSurface",
    ),
  };
}

function applyStatusVariables(
  root: HTMLElement,
  colors: ThemeColors,
  roles: ThemeStatusRoles | undefined,
): void {
  applyContextChipVariables(root, colors);
  for (const [variable, value] of Object.entries(calmStatusVariables(colors, roles))) {
    root.style.setProperty(variable, value);
  }
  for (const [role, variable] of Object.entries(STATUS_SURFACE_VARIABLES)) {
    const value = roles?.[role as keyof typeof STATUS_SURFACE_VARIABLES];
    if (value !== undefined && isThemeColor(value)) root.style.setProperty(variable, value);
    else root.style.removeProperty(variable);
  }
}

const DIFF_TOOL_VARIABLES = {
  diffAdded: "--diff-role-added",
  diffRemoved: "--diff-role-removed",
  diffHunk: "--diff-role-hunk",
  toolRunning: "--tool-role-running",
  toolSuccess: "--tool-role-success",
  toolError: "--tool-role-error",
  diffAddedSurface: "--diff-role-added-surface",
  diffRemovedSurface: "--diff-role-removed-surface",
  diffHunkSurface: "--diff-role-hunk-surface",
} as const satisfies Record<ThemeDiffToolRole, string>;

/** Starting hues for the derived colours; each is solved to read on the surfaces it sits on. */
const DIFF_TOOL_BASE_COLORS = {
  light: {
    diffAdded: "#047857",
    diffRemoved: "#b91c1c",
    toolRunning: "#1d4ed8",
    toolSuccess: "#047857",
  },
  dark: {
    diffAdded: "#34d399",
    diffRemoved: "#f87171",
    toolRunning: "#60a5fa",
    toolSuccess: "#34d399",
  },
} as const;

const DIFF_TOOL_TEXT_CONTRAST = 4.5;
const DIFF_ROW_CONTRAST = 3;

/** The hex colour of `amount` of `overlay` mixed into `base`, as the diff stylesheets' colour-mix does. */
export function mixThemeColors(base: string, overlay: string, amount: number): string {
  const under = parseThemeRgbColor(base, THEME_BLACK_FOREGROUND);
  return themeRgbToHexColor(mixThemeRgbColors(under, parseThemeRgbColor(overlay, under), amount));
}

export type ResolvedDiffToolRole = Readonly<{
  /** The value to paint. */
  css: string;
  /** The opaque colour it resolves to; for a derived surface, the one on the code background. */
  color: string;
  explicit: boolean;
}>;

/**
 * Every diff and tool role as the opaque colour it resolves to. Roles a theme omits derive from
 * its palette; a derived row surface is mixed where it is painted, so it carries no CSS value.
 */
export function resolveDiffToolRoles(
  colors: ThemeColors,
  roles: ThemeDiffToolRoles | undefined,
  appearance: ThemeAppearance,
): Readonly<Record<ThemeDiffToolRole, ResolvedDiffToolRole>> {
  const canvas = parseThemeRgbColor(colors.canvas, THEME_BLACK_FOREGROUND);
  const code = parseThemeRgbColor(colors.codeBackground, canvas);
  const codeForeground = parseThemeRgbColor(colors.codeForeground, THEME_BLACK_FOREGROUND);
  const explicit = (role: ThemeDiffToolRole) => {
    const value = roles?.[role];
    return value !== undefined && isThemeColor(value) ? value : undefined;
  };
  const resolved = {} as Record<ThemeDiffToolRole, ResolvedDiffToolRole>;
  const hex = (surfaces: ReadonlyArray<ThemeRgbColor>) => surfaces.map(themeRgbToHexColor);
  const solved = (
    base: string,
    surfaces: ReadonlyArray<ThemeRgbColor>,
    tints: ReadonlyArray<ThemeRgbColor> = [],
    tintContrast = DIFF_TOOL_TEXT_CONTRAST,
  ) => {
    const readable = readableThemeColorOn(base, hex(surfaces), DIFF_TOOL_TEXT_CONTRAST);
    return tints.length === 0 ? readable : readableThemeColorOn(readable, hex(tints), tintContrast);
  };
  const set = (role: ThemeDiffToolRole, derive: () => string, under: ThemeRgbColor) => {
    const given = explicit(role);
    const css = given ?? derive();
    resolved[role] = {
      css,
      color: themeRgbToHexColor(parseThemeRgbColor(css, under)),
      explicit: given !== undefined,
    };
  };

  const base = DIFF_TOOL_BASE_COLORS[appearance];
  const hunkSurface = mixThemeRgbColors(code, codeForeground, HUNK_SURFACE_MIX);
  const diffMix = DIFF_SURFACE_MIX;
  const rowTints = (role: "diffAdded" | "diffRemoved") => {
    const color = parseThemeRgbColor(base[role], code);
    return [mixThemeRgbColors(code, color, diffMix), mixThemeRgbColors(canvas, color, diffMix)];
  };
  set(
    "diffAdded",
    () => solved(base.diffAdded, [canvas, code], rowTints("diffAdded"), DIFF_ROW_CONTRAST),
    code,
  );
  set(
    "diffRemoved",
    () => solved(base.diffRemoved, [canvas, code], rowTints("diffRemoved"), DIFF_ROW_CONTRAST),
    code,
  );
  set(
    "diffHunk",
    () =>
      solved(
        themeRgbToHexColor(mixThemeRgbColors(code, codeForeground, HUNK_TEXT_MIX)),
        [code, canvas],
        [hunkSurface, mixThemeRgbColors(canvas, codeForeground, HUNK_SURFACE_MIX)],
      ),
    code,
  );
  set("toolRunning", () => solved(base.toolRunning, [canvas]), canvas);
  set("toolSuccess", () => solved(base.toolSuccess, [canvas]), canvas);
  set("toolError", () => solved(colors.errorForeground, [canvas]), canvas);

  const tint = (role: "diffAdded" | "diffRemoved") => () =>
    themeRgbToHexColor(
      mixThemeRgbColors(code, parseThemeRgbColor(resolved[role].color, code), diffMix),
    );
  set("diffAddedSurface", tint("diffAdded"), code);
  set("diffRemovedSurface", tint("diffRemoved"), code);
  set("diffHunkSurface", () => themeRgbToHexColor(hunkSurface), code);
  return resolved;
}

/**
 * Every role as a CSS variable. Derived row surfaces are left out: the diff stylesheets mix them
 * from the code background where they paint, which a root-level value cannot follow.
 */
export function diffToolVariables(
  colors: ThemeColors,
  roles: ThemeDiffToolRoles | undefined,
  appearance: ThemeAppearance,
): Readonly<Record<string, string>> {
  const resolved = resolveDiffToolRoles(colors, roles, appearance);
  return Object.fromEntries(
    THEME_DIFF_TOOL_ROLES.flatMap((role) =>
      resolved[role].explicit || !role.endsWith("Surface")
        ? [[DIFF_TOOL_VARIABLES[role], resolved[role].css]]
        : [],
    ),
  );
}

function applyDiffToolVariables(
  root: HTMLElement,
  colors: ThemeColors,
  roles: ThemeDiffToolRoles | undefined,
  appearance: ThemeAppearance,
): void {
  const variables = diffToolVariables(colors, roles, appearance);
  for (const variable of Object.values(DIFF_TOOL_VARIABLES)) {
    const value = variables[variable];
    if (value === undefined) root.style.removeProperty(variable);
    else root.style.setProperty(variable, value);
  }
}

const STANDARD_STATUS_COLORS = {
  light: {
    error: "#fb2c36",
    errorForeground: "#c10007",
    warning: "#fe9a00",
    warningForeground: "#bb4d00",
  },
  dark: {
    error: "#fb414a",
    errorForeground: "#ff6467",
    warning: "#fe9a00",
    warningForeground: "#ffb900",
  },
} as const;

function standardStatusColors(canvas: ThemeRgbColor): {
  error: string;
  errorForeground: string;
  errorSurface: string;
  warning: string;
  warningForeground: string;
  warningSurface: string;
} {
  const appearance: ThemeAppearance = themeRelativeLuminance(canvas) < 0.179 ? "dark" : "light";
  const standard = STANDARD_STATUS_COLORS[appearance];
  const surfaceMix = appearance === "dark" ? 0.16 : 0.08;
  const surfaceOf = (value: string) =>
    mixThemeRgbColors(canvas, parseThemeRgbColor(value, canvas), surfaceMix);
  const readableOn = (foreground: string, surface: ThemeRgbColor) =>
    pipe(
      parseThemeRgbColor(foreground, canvas),
      themeRgbToOklch,
      (color) =>
        solveOklchLightness(color, [surface], 4.6, appearance === "dark" ? "lighter" : "darker"),
      themeOklchToThemeColor,
    );
  const errorSurface = surfaceOf(standard.error);
  const warningSurface = surfaceOf(standard.warning);
  return {
    error: toCanonicalThemeColor(standard.error)!,
    errorForeground: readableOn(standard.errorForeground, errorSurface),
    errorSurface: themeRgbToThemeColor(errorSurface),
    warning: toCanonicalThemeColor(standard.warning)!,
    warningForeground: readableOn(standard.warningForeground, warningSurface),
    warningSurface: themeRgbToThemeColor(warningSurface),
  };
}

export function createVividThemeColors(
  appearance: ThemeAppearance,
  backgroundValue: string,
  accentValue: string,
): ThemeColors {
  const defaults = getDefaultThemeColors(appearance);
  const canvasRgb = parseThemeRgbColor(
    backgroundValue,
    appearance === "dark" ? { r: 24, g: 15, b: 27 } : { r: 250, g: 245, b: 250 },
  );
  const accentRgb = parseThemeRgbColor(accentValue, { r: 168, g: 67, b: 112 });
  const canvas = themeRgbToOklch(canvasRgb);
  const accent = themeRgbToOklch(accentRgb);
  // At luminance 0.179, black and white text have equal contrast.
  const dark = themeRelativeLuminance(canvasRgb) < 0.179;
  const hue = accent.C < 0.02 ? canvas.h : accent.h;
  const tintC = Math.min(0.045, Math.max(0.008, accent.C * 0.22));
  const step = dark ? 1 : -1;

  const surfaceAt = (deltaL: number, chroma = tintC): ThemeOklch => ({
    L: Math.min(0.98, Math.max(0.05, canvas.L + step * deltaL)),
    C: chroma,
    h: hue,
  });
  const themeColor = (color: ThemeOklch) => themeOklchToThemeColor(color);

  const textBase: ThemeOklch = {
    L: dark ? 0.95 : 0.2,
    C: Math.min(0.035, accent.C * 0.25),
    h: hue,
  };
  const text = solveOklchLightness(textBase, [canvasRgb], 7, dark ? "lighter" : "darker");
  const textRgb = themeOklchToRgb(text);
  const textMutedRgb = standardMutedThemeText(canvasRgb, textRgb);

  const action: ThemeOklch = {
    L: Math.min(0.85, Math.max(0.35, accent.L + (dark ? 0.06 : -0.02))),
    C: Math.max(accent.C * 0.9, 0.06),
    h: (hue + 50) % 360,
  };
  const actionRgb = themeOklchToRgb(action);
  const actionForeground = readableThemeForeground(actionRgb);
  const accentForeground = readableThemeForeground(accentRgb);

  const sidebar = surfaceAt(0.045, tintC * 1.4);
  const sidebarRgb = themeOklchToRgb(sidebar);
  const surface = surfaceAt(0.015);
  const surfaceRaised = surfaceAt(0.05);
  const surfaceRaisedRgb = themeOklchToRgb(surfaceRaised);
  const surfaceOverlay = surfaceAt(0.075);
  const border = surfaceAt(dark ? 0.16 : 0.12, Math.min(0.07, accent.C * 0.35));
  const input = surfaceAt(dark ? 0.21 : 0.16, Math.min(0.08, accent.C * 0.4));
  const secondary = surfaceAt(dark ? 0.1 : 0.06, Math.min(0.09, accent.C * 0.5));
  const secondaryRgb = themeOklchToRgb(secondary);
  const muted = surfaceAt(dark ? 0.06 : 0.04, Math.min(0.06, accent.C * 0.35));
  const mutedRgb = themeOklchToRgb(muted);
  const accentSurface = surfaceAt(dark ? 0.13 : 0.08, Math.min(0.11, accent.C * 0.55));
  const accentSurfaceRgb = themeOklchToRgb(accentSurface);
  const messageSurface = surfaceAt(dark ? 0.16 : 0.1, Math.min(0.13, accent.C * 0.6));
  const messageSurfaceRgb = themeOklchToRgb(messageSurface);
  const codeBackground = surfaceAt(0.035, tintC * 0.8);
  const updateSurface = surfaceAt(dark ? 0.14 : 0.09, Math.min(0.12, accent.C * 0.55));

  const foregroundOn = (surfaceRgb: ThemeRgbColor): string =>
    themeOklchToThemeColor(
      solveOklchLightness(textBase, [surfaceRgb], 4.6, dark ? "lighter" : "darker"),
    );
  const mutedForeground = themeRgbToThemeColor(readableThemeText(mutedRgb, textRgb, 1, 4.6));
  const placeholder = themeRgbToThemeColor(readableThemeText(surfaceRaisedRgb, textRgb, 1, 4.6));

  const searchMatch = themeOklchToRgb(surfaceAt(0.22, Math.min(0.12, accent.C)));
  const searchMatchActive = themeOklchToRgb(surfaceAt(0.4, Math.min(0.18, accent.C)));

  const actionHover: ThemeOklch = { ...action, L: action.L + (dark ? 0.06 : -0.06) };

  return {
    ...defaults,
    ...standardStatusColors(canvasRgb),
    canvas: themeRgbToThemeColor(canvasRgb),
    chrome: themeRgbToThemeColor(canvasRgb),
    toolbar: themeRgbToThemeColor(canvasRgb),
    toolbarForeground: themeRgbToThemeColor(textRgb),
    toolbarBorder: themeColor(surfaceAt(dark ? 0.14 : 0.1, Math.min(0.08, accent.C * 0.4))),
    toolbarControl: themeColor(surfaceAt(dark ? 0.09 : 0.05, tintC * 1.3)),
    toolbarControlForeground: themeRgbToThemeColor(textRgb),
    toolbarControlHover: themeColor(surfaceAt(dark ? 0.14 : 0.09, tintC * 1.6)),
    surface: themeColor(surface),
    surfaceRaised: themeColor(surfaceRaised),
    surfaceOverlay: themeColor(surfaceOverlay),
    text: themeRgbToThemeColor(textRgb),
    textMuted: themeRgbToThemeColor(textMutedRgb),
    border: themeColor(border),
    input: themeColor(input),
    focus: themeRgbToThemeColor(accentRgb),
    accent: themeRgbToThemeColor(accentRgb),
    accentForeground: themeRgbToThemeColor(accentForeground),
    secondary: themeColor(secondary),
    secondaryForeground: foregroundOn(secondaryRgb),
    muted: themeColor(muted),
    mutedForeground,
    placeholder,
    secondaryLabel: themeRgbToThemeColor(textMutedRgb),
    iconMuted: themeRgbToThemeColor(textMutedRgb),
    update: themeRgbToThemeColor(accentRgb),
    updateForeground: foregroundOn(themeOklchToRgb(updateSurface)),
    updateSurface: themeColor(updateSurface),
    accentSurface: themeColor(accentSurface),
    accentSurfaceForeground: foregroundOn(accentSurfaceRgb),
    messageSurface: themeColor(messageSurface),
    messageForeground: foregroundOn(messageSurfaceRgb),
    messageAction: themeRgbToThemeColor(actionRgb),
    messageActionForeground: themeRgbToThemeColor(actionForeground),
    messageActionHover: themeColor(actionHover),
    codeBackground: themeColor(codeBackground),
    codeForeground: themeRgbToThemeColor(textRgb),
    searchMatchBackground: themeRgbToThemeColor(searchMatch),
    searchMatchForeground: themeRgbToThemeColor(readableThemeForeground(searchMatch)),
    searchMatchActiveBackground: themeRgbToThemeColor(searchMatchActive),
    searchMatchActiveForeground: themeRgbToThemeColor(readableThemeForeground(searchMatchActive)),
    sidebar: themeColor(sidebar),
    sidebarForeground: foregroundOn(sidebarRgb),
    sidebarMutedForeground: themeRgbToThemeColor(standardMutedThemeText(sidebarRgb, textRgb)),
    sidebarControlSurface: themeColor(surfaceAt(dark ? 0.1 : 0.07, tintC * 1.5)),
    sidebarRowHover: themeColor(surfaceAt(dark ? 0.08 : 0.06, Math.min(0.08, accent.C * 0.45))),
    sidebarRowActive: themeColor(surfaceAt(dark ? 0.12 : 0.09, Math.min(0.1, accent.C * 0.55))),
    sidebarRowSelected: themeColor(surfaceAt(dark ? 0.14 : 0.1, Math.min(0.11, accent.C * 0.6))),
    sidebarBorder: themeColor(surfaceAt(dark ? 0.17 : 0.12, Math.min(0.08, accent.C * 0.4))),
    terminalBackground: themeRgbToThemeColor(canvasRgb),
    terminalForeground: themeRgbToThemeColor(textRgb),
    terminalCursor: themeRgbToThemeColor(accentRgb),
    terminalSelection: themeColor(surfaceAt(dark ? 0.18 : 0.12, Math.min(0.12, accent.C * 0.55))),
    terminalScrollbar: themeColor(surfaceAt(dark ? 0.22 : 0.16, tintC)),
    terminalScrollbarHover: themeColor(surfaceAt(dark ? 0.3 : 0.22, tintC)),
  };
}

/** WCAG contrast between two opaque theme colors; unparseable colors count as black. */
export function themeColorContrast(first: string, second: string): number {
  const black = { r: 0, g: 0, b: 0 };
  return themeContrastRatio(parseThemeRgbColor(first, black), parseThemeRgbColor(second, black));
}

function themeContrastRatio(first: ThemeRgbColor, second: ThemeRgbColor): number {
  const firstLuminance = themeRelativeLuminance(first);
  const secondLuminance = themeRelativeLuminance(second);
  const lighter = Math.max(firstLuminance, secondLuminance);
  const darker = Math.min(firstLuminance, secondLuminance);
  return (lighter + 0.05) / (darker + 0.05);
}

function readableThemeForeground(background: ThemeRgbColor): ThemeRgbColor {
  const lightContrast = themeContrastRatio(background, THEME_LIGHT_FOREGROUND);
  const darkContrast = themeContrastRatio(background, THEME_DARK_FOREGROUND);
  if (Math.max(lightContrast, darkContrast) >= 4.5) {
    return lightContrast >= darkContrast ? THEME_LIGHT_FOREGROUND : THEME_DARK_FOREGROUND;
  }

  return themeContrastRatio(background, THEME_WHITE_FOREGROUND) >=
    themeContrastRatio(background, THEME_BLACK_FOREGROUND)
    ? THEME_WHITE_FOREGROUND
    : THEME_BLACK_FOREGROUND;
}

function readableThemeText(
  background: ThemeRgbColor,
  foreground: ThemeRgbColor,
  amount: number,
  minimumRatio: number,
): ThemeRgbColor {
  const softened = mixThemeRgbColors(foreground, background, amount);
  if (themeContrastRatio(softened, background) >= minimumRatio) return softened;

  let readable = foreground;
  let lowerAmount = 0;
  let upperAmount = amount;
  for (let index = 0; index < 12; index += 1) {
    const candidateAmount = (lowerAmount + upperAmount) / 2;
    const candidate = mixThemeRgbColors(foreground, background, candidateAmount);
    if (themeContrastRatio(candidate, background) >= minimumRatio) {
      readable = candidate;
      lowerAmount = candidateAmount;
    } else {
      upperAmount = candidateAmount;
    }
  }
  return readable;
}

const STANDARD_LIGHT_MUTED_CONTRAST = 4.705;
const STANDARD_DARK_MUTED_CONTRAST = 5.082;

function standardMutedThemeText(
  background: ThemeRgbColor,
  foreground: ThemeRgbColor,
): ThemeRgbColor {
  const target =
    themeRelativeLuminance(background) < 0.179
      ? STANDARD_DARK_MUTED_CONTRAST
      : STANDARD_LIGHT_MUTED_CONTRAST;
  return readableThemeText(background, foreground, 1, target);
}

export function getDefaultThemeColors(appearance: ThemeAppearance): ThemeColors {
  return appearance === "dark" ? T3_CHAT_THEME.variants!.dark! : T3_CHAT_THEME.colors;
}

export function updateThemeColorFamily(
  appearance: ThemeAppearance,
  colors: ThemeColors,
  role: ThemeColorRole,
  value: string,
): ThemeColors {
  const parsedSelected = parseThemeColor(value);
  if (!parsedSelected) return { ...colors, [role]: value };
  const normalized = formatOklchThemeColor(parsedSelected.color, parsedSelected.alpha);

  const canvas = parseThemeRgbColor(
    colors.canvas,
    appearance === "dark" ? { r: 24, g: 15, b: 27 } : { r: 250, g: 245, b: 250 },
  );
  const selected = themeOklchToRgb(parsedSelected.color);
  const selectedOn = (background: ThemeRgbColor) =>
    mixThemeRgbColors(background, selected, parsedSelected.alpha);
  const selectedOnCanvas = selectedOn(canvas);
  const accent = parseThemeRgbColor(colors.accent, { r: 168, g: 67, b: 112 });
  const canvasIsDark = themeRelativeLuminance(canvas) < 0.179;
  const terminalIsDark = themeRelativeLuminance(selectedOnCanvas) < 0.179;
  const colorOf = (color: ThemeRgbColor) => themeRgbToThemeColor(color);
  const foregroundOn = (background: ThemeRgbColor) => colorOf(readableThemeForeground(background));
  const selectedToneOn = (background: ThemeRgbColor) =>
    themeOklchToThemeColor(
      solveOklchLightness(
        parsedSelected.color,
        [background],
        4.6,
        themeRelativeLuminance(background) < 0.179 ? "lighter" : "darker",
      ),
    );
  const statusColors = () => {
    const surface = mixThemeRgbColors(canvas, selectedOnCanvas, canvasIsDark ? 0.16 : 0.08);
    return {
      foreground: selectedToneOn(surface),
      surface: colorOf(surface),
    };
  };

  switch (role) {
    case "canvas":
      return { ...colors, canvas: normalized, chrome: normalized, toolbar: normalized };
    case "surface":
    case "surfaceRaised":
    case "surfaceOverlay":
    case "input":
    case "sidebarControlSurface":
      return { ...colors, [role]: normalized };
    case "text":
      return {
        ...colors,
        text: normalized,
        toolbarForeground: normalized,
        toolbarControlForeground: normalized,
      };
    case "mutedForeground":
      return {
        ...colors,
        textMuted: normalized,
        mutedForeground: normalized,
        placeholder: normalized,
        secondaryLabel: normalized,
        iconMuted: normalized,
        sidebarMutedForeground: normalized,
      };
    case "border":
      return {
        ...colors,
        border: normalized,
        toolbarBorder: normalized,
        sidebarBorder: normalized,
      };
    case "secondary":
      return {
        ...colors,
        secondary: normalized,
        secondaryForeground: foregroundOn(selectedOnCanvas),
        muted: normalized,
        toolbarControl: normalized,
      };
    case "accentSurface":
      return {
        ...colors,
        accentSurface: normalized,
        accentSurfaceForeground: foregroundOn(selectedOnCanvas),
        toolbarControlHover: normalized,
      };
    case "accent": {
      const updateSurface = mixThemeRgbColors(canvas, selectedOnCanvas, canvasIsDark ? 0.32 : 0.16);
      return {
        ...colors,
        accent: normalized,
        accentForeground: foregroundOn(selectedOnCanvas),
        focus: normalized,
        update: normalized,
        updateForeground: selectedToneOn(updateSurface),
        updateSurface: colorOf(updateSurface),
        terminalCursor: normalized,
      };
    }
    case "messageAction": {
      const actionForeground = readableThemeForeground(selectedOnCanvas);
      const towardOpposite =
        actionForeground === THEME_LIGHT_FOREGROUND || actionForeground === THEME_WHITE_FOREGROUND
          ? THEME_BLACK_FOREGROUND
          : THEME_WHITE_FOREGROUND;
      const actionHover = mixThemeRgbColors(selected, towardOpposite, 0.12);
      return {
        ...colors,
        messageAction: normalized,
        messageActionForeground: colorOf(actionForeground),
        messageActionHover: formatOklchThemeColor(
          themeRgbToOklch(actionHover),
          parsedSelected.alpha,
        ),
      };
    }
    case "messageSurface":
      return {
        ...colors,
        messageSurface: normalized,
        messageForeground: foregroundOn(selectedOnCanvas),
      };
    case "searchMatchBackground":
      return {
        ...colors,
        searchMatchBackground: colorOf(selectedOnCanvas),
        searchMatchForeground: foregroundOn(selectedOnCanvas),
      };
    case "searchMatchActiveBackground":
      return {
        ...colors,
        searchMatchActiveBackground: colorOf(selectedOnCanvas),
        searchMatchActiveForeground: foregroundOn(selectedOnCanvas),
      };
    case "codeBackground":
      return {
        ...colors,
        codeBackground: normalized,
        codeForeground: foregroundOn(selectedOnCanvas),
      };
    case "sidebar":
      return {
        ...colors,
        sidebar: normalized,
        sidebarForeground: foregroundOn(selectedOnCanvas),
      };
    case "sidebarRowSelected": {
      const sidebar = parseThemeRgbColor(colors.sidebar, canvas);
      const selectedOnSidebar = selectedOn(sidebar);
      return {
        ...colors,
        sidebarRowHover: colorOf(mixThemeRgbColors(sidebar, selectedOnSidebar, 0.5)),
        sidebarRowActive: colorOf(mixThemeRgbColors(sidebar, selectedOnSidebar, 0.8)),
        sidebarRowSelected: normalized,
      };
    }
    case "terminalBackground": {
      const terminalForeground = readableThemeForeground(selectedOnCanvas);
      return {
        ...colors,
        terminalBackground: normalized,
        terminalForeground: colorOf(terminalForeground),
        terminalSelection: colorOf(
          mixThemeRgbColors(selectedOnCanvas, accent, terminalIsDark ? 0.35 : 0.18),
        ),
        terminalScrollbar: colorOf(
          mixThemeRgbColors(selectedOnCanvas, terminalForeground, terminalIsDark ? 0.42 : 0.22),
        ),
        terminalScrollbarHover: colorOf(
          mixThemeRgbColors(selectedOnCanvas, terminalForeground, terminalIsDark ? 0.55 : 0.32),
        ),
      };
    }
    case "error": {
      const status = statusColors();
      return {
        ...colors,
        error: normalized,
        errorForeground: status.foreground,
        errorSurface: status.surface,
      };
    }
    case "warning": {
      const status = statusColors();
      return {
        ...colors,
        warning: normalized,
        warningForeground: status.foreground,
        warningSurface: status.surface,
      };
    }
    default:
      return { ...colors, [role]: normalized };
  }
}

const BUILT_IN_THEME_DEFINITIONS: ReadonlyArray<ThemeDefinition> = BUILT_IN_THEMES;

export function getThemeDefinition(theme: ThemePreference): ThemeDefinition | null {
  const themeId = themeIdFromPreference(theme);
  return (
    BUILT_IN_THEME_DEFINITIONS.find((definition) => definition.id === themeId) ??
    getCustomThemes().find((definition) => definition.id === themeId) ??
    getEnvironmentThemes().find((definition) => definition.id === themeId) ??
    null
  );
}

export function themeAllowsSidebarArtwork(theme: ThemePreference): boolean {
  if (getThemeDefinition(theme) === null) return true;
  const themeId = themeIdFromPreference(theme);
  return (
    BUILT_IN_THEME_DEFINITIONS.find((definition) => definition.id === themeId)?.sidebarArtwork ===
    true
  );
}

/** Every selection path must check single-appearance themes to keep mix and appearance tiles in sync. */
export function singleAppearanceOf(theme: ThemeDefinition): ThemeAppearance | null {
  const modes = getThemeModes(theme);
  return modes.length === 1 ? modes[0]! : null;
}

export function getThemeColorsForMode(
  theme: ThemeDefinition,
  mode: ThemeAppearance,
): ThemeColors | null {
  if (mode === theme.appearance) return theme.colors;
  return theme.variants?.[mode] ?? null;
}

export function getThemeModes(theme: ThemeDefinition): ReadonlyArray<ThemeAppearance> {
  return (["light", "dark"] as const).filter((mode) => getThemeColorsForMode(theme, mode) !== null);
}

export function getThemePreferenceMode(theme: ThemePreference): ThemeAppearance | null {
  if (theme === "system") return null;
  if (theme === "light" || theme === "dark") return theme;
  const legacyMode = legacyThemeMode(theme);
  if (legacyMode) return legacyMode;
  return getThemeDefinition(theme)?.appearance ?? null;
}

export function themeIdFromName(name: string): string {
  const label = name.trim().toLowerCase();
  const normalized = label
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (normalized || !label) return normalized || "custom-theme";

  // Names without ASCII letters or digits still need independent, stable ids.
  let hash = 2_166_136_261;
  for (let index = 0; index < label.length; index += 1) {
    hash ^= label.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return `theme-${(hash >>> 0).toString(36)}`;
}

export class ThemeLibraryStorageError extends Schema.TaggedError<ThemeLibraryStorageError>()(
  "ThemeLibraryStorageError",
  {
    storageKey: Schema.String,
    operation: Schema.Literals(["read", "write"]),
    reason: Schema.Literals(["malformed", "storage-unavailable"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.operation === "read"
      ? t("Failed to read the theme library from {storageKey}.", { storageKey: this.storageKey })
      : t("Failed to write the theme library to {storageKey}.", { storageKey: this.storageKey });
  }
}

function saveCustomThemes(
  storedThemes: ReadonlyArray<unknown>,
  themes: ReadonlyArray<ThemeDefinition>,
): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(CUSTOM_THEMES_STORAGE_KEY, JSON.stringify(storedThemes));
    customThemeLibrarySnapshot = { status: "ready", storedThemes, themes };
  } catch (cause) {
    throw new ThemeLibraryStorageError({
      storageKey: CUSTOM_THEMES_STORAGE_KEY,
      operation: "write",
      reason: "storage-unavailable",
      cause,
    });
  }
  notifyCustomThemeListeners();
}

function requireWritableCustomThemeLibrary(
  snapshot: CustomThemeLibrarySnapshot,
): Extract<CustomThemeLibrarySnapshot, { status: "ready" }> {
  if (snapshot.status === "unavailable") {
    throw new ThemeLibraryStorageError({
      storageKey: CUSTOM_THEMES_STORAGE_KEY,
      operation: "read",
      reason: snapshot.reason,
      ...("cause" in snapshot ? { cause: snapshot.cause } : {}),
    });
  }
  return snapshot;
}

function getWritableCustomThemeLibrary(): Extract<CustomThemeLibrarySnapshot, { status: "ready" }> {
  return requireWritableCustomThemeLibrary(getCustomThemeLibrarySnapshot());
}

function readWritableCustomThemeLibrary(): Extract<
  CustomThemeLibrarySnapshot,
  { status: "ready" }
> {
  return requireWritableCustomThemeLibrary(readCustomThemeLibrarySnapshot());
}

function storedThemeHasId(storedTheme: unknown, themeId: string): boolean {
  return isRecord(storedTheme) && storedTheme.id === themeId;
}

function storedThemeHasCollectionId(storedTheme: unknown, collectionId: string): boolean {
  return (
    isRecord(storedTheme) &&
    isRecord(storedTheme.collection) &&
    storedTheme.collection.id === collectionId
  );
}

export function installCustomTheme(theme: ThemeDefinition): ThemeDefinition {
  if (RESERVED_THEME_IDS.has(theme.id)) {
    throw new Error(t('The theme id "{id}" is reserved.', { id: theme.id }));
  }
  const library = getWritableCustomThemeLibrary();
  if (
    BUILT_IN_THEME_DEFINITIONS.some((existing) => existing.id === theme.id) ||
    library.storedThemes.some((storedTheme) => storedThemeHasId(storedTheme, theme.id))
  ) {
    throw new Error(t('A theme named "{label}" is already installed.', { label: theme.label }));
  }
  const canonicalTheme = canonicalizeThemeDefinition(theme);
  const themes = [...library.themes, canonicalTheme];
  saveCustomThemes([...library.storedThemes, canonicalTheme], themes);
  return canonicalTheme;
}

export function updateCustomTheme(theme: ThemeDefinition): ThemeDefinition {
  if (RESERVED_THEME_IDS.has(theme.id)) {
    throw new Error(t('The theme id "{id}" is reserved.', { id: theme.id }));
  }

  const library = getWritableCustomThemeLibrary();
  const themes = library.themes;
  const themeIndex = themes.findIndex((existing) => existing.id === theme.id);
  if (themeIndex === -1) {
    throw new Error(t('The theme "{label}" is not installed.', { label: theme.label }));
  }

  const canonicalTheme = canonicalizeThemeDefinition(theme);
  const nextThemes = [...themes];
  nextThemes[themeIndex] = canonicalTheme;

  const nextStoredThemes: unknown[] = [];
  let replaced = false;
  for (const storedTheme of library.storedThemes) {
    if (!storedThemeHasId(storedTheme, theme.id)) {
      nextStoredThemes.push(storedTheme);
    } else if (!replaced) {
      nextStoredThemes.push(canonicalTheme);
      replaced = true;
    }
  }
  saveCustomThemes(nextStoredThemes, nextThemes);
  return canonicalTheme;
}

export function replaceCustomThemeCollection(
  collectionId: string,
  themes: ReadonlyArray<ThemeDefinition>,
  options?: { expectedCollection?: ReadonlyArray<ThemeDefinition> },
): ReadonlyArray<ThemeDefinition> {
  if (themes.length === 0) throw new Error(t("A theme collection cannot be empty."));

  const validated = themes.map((theme) => parseStoredTheme(theme));
  if (
    validated.some((theme) => theme === null || theme.collection?.id !== collectionId) ||
    new Set(validated.map((theme) => theme?.id)).size !== validated.length
  ) {
    throw new Error(t("That theme collection is invalid."));
  }
  const replacement = validated as ThemeDefinition[];
  const library = readWritableCustomThemeLibrary();
  const current = library.themes;
  const currentCollection = current.filter((theme) => theme.collection?.id === collectionId);
  if (
    options?.expectedCollection &&
    JSON.stringify(currentCollection) !== JSON.stringify(options.expectedCollection)
  ) {
    throw new Error(
      t("Your installed themes changed while this package was downloading. Try again."),
    );
  }
  const occupiedIds = new Set(BUILT_IN_THEME_DEFINITIONS.map((theme) => theme.id));
  for (const storedTheme of library.storedThemes) {
    if (
      !storedThemeHasCollectionId(storedTheme, collectionId) &&
      isRecord(storedTheme) &&
      typeof storedTheme.id === "string"
    ) {
      occupiedIds.add(storedTheme.id);
    }
  }
  const conflictingTheme = replacement.find(
    (theme) => RESERVED_THEME_IDS.has(theme.id) || occupiedIds.has(theme.id),
  );
  if (conflictingTheme) {
    throw new Error(
      t('A theme named "{label}" is already installed.', { label: conflictingTheme.label }),
    );
  }

  const nextStoredThemes: unknown[] = [];
  let insertedReplacement = false;
  for (const storedTheme of library.storedThemes) {
    if (!storedThemeHasCollectionId(storedTheme, collectionId)) {
      nextStoredThemes.push(storedTheme);
    } else if (!insertedReplacement) {
      nextStoredThemes.push(...replacement);
      insertedReplacement = true;
    }
  }
  if (!insertedReplacement) nextStoredThemes.push(...replacement);

  saveCustomThemes(nextStoredThemes, parseStoredThemes(nextStoredThemes));
  return replacement;
}

export function removeCustomTheme(themeId: string): void {
  removeCustomThemes([themeId]);
}

export function removeCustomThemes(themeIds: ReadonlyArray<string>): void {
  const removedIds = new Set(themeIds);
  if (removedIds.size === 0) return;
  const library = getWritableCustomThemeLibrary();
  const nextThemes = library.themes.filter((theme) => !removedIds.has(theme.id));
  if (nextThemes.length === library.themes.length) return;
  saveCustomThemes(
    library.storedThemes.filter(
      (storedTheme) =>
        !isRecord(storedTheme) ||
        typeof storedTheme.id !== "string" ||
        !removedIds.has(storedTheme.id),
    ),
    nextThemes,
  );
}

function parseThemeColorOverrides(value: unknown): ThemeColorOverrides {
  if (!isRecord(value)) throw new Error(t("Theme colors must be objects."));

  const overrides: Partial<Record<ThemeColorRole, string>> = {};
  for (const [role, color] of Object.entries(value)) {
    if (!THEME_COLOR_ROLE_SET.has(role)) {
      throw new Error(t('"{role}" is not a supported theme color role.', { role }));
    }
    const normalized = toCanonicalThemeColor(color);
    if (!normalized) {
      throw new Error(
        t('The color for "{role}" must be a literal CSS color such as oklch(0.62 0.2 280).', {
          role,
        }),
      );
    }
    overrides[role as ThemeColorRole] = normalized;
  }
  if (Object.keys(overrides).length === 0) {
    throw new Error(t("Add at least one color role to the theme file."));
  }
  return overrides;
}

function parseThemeSeedColor(name: string, value: unknown): string {
  if (typeof value !== "string" || !toCanonicalThemeColor(value)) {
    throw new Error(t("The theme''s \"{name}\" must be a literal CSS color.", { name }));
  }
  return value;
}

export function parseThemeFile(value: unknown): ThemeDefinition {
  if (!isRecord(value)) {
    throw new Error(t("Theme files must contain a JSON object."));
  }
  if (value.version !== THEME_FILE_VERSION) {
    throw new Error(
      t("This theme file uses an unsupported version. Expected {version}.", {
        version: THEME_FILE_VERSION,
      }),
    );
  }

  const name = value.name;
  const appearance = value.appearance;
  const rawColors = value.colors;
  if (!isThemeLabel(name)) throw new Error(t("Theme files need a name (48 characters or fewer)."));
  if (!isThemeAppearance(appearance)) {
    throw new Error(t('Theme files need an appearance of "light" or "dark".'));
  }
  if (!isRecord(rawColors)) throw new Error(t("Theme files need a colors object."));

  const id = value.id === undefined ? themeIdFromName(name) : value.id;
  if (!isThemeId(id)) {
    throw new Error(t("Theme ids may only contain lowercase letters, numbers, and hyphens."));
  }
  if (RESERVED_THEME_IDS.has(id)) {
    throw new Error(t('The theme id "{id}" is reserved.', { id }));
  }

  const overrides = parseThemeColorOverrides(rawColors);
  const statusRoles = parseThemeStatusRoles(value.statusRoles);
  const diffToolRoles = parseThemeDiffToolRoles(value.diffToolRoles);
  const collection = parseThemeCollection(value.collection);
  if (value.collection !== undefined && !collection) {
    throw new Error(t("Theme collections need a valid id and label."));
  }

  if (value.css !== undefined && !isThemeCss(value.css)) {
    throw new Error(
      t("Theme CSS must be text of {max} characters or fewer.", { max: THEME_CSS_MAX_LENGTH }),
    );
  }

  const fallback =
    value.canvas !== undefined && value.accent !== undefined
      ? createVividThemeColors(
          appearance,
          parseThemeSeedColor("canvas", value.canvas),
          parseThemeSeedColor("accent", value.accent),
        )
      : getDefaultThemeColors(appearance);
  const variants: Partial<Record<ThemeAppearance, ThemeColors>> = {};
  if (value.variants !== undefined) {
    if (!isRecord(value.variants)) throw new Error(t("Theme variants must be an object."));
    for (const [variantAppearance, variantColors] of Object.entries(value.variants)) {
      if (!isThemeAppearance(variantAppearance)) {
        throw new Error(t('Theme variants may only be named "light" or "dark".'));
      }
      if (variantAppearance === appearance) {
        throw new Error(
          t('Theme variants must not repeat the base appearance "{appearance}".', { appearance }),
        );
      }
      const variantFallback = getDefaultThemeColors(variantAppearance);
      variants[variantAppearance] = {
        ...variantFallback,
        ...parseThemeColorOverrides(variantColors),
      };
    }
  }

  return {
    id,
    label: name.trim(),
    appearance,
    colors: { ...fallback, ...overrides },
    ...(Object.keys(variants).length > 0 ? { variants } : {}),
    ...(collection ? { collection } : {}),
    ...(statusRoles ? { statusRoles } : {}),
    ...(diffToolRoles ? { diffToolRoles } : {}),
    ...(value.managed === true ? { managed: true } : {}),
    ...(value.css ? { css: value.css } : {}),
  };
}

/** A copy of `theme` under `name` and the id it derives. The collection stays behind. */
export function renameTheme(theme: ThemeDefinition, name: string): ThemeDefinition {
  return parseThemeFile({
    version: THEME_FILE_VERSION,
    name,
    appearance: theme.appearance,
    colors: theme.colors,
    ...(theme.variants ? { variants: theme.variants } : {}),
    ...(theme.managed ? { managed: true } : {}),
    ...(theme.css ? { css: theme.css } : {}),
  });
}

export function serializeThemeFile(theme: ThemeDefinition): string {
  const canonicalTheme = canonicalizeThemeDefinition(theme);
  const file: ThemeFile = {
    version: THEME_FILE_VERSION,
    id: canonicalTheme.id,
    name: canonicalTheme.label,
    appearance: canonicalTheme.appearance,
    colors: canonicalTheme.colors,
    ...(canonicalTheme.variants ? { variants: canonicalTheme.variants } : {}),
    ...(canonicalTheme.collection ? { collection: canonicalTheme.collection } : {}),
    ...(canonicalTheme.statusRoles ? { statusRoles: canonicalTheme.statusRoles } : {}),
    ...(canonicalTheme.diffToolRoles ? { diffToolRoles: canonicalTheme.diffToolRoles } : {}),
    ...(canonicalTheme.managed ? { managed: true } : {}),
    ...(canonicalTheme.css ? { css: canonicalTheme.css } : {}),
  };
  return `${JSON.stringify(file, null, 2)}\n`;
}

const APP_THEME_VARIABLES: Readonly<Record<ThemeColorRole, string>> = {
  canvas: "--app-theme-canvas",
  chrome: "--app-theme-chrome",
  toolbar: "--app-theme-toolbar",
  toolbarForeground: "--app-theme-toolbar-foreground",
  toolbarBorder: "--app-theme-toolbar-border",
  toolbarControl: "--app-theme-toolbar-control",
  toolbarControlForeground: "--app-theme-toolbar-control-foreground",
  toolbarControlHover: "--app-theme-toolbar-control-hover",
  surface: "--app-theme-surface",
  surfaceRaised: "--app-theme-surface-raised",
  surfaceOverlay: "--app-theme-surface-overlay",
  text: "--app-theme-text",
  textMuted: "--app-theme-text-muted",
  border: "--app-theme-border",
  input: "--app-theme-input",
  focus: "--app-theme-focus",
  accent: "--app-theme-accent",
  accentForeground: "--app-theme-accent-foreground",
  secondary: "--app-theme-secondary",
  secondaryForeground: "--app-theme-secondary-foreground",
  muted: "--app-theme-muted",
  mutedForeground: "--app-theme-muted-foreground",
  placeholder: "--app-theme-placeholder",
  secondaryLabel: "--app-theme-secondary-label",
  iconMuted: "--app-theme-icon-muted",
  error: "--app-theme-error",
  errorForeground: "--app-theme-error-foreground",
  errorSurface: "--app-theme-error-surface",
  warning: "--app-theme-warning",
  warningForeground: "--app-theme-warning-foreground",
  warningSurface: "--app-theme-warning-surface",
  update: "--app-theme-update",
  updateForeground: "--app-theme-update-foreground",
  updateSurface: "--app-theme-update-surface",
  accentSurface: "--app-theme-accent-surface",
  accentSurfaceForeground: "--app-theme-accent-surface-foreground",
  messageSurface: "--app-theme-message-surface",
  messageForeground: "--app-theme-message-foreground",
  messageAction: "--app-theme-message-action",
  messageActionForeground: "--app-theme-message-action-foreground",
  messageActionHover: "--app-theme-message-action-hover",
  codeBackground: "--app-theme-code-background",
  codeForeground: "--app-theme-code-foreground",
  searchMatchBackground: "--app-theme-search-match-background",
  searchMatchForeground: "--app-theme-search-match-foreground",
  searchMatchActiveBackground: "--app-theme-search-match-active-background",
  searchMatchActiveForeground: "--app-theme-search-match-active-foreground",
  sidebar: "--app-theme-sidebar",
  sidebarForeground: "--app-theme-sidebar-foreground",
  sidebarMutedForeground: "--app-theme-sidebar-muted-foreground",
  sidebarControlSurface: "--app-theme-sidebar-control-surface",
  sidebarRowHover: "--app-theme-sidebar-row-hover",
  sidebarRowActive: "--app-theme-sidebar-row-active",
  sidebarRowSelected: "--app-theme-sidebar-row-selected",
  sidebarBorder: "--app-theme-sidebar-border",
  terminalBackground: "--app-theme-terminal-background",
  terminalForeground: "--app-theme-terminal-foreground",
  terminalCursor: "--app-theme-terminal-cursor",
  terminalSelection: "--app-theme-terminal-selection-background",
  terminalScrollbar: "--app-theme-terminal-scrollbar",
  terminalScrollbarHover: "--app-theme-terminal-scrollbar-hover",
};

export function getThemeColorVariable(role: ThemeColorRole): string {
  return APP_THEME_VARIABLES[role];
}

export const THEME_PREVIEW_ID = "__preview";

/** Callers must restore the stored theme with refreshTheme when the draft closes. */
export function applyThemeColorPreview(
  colors: ThemeColors,
  appearance: ThemeAppearance,
  diffToolRoles?: ThemeDiffToolRoles,
  css?: string,
): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (!root?.style) return;

  root.dataset.themeId = THEME_PREVIEW_ID;
  root.classList.toggle("dark", appearance === "dark");
  for (const [role, value] of Object.entries(colors) as Array<[ThemeColorRole, string]>) {
    if (isThemeColor(value)) root.style.setProperty(APP_THEME_VARIABLES[role], value);
  }
  applyContextChipVariables(root, colors);
  applyStatusVariables(root, colors, undefined);
  applyDiffToolVariables(root, colors, diffToolRoles, appearance);
  applyThemeCss(css);
  applyTerminalPalette(root, undefined);
  setThemePreviewState({ kind: "editor", appearance });
}

function applyTerminalPalette(root: HTMLElement, palette: ReadonlyArray<string> | undefined): void {
  for (let index = 0; index < TERMINAL_ANSI_COLOR_COUNT; index += 1) {
    const color = palette?.[index];
    if (color !== undefined && isThemeColor(color)) {
      root.style.setProperty(terminalAnsiVariable(index), color);
    } else {
      root.style.removeProperty(terminalAnsiVariable(index));
    }
  }
}

function applyThemePaletteToRoot(
  root: HTMLElement,
  theme: ThemePreference,
  appearance?: ThemeAppearance,
): void {
  const palette = getThemeDefinition(theme);
  applyThemeCss(palette?.css);
  applyThemeBackground(palette?.id);

  if (palette) {
    root.dataset.themeId = palette.id;
    const mode = appearance ?? legacyThemeMode(theme) ?? palette.appearance;
    const colors = getThemeColorsForMode(palette, mode) ?? palette.colors;
    for (const [role, value] of Object.entries(colors) as Array<[ThemeColorRole, string]>) {
      root.style.setProperty(APP_THEME_VARIABLES[role], value);
    }
    applyStatusVariables(root, colors, palette.statusRoles?.[mode]);
    applyDiffToolVariables(root, colors, palette.diffToolRoles?.[mode], mode);
    applyTerminalPalette(root, palette.terminalPalette?.[mode]);
    return;
  }

  delete root.dataset.themeId;
  applyTerminalPalette(root, undefined);
  for (const variable of Object.values(APP_THEME_VARIABLES)) {
    root.style.removeProperty(variable);
  }
  const standardAppearance = appearance ?? "light";
  const standardColors = getStandardPaintedThemeColors(standardAppearance);
  applyStatusVariables(root, standardColors, undefined);
  applyDiffToolVariables(root, standardColors, undefined, standardAppearance);
}

export function applyThemePalette(theme: ThemePreference, appearance?: ThemeAppearance): void {
  if (typeof document === "undefined") return;

  const root = document.documentElement;
  if (!root?.style) return;

  setThemePreviewState(null);
  applyThemePaletteToRoot(root, theme, appearance);
}

function getThemePalettePreviewSignature(
  theme: ThemePreference,
  appearance: ThemeAppearance,
): string {
  const palette = getThemeDefinition(theme);
  const sidebarArtwork = themeAllowsSidebarArtwork(theme) ? "1" : "0";
  if (!palette) {
    return `standard:${appearance}:${sidebarArtwork}`;
  }
  const mode = appearance ?? legacyThemeMode(theme) ?? palette.appearance;
  const colors = getThemeColorsForMode(palette, mode) ?? palette.colors;
  const statusRoles = palette.statusRoles?.[mode];
  const diffToolRoles = palette.diffToolRoles?.[mode];
  const terminalPalette = palette.terminalPalette?.[mode];
  return [
    "palette",
    palette.id,
    mode,
    sidebarArtwork,
    ...THEME_COLOR_ROLES.map((role) => colors[role]),
    ...THEME_STATUS_ROLE_NAMES.map((role) => statusRoles?.[role] ?? ""),
    ...THEME_DIFF_TOOL_ROLES.map((role) => diffToolRoles?.[role] ?? ""),
    ...Array.from(
      { length: TERMINAL_ANSI_COLOR_COUNT },
      (_, index) => terminalPalette?.[index] ?? "",
    ),
  ].join("\0");
}

/** Callers must restore the stored theme with refreshTheme when closing without committing. */
export function applyThemePalettePreview(
  theme: ThemePreference,
  appearance: ThemeAppearance,
): boolean {
  if (typeof document === "undefined") return false;

  const root = document.documentElement;
  if (!root?.style) return false;
  const signature = getThemePalettePreviewSignature(theme, appearance);
  if (
    themePreviewState?.kind === "palette" &&
    themePreviewState.theme === theme &&
    themePreviewState.appearance === appearance &&
    themePreviewState.signature === signature
  ) {
    return false;
  }

  applyThemePaletteToRoot(root, theme, appearance);
  root.classList.toggle("dark", appearance === "dark");
  setThemePreviewState({
    kind: "palette",
    theme,
    appearance,
    sidebarArtwork: themeAllowsSidebarArtwork(theme),
    signature,
  });
  return true;
}

export function resolveThemeAppearance(
  theme: ThemePreference,
  systemDark: boolean,
  followSystem?: boolean,
  appearanceMode?: ThemePreferenceMode,
  halves?: ThemeHalves | null,
): "light" | "dark" {
  const systemAppearance = systemDark ? "dark" : "light";
  const mode = appearanceMode ?? ((followSystem ?? theme === "system") ? "system" : null);
  // A scheduled caller passes the schedule's current appearance as systemDark.
  if (mode === "system" || mode === "scheduled") {
    if (halves?.[systemAppearance]) return systemAppearance;
    const definition = getThemeDefinition(theme);
    return definition && getThemeColorsForMode(definition, systemAppearance) === null
      ? definition.appearance
      : systemAppearance;
  }
  if (mode === "light" || mode === "dark") {
    if (halves?.[mode]) return mode;
    const definition = getThemeDefinition(theme);
    return definition && getThemeColorsForMode(definition, mode) === null
      ? definition.appearance
      : mode;
  }
  return getThemePreferenceMode(theme) ?? "light";
}

export function resolveDesktopTheme(
  theme: ThemePreference,
  followSystem?: boolean,
  appearanceMode?: ThemeAppearance | "system",
  halves?: ThemeHalves | null,
): "light" | "dark" | "system" {
  const mode = appearanceMode ?? ((followSystem ?? theme === "system") ? "system" : null);
  if (mode === "system") {
    const definition = getThemeDefinition(theme);
    const hasLightMode =
      halves?.light !== undefined ||
      (definition !== null && getThemeColorsForMode(definition, "light") !== null);
    const hasDarkMode =
      halves?.dark !== undefined ||
      (definition !== null && getThemeColorsForMode(definition, "dark") !== null);
    return definition && (!hasLightMode || !hasDarkMode) ? definition.appearance : "system";
  }
  if (mode === "light" || mode === "dark") {
    if (halves?.[mode]) return mode;
    const definition = getThemeDefinition(theme);
    return definition && getThemeColorsForMode(definition, mode) === null
      ? definition.appearance
      : mode;
  }
  return getThemePreferenceMode(theme) ?? "system";
}

export function isKnownThemePreference(theme: string): boolean {
  if (theme === "light" || theme === "dark" || theme === "system") return true;
  return getThemeDefinition(theme) !== null;
}

export type ThemeHalves = Readonly<{ light?: string; dark?: string }>;

export function parseThemeHalves(raw: string | null): ThemeHalves | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value)) return null;
    const halves: { light?: string; dark?: string } = {};
    for (const appearance of ["light", "dark"] as const) {
      const themeId = value[appearance];
      if (typeof themeId !== "string") continue;
      const definition = getThemeDefinition(themeId);
      if (definition && getThemeColorsForMode(definition, appearance) !== null) {
        halves[appearance] = definition.id;
      }
    }
    return halves.light !== undefined || halves.dark !== undefined ? halves : null;
  } catch {
    return null;
  }
}

export function resolveThemeHalf(
  theme: ThemePreference,
  halves: ThemeHalves | null,
  appearance: ThemeAppearance,
): ThemePreference {
  return halves?.[appearance] ?? theme;
}

const MINUTES_PER_DAY = 24 * 60;
const SCHEDULE_TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Local clock times ("HH:MM") at which day (light) and night (dark) begin. */
export type AppearanceSchedule = Readonly<{ dayStart: string; nightStart: string }>;

export const DEFAULT_APPEARANCE_SCHEDULE: AppearanceSchedule = {
  dayStart: "07:00",
  nightStart: "19:00",
};

export function isScheduleTime(value: unknown): value is string {
  return typeof value === "string" && SCHEDULE_TIME_PATTERN.test(value);
}

function scheduleMinutes(time: string): number {
  const [, hours, minutes] = SCHEDULE_TIME_PATTERN.exec(time)!;
  return Number(hours) * 60 + Number(minutes);
}

export function parseAppearanceSchedule(raw: string | null): AppearanceSchedule {
  if (!raw) return DEFAULT_APPEARANCE_SCHEDULE;
  try {
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value)) return DEFAULT_APPEARANCE_SCHEDULE;
    return {
      dayStart: isScheduleTime(value.dayStart)
        ? value.dayStart
        : DEFAULT_APPEARANCE_SCHEDULE.dayStart,
      nightStart: isScheduleTime(value.nightStart)
        ? value.nightStart
        : DEFAULT_APPEARANCE_SCHEDULE.nightStart,
    };
  } catch {
    return DEFAULT_APPEARANCE_SCHEDULE;
  }
}

function minutesOfDay(now: Date): number {
  return now.getHours() * 60 + now.getMinutes();
}

/** Day runs from dayStart up to nightStart, wrapping past midnight; equal times mean always day. */
export function scheduledAppearanceAt(now: Date, schedule: AppearanceSchedule): ThemeAppearance {
  const day = scheduleMinutes(schedule.dayStart);
  const night = scheduleMinutes(schedule.nightStart);
  if (day === night) return "light";
  const minute = minutesOfDay(now);
  const isDay = day < night ? minute >= day && minute < night : minute >= day || minute < night;
  return isDay ? "light" : "dark";
}

/** Milliseconds from `now` until the next day or night start, at least 1. */
export function msUntilNextScheduleBoundary(now: Date, schedule: AppearanceSchedule): number {
  const minute = minutesOfDay(now);
  const elapsedInMinute = now.getSeconds() * 1000 + now.getMilliseconds();
  const untilBoundary = [schedule.dayStart, schedule.nightStart].map((time) => {
    const delta = (scheduleMinutes(time) - minute + MINUTES_PER_DAY) % MINUTES_PER_DAY;
    return (delta === 0 ? MINUTES_PER_DAY : delta) * 60_000 - elapsedInMinute;
  });
  return Math.max(1, Math.min(...untilBoundary));
}

/** The theme preference a standard (unthemed) selection stores for an appearance mode. */
export function standardThemeForMode(mode: ThemePreferenceMode): ThemePreference {
  return mode === "light" || mode === "dark" ? mode : "system";
}
