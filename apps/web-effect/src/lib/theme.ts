import {
  APP_THEME_VARIABLES,
  BUILT_IN_THEMES,
  type ThemeAppearance,
  type ThemeColorRole,
  type ThemeColors,
  type ThemeDefinition,
} from "@t3tools/shared/themePalettes";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { STANDARD_CONTEXT_CHIP_VARIABLES } from "./standardContextChips.ts";
import { storedJson } from "./storage.ts";
import { setAppliedThemeSyntax } from "./syntaxTheme.ts";

// Moved to storage.ts; re-exported for existing imports.
export {
  loadStoredPreferences,
  saveStoredPreferences,
  type StoredAppPreferences,
} from "./storage.ts";

export const ThemePaletteId = Schema.Literals([
  "default",
  "t3-chat",
  "grove",
  "ocean",
  "ember",
  "iris",
]);
export type ThemePaletteId = typeof ThemePaletteId.Type;

/** What the user picked: a fixed appearance, or follow the OS (`prefers-color-scheme`). */
export const ThemeMode = Schema.Literals(["system", "dark", "light"]);
export type ThemeMode = typeof ThemeMode.Type;

export interface ThemePaletteOption {
  readonly id: ThemePaletteId;
  readonly label: string;
}

export const THEME_PALETTE_OPTIONS: ReadonlyArray<ThemePaletteOption> = [
  { id: "default", label: "T3 Code" },
  ...BUILT_IN_THEMES.map((theme) => ({
    id: theme.id as ThemePaletteId,
    label: theme.label,
  })),
];

type ContextChips = typeof import("./contextChips.ts");

// Solving chip colours for a theme needs culori, which loads only for non-standard themes. The
// last solved set is kept per theme so a reload paints it with everything else.
const storedChipVariables = storedJson(
  "t3code.effect.contextChipVariables",
  Schema.Struct({
    key: Schema.String,
    variables: Schema.Record(Schema.String, Schema.String),
  }),
);
// What the last paint wrote on the root, which index.html's boot script writes again before the
// first paint, as apps/web's inline theme script does.
export const PAINTED_THEME_STORAGE_KEY = "t3code.effect.paintedTheme";
const storedPaintedTheme = storedJson(
  PAINTED_THEME_STORAGE_KEY,
  Schema.Struct({
    appearance: Schema.Literals(["light", "dark"]),
    themeId: Schema.NullOr(Schema.String),
    followsSystem: Schema.Boolean,
    variables: Schema.Record(Schema.String, Schema.String),
  }),
);
let contextChips: ContextChips | null = null;
let applyRequests = 0;
let lastPaintedSignature: string | null = null;
let lastPaintedFollowsSystem: boolean | null = null;

const loadContextChips = (): Promise<ContextChips> =>
  contextChips !== null
    ? Promise.resolve(contextChips)
    : import("./contextChips.ts").then((module) => (contextChips = module));

/** The chip colours for a non-standard theme, when they can be had without loading culori. */
function chipVariablesFor(colors: ThemeColors): Readonly<Record<string, string>> | null {
  const key = JSON.stringify(colors);
  if (contextChips !== null) {
    const variables = contextChips.contextChipVariables(colors);
    const storedKey = storedChipVariables.read().pipe(
      Option.map((stored) => stored.key),
      Option.getOrNull,
    );
    if (storedKey !== key) {
      storedChipVariables.write({ key, variables: { ...variables } });
    }
    return variables;
  }
  return storedChipVariables.read().pipe(
    Option.filter((stored) => stored.key === key),
    Option.map((stored) => stored.variables),
    Option.getOrNull,
  );
}

/**
 * apps/web's `applyThemePalette`, written in one synchronous step so no frame shows part of a
 * theme. `themeId: null` is the standard theme. A non-standard theme whose chip colours need
 * culori paints nothing until it loads; the promise settles once the theme is painted.
 */
export function applyT3ThemeColors(
  colors: ThemeColors,
  appearance: ThemeAppearance,
  themeId: string | null = "custom",
  syntax?: ThemeDefinition["syntax"],
  options?: {
    /** At startup the page paints now, and a theme's first chip colours follow when solved. */
    readonly immediate?: boolean;
    /** The appearance follows the system's, so the boot script checks it before replaying. */
    readonly followsSystem?: boolean;
  },
): Promise<void> | void {
  if (typeof document === "undefined") return;
  const request = ++applyRequests;
  const chips =
    themeId === null ? STANDARD_CONTEXT_CHIP_VARIABLES[appearance] : chipVariablesFor(colors);
  const follows = options?.followsSystem === true;
  if (chips !== null) return paintTheme(colors, appearance, themeId, syntax, chips, follows);
  if (options?.immediate === true) paintTheme(colors, appearance, themeId, syntax, {}, follows);
  return loadContextChips().then(() => {
    if (request !== applyRequests) return;
    paintTheme(colors, appearance, themeId, syntax, chipVariablesFor(colors) ?? {}, follows);
  });
}

const opaqueColor = (value: string): string | null => {
  const color = value.trim();
  const lower = color.toLowerCase();
  return color === "" || lower === "transparent" || lower === "rgba(0, 0, 0, 0)" ? null : color;
};

/**
 * apps/web's syncBrowserChromeTheme: the page and the browser's toolbar (`theme-color`) take
 * the app's chrome colour, so overscroll and the mobile address bar match the theme.
 */
function syncBrowserChrome(): void {
  const root = document.documentElement;
  // Measure the theme's own colour, not the one this wrote last time.
  root.style.removeProperty("background-color");
  document.body.style.removeProperty("background-color");
  const color =
    (root.dataset.themeId === undefined
      ? null
      : opaqueColor(getComputedStyle(root).getPropertyValue("--app-chrome-background"))) ??
    opaqueColor(getComputedStyle(document.body).backgroundColor);
  if (color === null) return;
  root.style.backgroundColor = color;
  document.body.style.backgroundColor = color;
  const metas = document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]');
  if (metas.length === 0) {
    const meta = document.createElement("meta");
    meta.name = "theme-color";
    meta.content = color;
    document.head.append(meta);
  }
  for (const meta of metas) meta.content = color;
}

function paintTheme(
  colors: ThemeColors,
  appearance: ThemeAppearance,
  themeId: string | null,
  syntax: ThemeDefinition["syntax"],
  chips: Readonly<Record<string, string>>,
  followsSystem: boolean,
): void {
  const root = document.documentElement;
  const variables: Record<string, string> = {};
  if (themeId !== null) {
    for (const [role, variable] of Object.entries(APP_THEME_VARIABLES) as Array<
      [ThemeColorRole, string]
    >) {
      const value = colors[role];
      if (value !== undefined) variables[variable] = value;
    }
  }
  for (const [variable, value] of Object.entries(chips)) {
    variables[variable] = value;
  }
  const signature = JSON.stringify({ appearance, themeId, syntax: syntax ?? null, variables });
  const rootMatches =
    root.classList.contains(appearance) &&
    (root.dataset.themeId ?? null) === themeId &&
    root.style.colorScheme === appearance;
  // Startup paints before mount and again once settings arrive; skip redundant full-document recalcs.
  if (lastPaintedSignature === signature && rootMatches) {
    if (lastPaintedFollowsSystem !== followsSystem) {
      lastPaintedFollowsSystem = followsSystem;
      storedPaintedTheme.write({ appearance, themeId, followsSystem, variables });
    }
    return;
  }
  lastPaintedSignature = signature;
  lastPaintedFollowsSystem = followsSystem;

  // apps/web's applyTheme: a switch repaints at once instead of animating every transition.
  root.classList.add("no-transitions");
  root.classList.toggle("dark", appearance === "dark");
  root.classList.toggle("light", appearance === "light");
  root.style.colorScheme = appearance;
  // Only some themes set the message chip colour; the standard table and the solver say when.
  root.style.removeProperty("--context-chip-message");
  root.style.removeProperty("--context-chip-invalid");
  if (themeId === null) {
    delete root.dataset.themeId;
    for (const variable of Object.values(APP_THEME_VARIABLES)) root.style.removeProperty(variable);
  } else {
    root.dataset.themeId = themeId;
    for (const [role, variable] of Object.entries(APP_THEME_VARIABLES) as Array<
      [ThemeColorRole, string]
    >) {
      const value = colors[role];
      if (value === undefined) root.style.removeProperty(variable);
      else root.style.setProperty(variable, value);
    }
  }
  for (const [variable, value] of Object.entries(chips)) {
    root.style.setProperty(variable, value);
  }
  syncBrowserChrome();
  void root.offsetHeight;
  requestAnimationFrame(() => root.classList.remove("no-transitions"));
  storedPaintedTheme.write({ appearance, themeId, followsSystem, variables });
  // Last: code blocks redraw synchronously for the new syntax colours, against the painted root.
  setAppliedThemeSyntax(syntax);
}
