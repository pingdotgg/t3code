import { graphemeBounds } from "./graphemes.ts";
import { parse, type ParseError } from "jsonc-parser";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  createVividThemeColors,
  getStandardThemeColors,
  readableThemeColorOn,
  localizedError,
  mixThemeRgbColors,
  THEME_BLACK_FOREGROUND,
  THEME_WHITE_FOREGROUND,
  themeColorToHex,
  themeRgbToHexColor,
} from "./themeColors.ts";
import {
  getThemeModes,
  isReservedThemeId,
  parseThemeFile,
  renameTheme,
  themeIdFromName,
  THEME_FILE_VERSION,
} from "./themeFile.ts";
import type {
  ThemeAppearance,
  ThemeColorRole,
  ThemeDefinition,
  ThemeSyntax,
} from "./themePalettes.ts";

type VsCodeRgba = { r: number; g: number; b: number; a: number };
type VsCodeRgb = { r: number; g: number; b: number };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeGamma(value: number): number {
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function encodeGamma(value: number): number {
  const clamped = Math.max(0, Math.min(1, value));
  return clamped <= 0.0031308 ? clamped * 12.92 : 1.055 * clamped ** (1 / 2.4) - 0.055;
}

function parseColorFunction(value: string): VsCodeRgba | null {
  const match = /^color\(\s*(display-p3|srgb)\s+([^)]+)\)$/i.exec(value);
  if (!match) return null;
  const [space, body] = [match[1]!.toLowerCase(), match[2]!];
  const [channelPart, alphaPart] = body.split("/");
  const channels = channelPart!
    .trim()
    .split(/\s+/)
    .map((part) => (part.endsWith("%") ? Number.parseFloat(part) / 100 : Number.parseFloat(part)));
  if (channels.length !== 3 || channels.some((channel) => !Number.isFinite(channel))) return null;
  const alphaRaw = alphaPart?.trim();
  const alpha =
    alphaRaw === undefined
      ? 1
      : alphaRaw.endsWith("%")
        ? Number.parseFloat(alphaRaw) / 100
        : Number.parseFloat(alphaRaw);
  if (!Number.isFinite(alpha)) return null;

  const [red, green, blue] = channels as [number, number, number];
  if (space === "srgb") {
    return { r: red * 255, g: green * 255, b: blue * 255, a: Math.max(0, Math.min(1, alpha)) };
  }
  const [linearRed, linearGreen, linearBlue] = [red, green, blue].map(decodeGamma) as [
    number,
    number,
    number,
  ];
  const srgb = [
    1.2249401762805 * linearRed - 0.2249401762805 * linearGreen,
    -0.042056961239 * linearRed + 1.042056961239 * linearGreen,
    -0.0196375547643 * linearRed - 0.0786360655012 * linearGreen + 1.0982736202656 * linearBlue,
  ].map((channel) => encodeGamma(channel) * 255) as [number, number, number];
  return { r: srgb[0], g: srgb[1], b: srgb[2], a: Math.max(0, Math.min(1, alpha)) };
}

function parseVsCodeColor(value: unknown): VsCodeRgba | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.startsWith("color(")) return parseColorFunction(trimmed);
  const hex = trimmed.replace(/^#/, "");
  if (!/^(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(hex)) return null;
  const expand = (part: string) =>
    part.length === 1 ? Number.parseInt(part + part, 16) : Number.parseInt(part, 16);
  if (hex.length <= 4) {
    return {
      r: expand(hex[0]!),
      g: expand(hex[1]!),
      b: expand(hex[2]!),
      a: hex.length === 4 ? expand(hex[3]!) / 255 : 1,
    };
  }
  return {
    r: Number.parseInt(hex.slice(0, 2), 16),
    g: Number.parseInt(hex.slice(2, 4), 16),
    b: Number.parseInt(hex.slice(4, 6), 16),
    a: hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) / 255 : 1,
  };
}

function toHex(color: VsCodeRgb): string {
  const channel = (value: number) =>
    Math.max(0, Math.min(255, Math.round(value)))
      .toString(16)
      .padStart(2, "0");
  return `#${channel(color.r)}${channel(color.g)}${channel(color.b)}`;
}

// Composite VS Code translucent overlays onto their surfaces; our roles are opaque.
function flattenOver(color: VsCodeRgba, base: VsCodeRgb): string {
  if (color.a >= 1) return toHex(color);
  return toHex({
    r: color.r * color.a + base.r * (1 - color.a),
    g: color.g * color.a + base.g * (1 - color.a),
    b: color.b * color.a + base.b * (1 - color.a),
  });
}

function relativeLuminance(color: VsCodeRgb): number {
  const channel = (value: number) => {
    const ratio = value / 255;
    return ratio <= 0.03928 ? ratio / 12.92 : ((ratio + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b);
}

function contrastRatio(first: VsCodeRgb, second: VsCodeRgb): number {
  const a = relativeLuminance(first);
  const b = relativeLuminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function hexToRgb(value: string): VsCodeRgb {
  return parseVsCodeColor(themeColorToHex(value) ?? value) ?? { r: 0, g: 0, b: 0, a: 1 };
}

// Highlights token types and the TextMate scopes that stand for them, tried in order.
// An unmatched subtype such as `keyword.import` inherits its parent's style.
const SYNTAX_SCOPES: ReadonlyArray<readonly [string, ...string[]]> = [
  ["comment", "comment"],
  ["string", "string.quoted"],
  ["string.escape", "constant.character.escape"],
  ["string.regex", "string.regexp"],
  ["number", "constant.numeric"],
  ["boolean", "constant.language.boolean", "constant.language"],
  ["constant", "variable.other.constant", "constant"],
  ["keyword", "keyword.control", "keyword", "storage"],
  ["keyword.declaration", "storage.type", "storage"],
  ["keyword.import", "keyword.control.import"],
  ["operator", "keyword.operator"],
  ["function", "entity.name.function", "support.function"],
  ["type", "entity.name.type", "entity.name.class", "support.type"],
  ["variable", "variable.other.readwrite", "variable"],
  ["variable.parameter", "variable.parameter"],
  ["variable.special", "variable.language"],
  ["property", "variable.other.property", "support.type.property-name"],
  ["selector.class", "entity.other.attribute-name.class.css"],
  ["selector.id", "entity.other.attribute-name.id.css"],
  ["selector.pseudo", "entity.other.attribute-name.pseudo-class.css"],
  ["punctuation", "punctuation"],
  ["tag", "entity.name.tag"],
  ["attribute", "entity.other.attribute-name"],
  ["namespace", "entity.name.namespace"],
  ["title", "markup.heading"],
  ["emphasis", "markup.italic"],
  ["emphasis.strong", "markup.bold"],
  ["link_uri", "markup.underline.link"],
  ["text.literal", "markup.inline.raw"],
  ["diff.plus", "markup.inserted.diff"],
  ["diff.minus", "markup.deleted.diff"],
];

// The key of a JSON object nested `depth` objects deep; themes may color each depth differently.
const jsonKeyScope = (depth: number) =>
  `source.json ${Array.from({ length: depth }, () => "meta.structure.dictionary.json").join(
    " meta.structure.dictionary.value.json ",
  )} string.json support.type.property-name.json`;
const JSON_KEY_DEPTHS = [2, 3, 4, 5, 6, 7, 8];
const JSON5_KEY_SCOPE = "source.json5 meta.structure.dictionary.json5 string.quoted.json5";

// Token types Highlights gives to several grammar positions. The first scope decides the style;
// the rest are the positions, as TextMate scope paths, so that descendant selectors and a
// parent's own style apply as they do in VS Code. The style is dropped when a position that
// already has its VS Code style by inheritance would lose it.
const SHARED_SYNTAX_SCOPES: ReadonlyArray<readonly [string, string, ...string[]]> = [
  ["property.json_key", jsonKeyScope(1), ...JSON_KEY_DEPTHS.map(jsonKeyScope), JSON5_KEY_SCOPE],
  [
    "constant.builtin",
    "constant.language.json",
    "source.json meta.structure.dictionary.json meta.structure.dictionary.value.json constant.language.json",
    "source.ts constant.language.null.ts",
    "source.python constant.language.python",
    "source.java constant.language.java",
    "source.css meta.property-list.css meta.property-value.css support.constant.property-value.css",
    "source.css meta.property-list.css meta.property-value.css support.constant.color.w3c-standard-color-name.css",
  ],
  [
    "tag.component.jsx",
    "source.tsx meta.tag.tsx entity.name.tag.tsx support.class.component.tsx",
    "source.js.jsx meta.tag.js.jsx entity.name.tag.js.jsx support.class.component.js.jsx",
  ],
];

function parseTokenColors(
  tokenColors: unknown,
  canvas: VsCodeRgb,
  foreground: string | null,
): ThemeSyntax | undefined {
  if (!Array.isArray(tokenColors)) return undefined;
  const rules = tokenColors.flatMap((rule) => {
    if (!isRecord(rule) || !isRecord(rule.settings)) return [];
    const scopes: unknown[] =
      typeof rule.scope === "string" ? rule.scope.split(",") : [rule.scope].flat();
    // Exclusion and child selectors never match; a descendant selector needs the token's parents.
    const selectors = scopes.flatMap((scope) => {
      if (typeof scope !== "string") return [];
      const path = scope.trim().split(/\s+/);
      return path.every((part) => /^\w[\w.-]*$/.test(part)) ? [path] : [];
    });
    return [{ selectors, settings: rule.settings }];
  });
  const covers = (selector: string, scope: string) =>
    scope === selector || scope.startsWith(`${selector}.`);
  const outranks = (rank: ReadonlyArray<number>, best: ReadonlyArray<number>) => {
    const at = rank.findIndex((part, index) => part !== best[index]);
    return at === -1 ? rank.length >= best.length : rank[at]! > (best[at] ?? 0);
  };
  // TextMate precedence: an inner scope overrides its parents. For one scope the selector with the
  // most segments wins, then the one with longer or more parent scopes, then the later rule.
  const lookup = (scopePath: string, key: "foreground" | "fontStyle") => {
    const path = scopePath.split(" ");
    for (let end = path.length - 1; end >= 0; end -= 1) {
      let value: unknown;
      let best: ReadonlyArray<number> = [];
      for (const { selectors, settings } of rules) {
        if (settings[key] === undefined) continue;
        for (const selector of selectors) {
          const [own, ...parents] = [...selector].reverse();
          if (!covers(own!, path[end]!)) continue;
          let at = end;
          const nested = parents.every((parent) => {
            at = path.slice(0, at).findLastIndex((scope) => covers(parent, scope));
            return at !== -1;
          });
          const rank = [own!.split(".").length, ...parents.map((parent) => parent.length)];
          if (!nested || !outranks(rank, best)) continue;
          best = rank;
          value = settings[key];
        }
      }
      if (value !== undefined) return value;
    }
    return undefined;
  };
  const styleOf = (scope: string): ThemeSyntax[string] => {
    const color = parseVsCodeColor(lookup(scope, "foreground"));
    const fontStyle = lookup(scope, "fontStyle");
    const fontStyles = typeof fontStyle === "string" ? fontStyle.split(/\s+/) : [];
    return {
      ...(color ? { color: flattenOver(color, canvas) } : {}),
      ...(fontStyle === "" ? { font_style: "normal" as const, font_weight: 400 as const } : {}),
      ...(fontStyles.includes("italic") ? { font_style: "italic" as const } : {}),
      ...(fontStyles.includes("bold") ? { font_weight: 700 as const } : {}),
    };
  };
  const syntax: Record<string, ThemeSyntax[string]> = {};
  for (const [tokenType, ...scopes] of SYNTAX_SCOPES) {
    for (const scope of scopes) {
      const style = styleOf(scope);
      if (Object.keys(style).length === 0) continue;
      syntax[tokenType] = style;
      break;
    }
  }
  const look = (style: ThemeSyntax[string] | undefined) =>
    [style?.color ?? foreground, style?.font_style === "italic", style?.font_weight === 700].join();
  for (const [tokenType, scope, ...positions] of SHARED_SYNTAX_SCOPES) {
    const style = styleOf(scope);
    if (Object.keys(style).length === 0) continue;
    let parent = tokenType;
    do parent = parent.slice(0, Math.max(0, parent.lastIndexOf(".")));
    while (parent && !syntax[parent]);
    const inherited = look(syntax[parent]);
    const harmed = positions.some((position) => {
      const right = look(styleOf(position));
      return right === inherited && right !== look(style);
    });
    if (!harmed) syntax[tokenType] = style;
  }
  if (Object.keys(syntax).length === 0) return undefined;
  // Unscoped code takes the editor's text color, as it does in VS Code.
  return foreground ? { ...syntax, foreground: { color: foreground } } : syntax;
}

export function isVsCodeThemeFile(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.version === THEME_FILE_VERSION) return false;
  const hasWorkbenchColors =
    isRecord(value.colors) && Object.keys(value.colors).some((key) => key.includes("."));
  return hasWorkbenchColors || Array.isArray(value.tokenColors);
}

export function parseThemeImport(source: string, resolve: M = mSource): ThemeDefinition {
  const errors: ParseError[] = [];
  const value: unknown = parse(source, errors, { allowTrailingComma: true });
  if (errors.length > 0) throw localizedError(resolve, msg("That theme file is not valid JSON."));
  return isVsCodeThemeFile(value)
    ? parseVsCodeThemeFile(value, resolve)
    : parseThemeFile(JSON.parse(source), resolve);
}

function resolveAppearance(value: Record<string, unknown>, canvas: VsCodeRgb): ThemeAppearance {
  const type = typeof value.type === "string" ? value.type.toLowerCase() : null;
  if (type === "light" || type === "hc-light") return "light";
  if (type === "dark" || type === "hc-black") return "dark";
  return relativeLuminance(canvas) < 0.179 ? "dark" : "light";
}

export function humanizeThemeName(raw: string): string {
  const trimmed = raw.trim();
  if (/\s/.test(trimmed) || !/[-_.]/.test(trimmed)) return trimmed;
  return trimmed
    .split(/[-_.]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

// Empty when the first cluster alone is too long, so callers fall back to another name.
export function truncateThemeName(value: string): string {
  if (value.length <= 48) return value;
  return value.slice(0, graphemeBounds(value, 48).start);
}

function resolveName(value: Record<string, unknown>, resolve: M): string {
  for (const candidate of [value.displayName, value.name]) {
    if (typeof candidate !== "string") continue;
    const truncated = truncateThemeName(humanizeThemeName(candidate));
    if (truncated.length > 0) return truncated;
  }
  return resolve(msg("VS Code theme"));
}

export function parseVsCodeThemeFile(value: unknown, resolve: M = mSource): ThemeDefinition {
  if (!isRecord(value))
    throw localizedError(resolve, msg("Theme files must contain a JSON object."));
  const colors = isRecord(value.colors) ? value.colors : {};

  const pick = (...keys: ReadonlyArray<string>): VsCodeRgba | null => {
    for (const key of keys) {
      const parsed = parseVsCodeColor(colors[key]);
      if (parsed) return parsed;
    }
    return null;
  };
  const solidOver = (base: VsCodeRgb, ...keys: ReadonlyArray<string>): string | null => {
    const parsed = pick(...keys);
    return parsed ? flattenOver(parsed, base) : null;
  };

  const canvasColor = pick("editor.background", "editorPane.background");
  if (!canvasColor) {
    throw localizedError(
      resolve,
      msg(
        'That VS Code theme has no "editor.background" color, so there is nothing to build a palette from.',
      ),
    );
  }
  const canvas = { r: canvasColor.r, g: canvasColor.g, b: canvasColor.b };
  const appearance = resolveAppearance(value, canvas);

  const canvasHex = toHex(canvas);
  const raisedSurfaceCandidateHex = solidOver(
    canvas,
    "editorWidget.background",
    "dropdown.background",
  );

  const standsApart = (first: string, second: string) =>
    contrastRatio(hexToRgb(first), hexToRgb(second)) >= 1.1;

  let accentColor: VsCodeRgba | null = null;
  let accentHex: string | null = null;
  for (const key of [
    "focusBorder",
    "button.background",
    "textLink.foreground",
    "activityBarBadge.background",
    "progressBar.background",
    "badge.background",
  ]) {
    const candidate = parseVsCodeColor(colors[key]);
    if (!candidate) continue;
    const candidateHex = flattenOver(candidate, canvas);
    if (
      !standsApart(candidateHex, canvasHex) ||
      (raisedSurfaceCandidateHex !== null && !standsApart(candidateHex, raisedSurfaceCandidateHex))
    )
      continue;
    accentColor = candidate;
    accentHex = candidateHex;
    break;
  }
  if (!accentColor || !accentHex) {
    const standardAccentHex = themeColorToHex(getStandardThemeColors(appearance).accent)!;
    accentHex =
      [standardAccentHex, "#ffffff", "#000000"].find(
        (candidate) =>
          standsApart(candidate, canvasHex) &&
          (raisedSurfaceCandidateHex === null || standsApart(candidate, raisedSurfaceCandidateHex)),
      ) ?? standardAccentHex;
    accentColor = parseVsCodeColor(accentHex)!;
  }

  const mutedAccentHex = flattenOver(
    { r: accentColor.r, g: accentColor.g, b: accentColor.b, a: 0.2 },
    canvas,
  );
  const derived = createVividThemeColors(appearance, canvasHex, mutedAccentHex);
  const sidebarHex =
    solidOver(canvas, "sideBar.background", "activityBar.background") ?? derived.sidebar;
  const sidebar = hexToRgb(sidebarHex);
  const terminalHex =
    solidOver(canvas, "terminal.background", "panel.background") ?? derived.terminalBackground;
  const terminal = hexToRgb(terminalHex);

  const readableOn = (
    surface: string,
    fallback: string,
    ...keys: ReadonlyArray<string>
  ): string => {
    const surfaceRgb = hexToRgb(surface);
    const isReadable = (candidate: string) => contrastRatio(hexToRgb(candidate), surfaceRgb) >= 4.5;
    const specified = solidOver(surfaceRgb, ...keys);
    if (specified && isReadable(specified)) return specified;
    if (isReadable(fallback)) return fallback;
    return relativeLuminance(surfaceRgb) < 0.179 ? "#ffffff" : "#000000";
  };
  // Status colors also fill controls such as destructive buttons, which carry
  // white text, so a dim one is lightened along its hue rather than replaced
  // by readableOn's black or white. One hidden in the canvas has no hue to
  // keep, so the derived color stands in.
  const readableStatusColor = (fallback: string, ...keys: ReadonlyArray<string>): string => {
    const specified = solidOver(canvas, ...keys);
    const base = specified && standsApart(specified, canvasHex) ? specified : fallback;
    return readableThemeColorOn(base, canvasHex, 4.5);
  };

  const surfaceRaisedHex = raisedSurfaceCandidateHex ?? derived.surfaceRaised;
  // Checked tracks use messageAction; resolve it before the unchecked input role.
  const buttonHex = solidOver(canvas, "button.background");
  const actionHex =
    buttonHex && standsApart(buttonHex, canvasHex) && standsApart(buttonHex, surfaceRaisedHex)
      ? buttonHex
      : accentHex;
  const inputCandidates = [
    derived.input,
    derived.surfaceRaised,
    getStandardThemeColors(appearance).input,
    "#000000",
    "#ffffff",
    "#808080",
  ];
  let inputHex =
    inputCandidates.find(
      (candidate) => standsApart(candidate, canvasHex) && standsApart(candidate, actionHex),
    ) ?? "#808080";
  for (const key of ["input.background", "input.border"]) {
    const candidate = solidOver(canvas, key);
    if (candidate && standsApart(candidate, canvasHex) && standsApart(candidate, actionHex)) {
      inputHex = candidate;
      break;
    }
  }
  const searchMatchBackground =
    solidOver(canvas, "editor.findMatchHighlightBackground") ?? derived.searchMatchBackground;
  const searchMatchActiveBackground =
    solidOver(canvas, "editor.findMatchBackground") ?? derived.searchMatchActiveBackground;

  const overrides: Partial<Record<ThemeColorRole, string>> = {
    canvas: canvasHex,
    text: readableOn(canvasHex, derived.text, "editor.foreground", "foreground"),
    textMuted: readableOn(
      canvasHex,
      derived.textMuted,
      "descriptionForeground",
      "disabledForeground",
    ),
    surface: solidOver(canvas, "editorWidget.background") ?? derived.surface,
    surfaceRaised: surfaceRaisedHex,
    surfaceOverlay:
      solidOver(canvas, "menu.background", "quickInput.background", "dropdown.background") ??
      derived.surfaceOverlay,
    border:
      solidOver(canvas, "panel.border", "editorGroup.border", "contrastBorder") ?? derived.border,
    input: inputHex,
    placeholder: readableOn(surfaceRaisedHex, derived.placeholder, "input.placeholderForeground"),
    error: readableStatusColor(derived.error, "editorError.foreground", "errorForeground"),
    warning: readableStatusColor(derived.warning, "editorWarning.foreground"),
    accentSurface:
      solidOver(canvas, "list.activeSelectionBackground", "list.hoverBackground") ??
      derived.accentSurface,
    codeBackground: solidOver(canvas, "textCodeBlock.background") ?? derived.codeBackground,
    searchMatchBackground,
    searchMatchForeground: readableOn(
      searchMatchBackground,
      derived.searchMatchForeground,
      "editor.findMatchHighlightForeground",
      "editor.foreground",
      "foreground",
    ),
    searchMatchActiveBackground,
    searchMatchActiveForeground: readableOn(
      searchMatchActiveBackground,
      derived.searchMatchActiveForeground,
      "editor.findMatchForeground",
      "editor.foreground",
      "foreground",
    ),
    sidebar: sidebarHex,
    sidebarForeground: readableOn(sidebarHex, derived.sidebarForeground, "sideBar.foreground"),
    sidebarBorder: solidOver(sidebar, "sideBar.border") ?? derived.sidebarBorder,
    sidebarRowHover: solidOver(sidebar, "list.hoverBackground") ?? derived.sidebarRowHover,
    sidebarRowActive:
      solidOver(sidebar, "list.inactiveSelectionBackground", "list.hoverBackground") ??
      derived.sidebarRowActive,
    sidebarRowSelected:
      solidOver(sidebar, "list.activeSelectionBackground") ?? derived.sidebarRowSelected,
    terminalBackground: terminalHex,
    terminalForeground: readableOn(terminalHex, derived.terminalForeground, "terminal.foreground"),
    terminalCursor:
      solidOver(terminal, "terminalCursor.foreground", "editorCursor.foreground") ??
      derived.terminalCursor,
    terminalSelection:
      solidOver(terminal, "terminal.selectionBackground", "editor.selectionBackground") ??
      derived.terminalSelection,
    terminalScrollbar:
      solidOver(terminal, "scrollbarSlider.background") ?? derived.terminalScrollbar,
  };
  overrides.accent = accentHex;
  overrides.focus = accentHex;
  overrides.messageAction = actionHex;
  const actionForeground = readableOn(
    actionHex,
    derived.messageActionForeground,
    "button.foreground",
  );
  overrides.messageActionForeground = actionForeground;
  const actionRgb = hexToRgb(actionHex);
  const actionForegroundRgb = hexToRgb(actionForeground);
  const isReadableHover = (candidate: string) =>
    contrastRatio(actionForegroundRgb, hexToRgb(candidate)) >= 4.5;
  const buttonHoverHex =
    actionHex === buttonHex ? solidOver(canvas, "button.hoverBackground") : null;
  // Shading away from the label only adds contrast. The other direction is for
  // a black or white button, which has no room left to move away.
  const hoverShades =
    relativeLuminance(actionForegroundRgb) > relativeLuminance(actionRgb)
      ? [THEME_BLACK_FOREGROUND, THEME_WHITE_FOREGROUND]
      : [THEME_WHITE_FOREGROUND, THEME_BLACK_FOREGROUND];
  overrides.messageActionHover =
    buttonHoverHex &&
    standsApart(buttonHoverHex, canvasHex) &&
    standsApart(buttonHoverHex, surfaceRaisedHex) &&
    isReadableHover(buttonHoverHex)
      ? buttonHoverHex
      : (hoverShades
          .map((shade) => themeRgbToHexColor(mixThemeRgbColors(actionRgb, shade, 0.12)))
          .find((candidate) => candidate !== actionHex && isReadableHover(candidate)) ?? actionHex);
  overrides.accentForeground = readableOn(accentHex, derived.accentForeground, "button.foreground");

  const name = resolveName(value, resolve);
  const generatedId = themeIdFromName(name);
  const syntax = parseTokenColors(
    value.tokenColors,
    canvas,
    solidOver(canvas, "editor.foreground", "foreground"),
  );
  return parseThemeFile(
    {
      version: THEME_FILE_VERSION,
      ...(isReservedThemeId(generatedId) ? { id: `${generatedId}-vscode` } : {}),
      name,
      appearance,
      colors: { ...derived, ...overrides },
      ...(syntax ? { syntax: { [appearance]: syntax } } : {}),
    },
    resolve,
  );
}

export function pairVsCodeThemes(
  themes: ReadonlyArray<ThemeDefinition>,
  options?: {
    pairedId?: (light: ThemeDefinition, dark: ThemeDefinition) => string;
  },
): ReadonlyArray<ThemeDefinition> {
  const stripAppearance = (label: string) => {
    const stripped = label.replace(/\b(?:light|dark)\b/gi, " ");
    if (stripped === label) return label;
    return stripped
      .replace(/\(\s*\)|\[\s*\]/g, " ")
      .replace(/([([])\s+/g, "$1")
      .replace(/\s+([)\]])/g, "$1")
      .replace(/\s+/g, " ")
      .replace(/^[\s\-–—:/|·•]+|[\s\-–—:/|·•]+$/g, "");
  };

  type Entry = { theme: ThemeDefinition; order: number };
  const groups = new Map<string, Entry[]>();
  const result: Entry[] = [];
  themes.forEach((theme, order) => {
    const key = stripAppearance(theme.label);
    if (getThemeModes(theme).length !== 1 || key === theme.label || !/[\p{L}\p{N}]/u.test(key)) {
      result.push({ theme, order });
      return;
    }
    groups.set(key, [...(groups.get(key) ?? []), { theme, order }]);
  });

  // Exact spellings group first. Two leftover variants then share a group across letter case
  // only when no third leftover folds to the same name.
  const lone = new Map<string, string[]>();
  for (const [key, group] of groups) {
    if (group.length !== 1) continue;
    const folded = key.toLowerCase();
    lone.set(folded, [...(lone.get(folded) ?? []), key]);
  }
  for (const keys of lone.values()) {
    const [first, second] = keys;
    if (keys.length !== 2 || !first || !second) continue;
    groups.get(first)?.push(...(groups.get(second) ?? []));
    groups.delete(second);
  }

  for (const [key, group] of groups) {
    const light = group.find((entry) => entry.theme.appearance === "light")?.theme;
    const dark = group.find((entry) => entry.theme.appearance === "dark")?.theme;
    // A theme carries one stylesheet for both modes, so conflicting CSS stays as two themes.
    if (
      light &&
      dark &&
      group.length === 2 &&
      (!light.css || !dark.css || light.css === dark.css)
    ) {
      try {
        const generatedId = themeIdFromName(key);
        result.push({
          order: Math.min(...group.map((entry) => entry.order)),
          theme: parseThemeFile({
            version: THEME_FILE_VERSION,
            ...(options?.pairedId
              ? { id: options.pairedId(light, dark) }
              : isReservedThemeId(generatedId)
                ? { id: `${generatedId}-vscode` }
                : {}),
            name: key,
            appearance: "light",
            colors: light.colors,
            variants: { dark: dark.colors },
            css: light.css ?? dark.css,
            syntax: { ...light.syntax, ...dark.syntax },
          }),
        });
        continue;
      } catch {}
    }
    result.push(...group);
  }

  return result.sort((a, b) => a.order - b.order).map((entry) => entry.theme);
}

export function numberedThemeName(label: string, suffix: string): string {
  const suffixId = themeIdFromName(suffix);
  let end = label.length;
  while (end > 0) {
    const stem = label.slice(0, end).trimEnd();
    const name = `${stem}${suffix}`;
    const id = themeIdFromName(name);
    if (name.length <= 48 && id.split("-").at(-1) === suffixId && id !== themeIdFromName(stem)) {
      return name;
    }
    end = graphemeBounds(label, end - 1).start;
  }
  return suffix.trimStart();
}

export function resolveThemeLabelCollisions(
  entries: ReadonlyArray<{ theme: ThemeDefinition; sourceName?: string | undefined }>,
): ReadonlyArray<ThemeDefinition> {
  const rename = (theme: ThemeDefinition, name: string): ThemeDefinition | null => {
    try {
      return renameTheme(theme, truncateThemeName(name));
    } catch {
      return null;
    }
  };

  const counts = new Map<string, number>();
  for (const entry of entries) {
    counts.set(entry.theme.id, (counts.get(entry.theme.id) ?? 0) + 1);
  }
  const relabelled = entries.map(({ theme, sourceName }) => {
    if ((counts.get(theme.id) ?? 0) < 2) return theme;
    const stem = sourceName?.replace(/\.[^.]+$/, "");
    const fromFile = stem ? humanizeThemeName(stem) : null;
    const renamed =
      fromFile && fromFile.toLowerCase() !== theme.label.toLowerCase()
        ? rename(theme, fromFile)
        : null;
    return renamed ?? theme;
  });

  const inputIds = new Set(relabelled.map(({ id }) => id));
  const seen = new Set<string>();
  return relabelled.map((theme) => {
    if (!seen.has(theme.id)) {
      seen.add(theme.id);
      return theme;
    }
    for (let suffix = 2; suffix < 100; suffix += 1) {
      const candidate = rename(theme, numberedThemeName(theme.label, ` ${suffix}`));
      if (candidate && !inputIds.has(candidate.id) && !seen.has(candidate.id)) {
        seen.add(candidate.id);
        return candidate;
      }
    }
    return theme;
  });
}
