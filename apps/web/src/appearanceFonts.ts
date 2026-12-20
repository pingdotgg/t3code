import {
  DEFAULT_CODE_FONT_SIZE,
  DEFAULT_INTERFACE_FONT_SIZE,
  DEFAULT_PROMPT_FONT_SIZE,
  MAX_CODE_FONT_SIZE,
  MAX_INTERFACE_FONT_SIZE,
  MAX_PROMPT_FONT_SIZE,
  MIN_CODE_FONT_SIZE,
  MIN_INTERFACE_FONT_SIZE,
  MIN_PROMPT_FONT_SIZE,
} from "@t3tools/contracts";

export const DEFAULT_SANS_FONT_STACK =
  '"Geist", "Geist Variable", -apple-system, BlinkMacSystemFont, "Inter Variable", "Segoe UI", system-ui, sans-serif';

// Some engines map `ui-monospace` to a proportional font, so prefer concrete names.
export const DEFAULT_CODE_FONT_STACK =
  '"Geist Mono", "SF Mono", "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace';

export const TYPOGRAPHY_ADVANCED_STORAGE_KEY = "t3code:typography-advanced";

export function resolveTerminalFontPreference(input: {
  readonly advanced: boolean;
  readonly code: string;
  readonly terminal: string;
}): string {
  if (input.advanced) return input.terminal;
  return input.code;
}

export function resolveTerminalFontSizePreference(input: {
  readonly advanced: boolean;
  readonly code: number;
  readonly terminal: number;
}): number {
  if (input.advanced) return input.terminal;
  return input.code;
}

const CSS_RESERVED_FONT_KEYWORD_RE = /^(inherit|initial|unset|revert|revert-layer|default)$/i;
const QUOTED_FONT_FAMILY_RE = /^"(?:[^"\\\n\r\f]|\\[^\n\r\f])+"$|^'(?:[^'\\\n\r\f]|\\[^\n\r\f])+'$/;
const UNQUOTED_FONT_IDENT_RE = /^[a-zA-Z][a-zA-Z0-9-]*$/;

function quoteFontFamilyName(name: string): string {
  const bare = name.trim();
  if (bare.length === 0 || bare === '""' || bare === "''") return "";
  if (QUOTED_FONT_FAMILY_RE.test(bare)) return bare;
  if (UNQUOTED_FONT_IDENT_RE.test(bare) && !CSS_RESERVED_FONT_KEYWORD_RE.test(bare)) return bare;
  return `"${bare
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\n", "\\a ")
    .replaceAll("\r", "\\d ")
    .replaceAll("\f", "\\c ")}"`;
}

function parseCssFontFamilies(input: string): string[] {
  return input
    .split(",")
    .map(quoteFontFamilyName)
    .filter((name) => name.length > 0);
}

function cssFontFamilies(input: string): string | null {
  const families = parseCssFontFamilies(input);
  return families.length > 0 ? families.join(", ") : null;
}

export function appearanceFontStack(custom: string, defaultStack: string): string {
  const families = cssFontFamilies(custom);
  return families === null ? defaultStack : `${families}, ${defaultStack}`;
}

export interface AppearanceFontPreferences {
  readonly sans: string;
  readonly code: string;
  readonly composer: string;
  readonly sizeInterface: number;
  readonly sizePrompt: number;
  readonly sizeCode: number;
  readonly smoothing: boolean;
  readonly separate: boolean;
}

/** Interface size sets the root; prompt and code use pixels to avoid double scaling. */
export function applyAppearanceFontVariables(
  root: HTMLElement,
  preferences: AppearanceFontPreferences,
): void {
  const families: ReadonlyArray<readonly [variable: string, custom: string, fallback: string]> = [
    ["--font-sans", preferences.sans, DEFAULT_SANS_FONT_STACK],
    ["--font-mono", preferences.code, DEFAULT_CODE_FONT_STACK],
    ["--font-composer", preferences.separate ? preferences.composer : "", "var(--font-sans)"],
  ];
  for (const [variable, custom, fallback] of families) {
    const list = cssFontFamilies(custom);
    if (list === null) {
      root.style.removeProperty(variable);
    } else {
      root.style.setProperty(variable, `${list}, ${fallback}`);
    }
  }

  const markerWidth = probeWidth(
    appearanceFontStack(preferences.sans, DEFAULT_SANS_FONT_STACK),
    LIST_MARKER_PROBE_TEXT,
  );
  if (markerWidth === null) {
    root.style.removeProperty("--list-marker-sans");
  } else {
    root.style.setProperty("--list-marker-sans", `${(markerWidth / PROBE_FONT_SIZE).toFixed(3)}em`);
  }

  root.style.fontSize = `${clampInterfaceFontSize(preferences.sizeInterface)}px`;
  root.style.setProperty(
    "--font-size-prompt",
    preferences.separate ? `${clampPromptFontSize(preferences.sizePrompt)}px` : "var(--text-sm)",
  );
  const code = clampCodeFontSize(preferences.sizeCode);
  root.style.setProperty("--font-size-code", `${code}px`);
  root.style.setProperty("--diffs-font-size", `${code}px`);

  if (preferences.smoothing) {
    root.style.setProperty("-webkit-font-smoothing", "antialiased");
  } else {
    root.style.removeProperty("-webkit-font-smoothing");
  }
}

function clampFontSize(value: number, minimum: number, maximum: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.round(value)));
}

function clampInterfaceFontSize(value: number): number {
  return clampFontSize(
    value,
    MIN_INTERFACE_FONT_SIZE,
    MAX_INTERFACE_FONT_SIZE,
    DEFAULT_INTERFACE_FONT_SIZE,
  );
}

function clampPromptFontSize(value: number): number {
  return clampFontSize(value, MIN_PROMPT_FONT_SIZE, MAX_PROMPT_FONT_SIZE, DEFAULT_PROMPT_FONT_SIZE);
}

function clampCodeFontSize(value: number): number {
  return clampFontSize(value, MIN_CODE_FONT_SIZE, MAX_CODE_FONT_SIZE, DEFAULT_CODE_FONT_SIZE);
}

const FONT_PROBE_TEXT = "mmmmmmmmMMWli1O0@# fjord";
// The widest single-digit `ol` marker; CSS can't measure it to size the list gutter.
const LIST_MARKER_PROBE_TEXT = "0. ";
const PROBE_FONT_SIZE = 16;
const GENERIC_PROBE_FAMILIES = ["monospace", "serif", "sans-serif"] as const;
const GENERIC_KEYWORD_RE = /^(system-ui|sans-serif|serif|monospace|ui-monospace)$/i;
const CANVAS_GENERIC_KEYWORD_RE = /^(system-ui|sans-serif|serif|monospace)$/i;
const UI_MONOSPACE_RE = /^ui-monospace$/i;
let fontProbeContext: CanvasRenderingContext2D | null | undefined;

export function __resetFontProbeContextForTests(): void {
  fontProbeContext = undefined;
}

function getFontProbeContext(): CanvasRenderingContext2D | null {
  if (fontProbeContext === undefined) {
    fontProbeContext = document.createElement("canvas").getContext("2d");
  }
  return fontProbeContext;
}

function probeWidth(
  fontList: string,
  text = FONT_PROBE_TEXT,
  fallbackGeneric = "sans-serif",
): number | null {
  const context = getFontProbeContext();
  if (context === null) return null;
  context.font = `${PROBE_FONT_SIZE}px ${fallbackGeneric}`;
  context.font = `${PROBE_FONT_SIZE}px ${fontList}`;
  return context.measureText(text).width;
}

interface DomProbeSpec {
  readonly fontFamily: string;
  readonly text: string;
  readonly fontSize: number;
  readonly fontStyle?: "normal" | "italic";
  readonly fontWeight?: "400" | "700";
}

function measureDomProbeWidths(probes: readonly DomProbeSpec[]): number[] | null {
  try {
    const body = document.body;
    if (!body) return null;
    const container = document.createElement("div");
    container.style.cssText =
      "position:fixed;left:-9999px;top:0;visibility:hidden;pointer-events:none;white-space:pre;line-height:normal;letter-spacing:0;word-spacing:0;text-transform:none;font-style:normal;font-weight:400;font-stretch:normal;font-variant:normal;font-variant-ligatures:none;font-kerning:none;font-feature-settings:normal;font-variation-settings:normal;text-rendering:auto;direction:ltr;writing-mode:horizontal-tb;-webkit-text-size-adjust:none;text-size-adjust:none;contain:layout style;";
    const spans: HTMLSpanElement[] = [];
    for (const probe of probes) {
      const line = document.createElement("div");
      const span = document.createElement("span");
      span.style.fontFamily = probe.fontFamily;
      if (span.style.fontFamily.length === 0) return null;
      span.style.fontSize = `${probe.fontSize}px`;
      if (probe.fontStyle !== undefined) span.style.fontStyle = probe.fontStyle;
      if (probe.fontWeight !== undefined) span.style.fontWeight = probe.fontWeight;
      span.textContent = probe.text;
      line.appendChild(span);
      container.appendChild(line);
      spans.push(span);
    }
    body.appendChild(container);
    try {
      return spans.map((span) => span.getBoundingClientRect().width);
    } finally {
      container.remove();
    }
  } catch {
    return null;
  }
}

function widthsMatch(left: number, right: number): boolean {
  return Math.abs(left - right) < 0.01;
}

function isFontFamilyAvailableInCanvas(families: string): boolean {
  for (const generic of GENERIC_PROBE_FAMILIES) {
    const baseline = probeWidth(generic, FONT_PROBE_TEXT, generic);
    const candidate = probeWidth(`${families}, ${generic}`, FONT_PROBE_TEXT, generic);
    if (baseline === null || candidate === null) return false;
    if (candidate !== baseline) return true;
  }
  return false;
}

function areAnyFontFamiliesAvailableInDom(entries: readonly string[]): boolean {
  if (entries.length === 0) return false;
  const genericCount = GENERIC_PROBE_FAMILIES.length;
  const widths = measureDomProbeWidths([
    ...GENERIC_PROBE_FAMILIES.map((generic) => ({
      fontFamily: generic,
      text: FONT_PROBE_TEXT,
      fontSize: 100,
    })),
    ...entries.flatMap((entry) =>
      GENERIC_PROBE_FAMILIES.map((generic) => ({
        fontFamily: `${entry}, ${generic}`,
        text: FONT_PROBE_TEXT,
        fontSize: 100,
      })),
    ),
  ]);
  if (widths === null) return false;
  return entries.some((_, entryIndex) => {
    const offset = genericCount * (entryIndex + 1);
    return GENERIC_PROBE_FAMILIES.some((_, genericIndex) => {
      const baseline = widths[genericIndex];
      const candidate = widths[offset + genericIndex];
      return (
        baseline !== undefined &&
        candidate !== undefined &&
        baseline > 0 &&
        candidate > 0 &&
        !widthsMatch(baseline, candidate)
      );
    });
  });
}

function isFontFamilyAvailableInDom(families: string): boolean {
  return areAnyFontFamiliesAvailableInDom([families]);
}

/** Probes canvas metrics (with DOM fallback when canvas hides local fonts) because document.fonts.check() accepts uninstalled families. */
export function isFontFamilyAvailable(family: string): boolean {
  const families = cssFontFamilies(family);
  if (families === null) return false;
  if (GENERIC_KEYWORD_RE.test(families)) return true;
  try {
    return isFontFamilyAvailableInCanvas(families) || isFontFamilyAvailableInDom(families);
  } catch {
    return false;
  }
}

const MONOSPACE_PROBE_VARIANTS = [
  { canvas: "normal 400", style: "normal", weight: "400" },
  { canvas: "normal 700", style: "normal", weight: "700" },
  { canvas: "italic 400", style: "italic", weight: "400" },
  { canvas: "italic 700", style: "italic", weight: "700" },
] as const;
const MONOSPACE_PROBE_GLYPHS = ["i", "M", "W", "0", "@", "#", ".", " "] as const;
const MONOSPACE_ADVANCE_TOLERANCE = 0.01;
// DOM getBoundingClientRect() quantizes widths to 1/64px or 1/60px layout units.
const MONOSPACE_DOM_ADVANCE_TOLERANCE = 0.05;

function areFontAdvancesMonospace(
  advances: readonly number[],
  tolerance = MONOSPACE_ADVANCE_TOLERANCE,
): boolean {
  const reference = advances[0];
  if (
    reference === undefined ||
    reference <= 0 ||
    advances.some((advance) => !Number.isFinite(advance) || advance <= 0)
  ) {
    return true;
  }
  return advances.every((advance) => Math.abs(advance - reference) < tolerance);
}

function isMonospaceFamilyInDom(families: string): boolean | null {
  const fontFamily = `${families}, monospace`;
  const widths = measureDomProbeWidths(
    MONOSPACE_PROBE_VARIANTS.flatMap((variant) =>
      MONOSPACE_PROBE_GLYPHS.map((glyph) => ({
        fontFamily,
        text: glyph,
        fontSize: 32,
        fontStyle: variant.style,
        fontWeight: variant.weight,
      })),
    ),
  );
  if (widths === null) return null;
  const glyphCount = MONOSPACE_PROBE_GLYPHS.length;
  for (let index = 0; index < MONOSPACE_PROBE_VARIANTS.length; index += 1) {
    const advances = widths.slice(index * glyphCount, (index + 1) * glyphCount);
    if (!areFontAdvancesMonospace(advances, MONOSPACE_DOM_ADVANCE_TOLERANCE)) return false;
  }
  return true;
}

function needsDomMonospaceProbe(familyList: readonly string[]): boolean {
  const domCandidates: string[] = [];
  for (const entry of familyList) {
    if (UI_MONOSPACE_RE.test(entry)) return true;
    if (CANVAS_GENERIC_KEYWORD_RE.test(entry)) break;
    if (isFontFamilyAvailableInCanvas(entry)) break;
    domCandidates.push(entry);
  }
  if (domCandidates.length === 0) return false;
  return areAnyFontFamiliesAvailableInDom(domCandidates);
}

export function isMonospaceFamily(family: string): boolean {
  const familyList = parseCssFontFamilies(family);
  if (familyList.length === 0) return true;
  const families = familyList.join(", ");
  try {
    const context = getFontProbeContext();
    if (context === null || needsDomMonospaceProbe(familyList)) {
      const domResult = isMonospaceFamilyInDom(families);
      if (domResult !== null) return domResult;
      if (context === null) return true;
    }
    context.font = "32px monospace";
    for (const variant of MONOSPACE_PROBE_VARIANTS) {
      context.font = `${variant.canvas} 32px ${families}, monospace`;
      const advances = MONOSPACE_PROBE_GLYPHS.map((glyph) => context.measureText(glyph).width);
      if (!areFontAdvancesMonospace(advances)) return false;
    }
    return true;
  } catch {
    return true;
  }
}

const SANS_GENERIC_CANDIDATES = [
  "Segoe UI",
  "Roboto",
  "Noto Sans",
  "Ubuntu",
  "Cantarell",
  "DejaVu Sans",
  "Liberation Sans",
  "Helvetica Neue",
  "Arial",
] as const;
const MONO_GENERIC_CANDIDATES = [
  "Menlo",
  "Consolas",
  "Cascadia Mono",
  "DejaVu Sans Mono",
  "Ubuntu Mono",
  "Liberation Mono",
  "Noto Sans Mono",
  "Roboto Mono",
  "Monaco",
  "Courier New",
] as const;

const GENERIC_PROBE_TEXT = "RagIl10O@ fjord quiz";

// Canvas generic-family mappings can differ from CSS, so measure the DOM.
function resolveGenericFamilyLabel(generic: string): string | null {
  const lower = generic.toLowerCase();
  if (lower === "serif") return null;
  const monoLike = lower === "ui-monospace" || lower === "monospace";
  const candidates = monoLike ? MONO_GENERIC_CANDIDATES : SANS_GENERIC_CANDIDATES;
  const isApplePlatform = /mac|iphone|ipad|ipod/i.test(navigator.platform);
  const canvasMatched = candidates.map((candidate) => {
    try {
      return isFontFamilyAvailableInCanvas(`"${candidate}"`);
    } catch {
      return false;
    }
  });
  const genericCount = GENERIC_PROBE_FAMILIES.length;
  const availabilityStarts = new Map<string, number>();
  let probeCount = 1 + candidates.length + genericCount;
  for (let index = 0; index < candidates.length; index += 1) {
    if (canvasMatched[index] === true) continue;
    const candidate = candidates[index];
    if (candidate === undefined) continue;
    availabilityStarts.set(candidate, probeCount);
    probeCount += genericCount;
  }
  const appleProbeIndex = isApplePlatform ? probeCount : null;

  const widths = measureDomProbeWidths([
    { fontFamily: generic, text: GENERIC_PROBE_TEXT, fontSize: 100 },
    ...candidates.map((candidate) => ({
      fontFamily: `"${candidate}"`,
      text: GENERIC_PROBE_TEXT,
      fontSize: 100,
    })),
    ...GENERIC_PROBE_FAMILIES.map((genericFamily) => ({
      fontFamily: genericFamily,
      text: FONT_PROBE_TEXT,
      fontSize: 100,
    })),
    ...candidates.flatMap((candidate, index) =>
      canvasMatched[index] === true
        ? []
        : GENERIC_PROBE_FAMILIES.map((genericFamily) => ({
            fontFamily: `"${candidate}", ${genericFamily}`,
            text: FONT_PROBE_TEXT,
            fontSize: 100,
          })),
    ),
    ...(appleProbeIndex === null
      ? []
      : [{ fontFamily: "-apple-system", text: GENERIC_PROBE_TEXT, fontSize: 100 }]),
  ]);
  if (widths === null) return null;
  const genericWidth = widths[0];
  if (genericWidth === undefined || genericWidth <= 0) return null;

  const baselineStart = 1 + candidates.length;
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    const candidateWidth = widths[1 + index];
    if (candidate === undefined || candidateWidth === undefined) continue;
    if (canvasMatched[index] !== true) {
      const start = availabilityStarts.get(candidate);
      const available =
        start !== undefined &&
        GENERIC_PROBE_FAMILIES.some((_, genericIndex) => {
          const baseline = widths[baselineStart + genericIndex];
          const candidateProbe = widths[start + genericIndex];
          return (
            baseline !== undefined &&
            candidateProbe !== undefined &&
            baseline > 0 &&
            candidateProbe > 0 &&
            !widthsMatch(baseline, candidateProbe)
          );
        });
      if (!available) continue;
    }
    if (widthsMatch(genericWidth, candidateWidth)) return candidate;
  }

  // Unnameable Apple faces need -apple-system metrics to distinguish the UI face from SF Mono.
  if (appleProbeIndex !== null) {
    const systemWidth = widths[appleProbeIndex];
    if (systemWidth !== undefined && widthsMatch(genericWidth, systemWidth)) return "SF Pro";
    return monoLike ? "SF Mono" : "SF Pro";
  }
  return null;
}

// Synthetic Apple labels are not necessarily available as named CSS families.
export function displayFontFamily(family: string): string {
  const label = family
    .trim()
    .replace(/^(['"])(.*)\1$/, "$2")
    .trim()
    .toLowerCase();
  if (label === "sf pro") return appearanceFontStack(family, DEFAULT_SANS_FONT_STACK);
  if (label === "sf mono") return DEFAULT_CODE_FONT_STACK;
  return cssFontFamilies(family) ?? "";
}

export function resolveDefaultFamilyLabel(stack: string): string | null {
  for (const raw of stack.split(",")) {
    const family = raw.trim().replace(/^(['"])(.*)\1$/, "$2");
    if (family.length === 0) continue;
    if (
      /^(system-ui|sans-serif|serif|monospace|ui-monospace|-apple-system|BlinkMacSystemFont)$/i.test(
        family,
      )
    ) {
      const resolved = resolveGenericFamilyLabel(family);
      if (resolved !== null) return resolved;
      continue;
    }
    if (isFontFamilyAvailable(family)) return family;
  }
  return null;
}

export interface InstalledFontFamiliesResult {
  readonly families: readonly string[];
  readonly status: "granted" | "denied" | "unsupported";
}

let installedFamiliesCache: InstalledFontFamiliesResult | null = null;

/** Call from a user gesture; the first call prompts for local-fonts permission. */
export async function queryInstalledFontFamilies(): Promise<InstalledFontFamiliesResult> {
  if (installedFamiliesCache !== null) return installedFamiliesCache;
  const query = (
    window as Window & {
      queryLocalFonts?: () => Promise<ReadonlyArray<{ readonly family: string }>>;
    }
  ).queryLocalFonts;
  if (typeof query !== "function") {
    installedFamiliesCache = { families: [], status: "unsupported" };
    return installedFamiliesCache;
  }
  try {
    const fonts = await query.call(window);
    const families = [...new Set(fonts.map((font) => font.family))]
      // Dot-prefixed macOS UI faces often refuse to render in web content.
      .filter((family) => !family.startsWith("."))
      .sort((left, right) => left.localeCompare(right));
    // Denied access can return an empty list instead of throwing.
    if (families.length === 0) return { families: [], status: "denied" };
    installedFamiliesCache = { families, status: "granted" };
    return installedFamiliesCache;
  } catch {
    return { families: [], status: "denied" };
  }
}
