import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import {
  ClientSettingsSchema,
  type ClientSettings,
  MAX_CODE_FONT_SIZE,
  MAX_INTERFACE_FONT_SIZE,
  MAX_PROMPT_FONT_SIZE,
  MIN_CODE_FONT_SIZE,
  MIN_INTERFACE_FONT_SIZE,
  MIN_PROMPT_FONT_SIZE,
} from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

// Ported from apps/web/src/appearanceFonts.ts and appearanceContrast.ts: the CSS variables that
// appearance settings drive on the document root.

export const DEFAULT_SANS_FONT_STACK =
  '-apple-system, BlinkMacSystemFont, "Inter Variable", "Segoe UI", system-ui, sans-serif';
export const DEFAULT_CODE_FONT_STACK =
  '"SF Mono", "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace';

function quoteFontFamilyName(name: string): string {
  const bare = name.trim();
  if (bare.length === 0) return "";
  if (/^(['"]).*\1$/.test(bare)) return bare;
  if (/^[a-zA-Z][a-zA-Z0-9-]*$/.test(bare)) return bare;
  return `"${bare.replaceAll('"', "")}"`;
}

function cssFontFamilies(input: string): string | null {
  const families = input
    .split(",")
    .map(quoteFontFamilyName)
    .filter((name) => name.length > 0);
  return families.length > 0 ? families.join(", ") : null;
}

export function appearanceFontStack(custom: string, defaultStack: string): string {
  const families = cssFontFamilies(custom);
  return families === null ? defaultStack : `${families}, ${defaultStack}`;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** Writes the appearance variables apps/web sets, plus the body font the Effect UI stylesheet reads. */
export function applyCoreAppearance(settings: ClientSettings, typographyAdvanced: boolean): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const contrast = settings.appearanceContrast;
  root.style.setProperty("--appearance-contrast-base", `${Math.min(contrast, 100)}%`);
  root.style.setProperty("--appearance-contrast-boost", `${Math.max(contrast - 100, 0)}%`);
  root.style.setProperty(
    "--appearance-contrast-border-boost",
    `${Math.max(contrast - 100, 0) / 4}%`,
  );
  root.style.setProperty("--glass-opacity", `${settings.glassOpacity}%`);
  // Fully opaque glass shows nothing behind it, so it keeps no backdrop filter compositing.
  if (settings.glassOpacity === 100) {
    root.style.setProperty("--glass-blur", "0px");
    root.style.setProperty("--glass-backdrop-filter", "none");
  } else {
    root.style.removeProperty("--glass-blur");
    root.style.removeProperty("--glass-backdrop-filter");
  }
  root.style.setProperty("--panel-animation-duration", `${settings.panelAnimationDurationMs}ms`);

  const sans = appearanceFontStack(settings.fontFamilySans, DEFAULT_SANS_FONT_STACK);
  const mono = appearanceFontStack(settings.fontFamilyCode, DEFAULT_CODE_FONT_STACK);
  root.style.setProperty("--font-sans", sans);
  root.style.setProperty("--font-mono", mono);
  root.style.setProperty(
    "--font-composer",
    typographyAdvanced && settings.fontFamilyComposer.trim()
      ? appearanceFontStack(settings.fontFamilyComposer, sans)
      : sans,
  );
  if (document.body) document.body.style.fontFamily = sans;
  root.style.fontSize = `${clamp(settings.fontSizeInterface, MIN_INTERFACE_FONT_SIZE, MAX_INTERFACE_FONT_SIZE)}px`;
  root.style.setProperty(
    "--font-size-prompt",
    typographyAdvanced
      ? `${clamp(settings.fontSizePrompt, MIN_PROMPT_FONT_SIZE, MAX_PROMPT_FONT_SIZE)}px`
      : "0.875rem",
  );
  const code = clamp(settings.fontSizeCode, MIN_CODE_FONT_SIZE, MAX_CODE_FONT_SIZE);
  root.style.setProperty("--font-size-code", `${code}px`);
  root.style.setProperty("--diffs-font-size", `${code}px`);
  if (settings.fontSmoothing) root.style.setProperty("-webkit-font-smoothing", "antialiased");
  else root.style.removeProperty("-webkit-font-smoothing");
  root.dataset.diffColorScheme = settings.diffColorScheme;
  root.dataset.chatWidth = settings.chatWidth;
}

/** Keeps the document's appearance variables in step with the settings while the page is open. */
export const ApplyCoreAppearance = Mount.makeStream(
  "ApplyCoreAppearance",
  { args: { settings: ClientSettingsSchema, typographyAdvanced: Schema.Boolean } },
  (_node: HTMLElement, _args, changes) =>
    changes.pipe(
      Stream.mapEffect(({ settings, typographyAdvanced }) =>
        Effect.sync(() => applyCoreAppearance(settings, typographyAdvanced)),
      ),
      Stream.drain,
      Stream.map(() => Component.noop),
    ),
);

const FONT_PROBE_TEXT = "mmmmmmmmMMWli1O0@# fjord";
let fontProbeContext: CanvasRenderingContext2D | null | undefined;

function probeContext(): CanvasRenderingContext2D | null {
  if (fontProbeContext === undefined) {
    fontProbeContext =
      typeof document === "undefined" ? null : document.createElement("canvas").getContext("2d");
  }
  return fontProbeContext;
}

function probeWidth(fontList: string): number | null {
  const context = probeContext();
  if (context === null) return null;
  context.font = `16px ${fontList}`;
  return context.measureText(FONT_PROBE_TEXT).width;
}

/** Probes canvas metrics, as apps/web does, because document.fonts.check() accepts missing fonts. */
export function isFontFamilyAvailable(family: string): boolean {
  const families = cssFontFamilies(family);
  if (families === null) return false;
  if (/^(system-ui|sans-serif|serif|monospace|ui-monospace)$/i.test(families)) return true;
  for (const generic of ["monospace", "serif", "sans-serif"]) {
    const baseline = probeWidth(generic);
    const candidate = probeWidth(`${families}, ${generic}`);
    // Without a canvas there is nothing to measure, so the name is taken as given.
    if (baseline === null || candidate === null) return true;
    if (candidate !== baseline) return true;
  }
  return false;
}

/** Whether every probed glyph has the same advance, so code columns line up. */
export function isMonospaceFamily(family: string): boolean {
  const families = cssFontFamilies(family);
  const context = probeContext();
  if (families === null || context === null) return true;
  for (const variant of ["normal 400", "normal 700", "italic 400", "italic 700"]) {
    context.font = `${variant} 32px ${families}, monospace`;
    const advances = ["i", "M", "W", "0", "@", "#", ".", " "].map(
      (glyph) => context.measureText(glyph).width,
    );
    const reference = advances[0] ?? 0;
    if (reference <= 0) return true;
    if (advances.some((advance) => Math.abs(advance - reference) >= 0.01)) return false;
  }
  return true;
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
];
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
];

// Canvas generic-family mappings can differ from CSS, so measure the DOM.
function measureDomProbeWidth(fontFamily: string): number | null {
  const body = typeof document === "undefined" ? null : document.body;
  if (!body) return null;
  const span = document.createElement("span");
  span.style.cssText =
    "position:absolute;left:-9999px;top:0;visibility:hidden;white-space:pre;font-size:100px;";
  span.style.fontFamily = fontFamily;
  span.textContent = "RagIl10O@ fjord quiz";
  body.appendChild(span);
  const width = span.getBoundingClientRect().width;
  span.remove();
  return width > 0 ? width : null;
}

function resolveGenericFamilyLabel(generic: string): string | null {
  const lower = generic.toLowerCase();
  if (lower === "serif") return null;
  const monoLike = lower === "ui-monospace" || lower === "monospace";
  const genericWidth = measureDomProbeWidth(generic);
  if (genericWidth === null) return null;
  for (const candidate of monoLike ? MONO_GENERIC_CANDIDATES : SANS_GENERIC_CANDIDATES) {
    if (!isFontFamilyAvailable(candidate)) continue;
    const candidateWidth = measureDomProbeWidth(`"${candidate}"`);
    if (candidateWidth !== null && Math.abs(genericWidth - candidateWidth) < 0.01) {
      return candidate;
    }
  }
  // Unnameable Apple faces need -apple-system metrics to tell the UI face from SF Mono.
  if (/mac|iphone|ipad|ipod/i.test(navigator.platform)) {
    const systemWidth = measureDomProbeWidth("-apple-system");
    if (systemWidth !== null && Math.abs(genericWidth - systemWidth) < 0.01) return "SF Pro";
    return monoLike ? "SF Mono" : "SF Pro";
  }
  return null;
}

function resolveDefaultFamilyLabel(stack: string): string | null {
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

let cachedFontDefaultFamilies:
  | { readonly sans: string | null; readonly code: string | null }
  | undefined;

/** The installed fonts the default stacks resolve to, named as apps/web's font inputs show them. */
export function fontDefaultFamilies(): {
  readonly sans: string | null;
  readonly code: string | null;
} {
  if (cachedFontDefaultFamilies !== undefined) return cachedFontDefaultFamilies;
  const families = {
    sans: resolveDefaultFamilyLabel(DEFAULT_SANS_FONT_STACK),
    code: resolveDefaultFamilyLabel(DEFAULT_CODE_FONT_STACK),
  };
  // Measured before web fonts finish loading, the names may be wrong, so ask again later.
  if (typeof document !== "undefined" && document.fonts.status === "loaded") {
    cachedFontDefaultFamilies = families;
  }
  return families;
}
