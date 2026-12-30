import {
  T3_CODE_DARK_THEME_COLORS,
  T3_CODE_LIGHT_THEME_COLORS,
  type ThemeAppearance,
  type ThemeColors,
} from "./themePalettes.ts";
import { GENERIC_MIME_TYPES } from "./image.ts";
import {
  HOST_CONTEXT_CHANGED_METHOD,
  OPEN_LINK_METHOD,
  SIZE_CHANGED_METHOD,
  SHORTCUTS_METHOD,
  KEY_DOWN_METHOD,
  OPEN_IMAGE_METHOD,
  SELECTION_METHOD,
  THEME_FRAGMENT_KEY,
  CONTAIN_SCROLL_FRAGMENT_KEY,
  INERT_LINKS_FRAGMENT_KEY,
  FILE_PREVIEW_SCROLL_METHOD,
  FILE_PREVIEW_RESTORE_SCROLL_METHOD,
  FILE_PREVIEW_SCROLL_RESTORED_METHOD,
} from "./htmlRender/protocol.ts";
import {
  base as baseCss,
  bootstrap,
  escape,
  nativeOpenImage,
  selection,
  filePreviewScroll,
} from "./htmlRender/assets.generated.ts";
import { graphemeCutIndex } from "./String.ts";

export const HTML_RENDER_TOOL_NAME = "html_render";
export const HTML_RENDER_MIN_HEIGHT = 80;
export const HTML_RENDER_MAX_HEIGHT = 2000;
// A client fits the frame to the live page up to this height. It only stops a
// page that grows with its frame, since vh units are rejected at publish.
export const HTML_RENDER_MAX_FIT_HEIGHT = 20_000;
export const HTML_RENDER_MAX_TITLE_LENGTH = 200;

export interface HtmlRenderReference {
  readonly attachmentId: string;
  readonly title: string;
  readonly height: number;
  readonly heights?: ReadonlyArray<readonly [width: number, height: number]>;
}

export const HTML_RENDER_MEASURE_WIDTHS = [320, 375, 430, 520, 640, 728, 860, 1000, 1144] as const;

export const HTML_RENDER_COLUMN_WIDTH = 728;

const MAX_MEASURED_HEIGHTS = 24;

function readMeasuredHeights(value: unknown) {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_MEASURED_HEIGHTS) {
    return undefined;
  }
  const heights = value.flatMap((entry) =>
    Array.isArray(entry) &&
    entry.length === 2 &&
    Number.isInteger(entry[0]) &&
    entry[0] >= 1 &&
    entry[0] <= 10_000 &&
    typeof entry[1] === "number" &&
    Number.isFinite(entry[1])
      ? [[entry[0] as number, clampHtmlRenderFitHeight(Math.round(entry[1]))] as const]
      : [],
  );
  return heights.length === value.length
    ? [...heights].sort((left, right) => left[0] - right[0])
    : undefined;
}

export function readHtmlRenderReference(value: unknown): HtmlRenderReference | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { attachmentId, title, height, heights } = value as Record<string, unknown>;
  if (
    typeof attachmentId !== "string" ||
    attachmentId.length === 0 ||
    attachmentId.length > 256 ||
    typeof title !== "string" ||
    typeof height !== "number" ||
    !Number.isFinite(height)
  ) {
    return undefined;
  }
  const measured = readMeasuredHeights(heights);
  return {
    attachmentId,
    title: title.trim().slice(0, HTML_RENDER_MAX_TITLE_LENGTH) || "HTML",
    height: clampHtmlRenderHeight(height),
    ...(measured === undefined ? {} : { heights: measured }),
  };
}

export function htmlRenderReferencesEqual(left: HtmlRenderReference, right: HtmlRenderReference) {
  return (
    left.attachmentId === right.attachmentId &&
    left.title === right.title &&
    left.height === right.height &&
    (left.heights ?? []).length === (right.heights ?? []).length &&
    (left.heights ?? []).every(
      ([width, height], index) =>
        right.heights?.[index]?.[0] === width && right.heights[index][1] === height,
    )
  );
}

// Use the taller neighboring measurement because breakpoints can select either height.
function measuredHeight(heights: NonNullable<HtmlRenderReference["heights"]>, width: number) {
  const above = heights.findIndex(([measuredWidth]) => measuredWidth >= width);
  if (above === -1) return heights[heights.length - 1]![1];
  const low = heights[above]![0] === width ? above : Math.max(0, above - 1);
  return Math.max(heights[low]![1], heights[above]![1]);
}

/** Mobile frames scroll internally and retain the smaller height limit. */
export function htmlRenderFrameHeight(reference: HtmlRenderReference, width: number) {
  const heights = reference.heights;
  if (heights === undefined || heights.length === 0) {
    return clampHtmlRenderHeight(reference.height);
  }
  const cap =
    measuredHeight(heights, HTML_RENDER_COLUMN_WIDTH) > reference.height
      ? reference.height
      : HTML_RENDER_MAX_HEIGHT;
  return clampHtmlRenderHeight(Math.min(cap, measuredHeight(heights, width)));
}

export const clampHtmlRenderFitHeight = (contentHeight: number) =>
  Math.min(HTML_RENDER_MAX_FIT_HEIGHT, Math.max(HTML_RENDER_MIN_HEIGHT, Math.ceil(contentHeight)));

/** A fitted frame starts at the closest sampled width until the page reports its actual size. */
export function htmlRenderFitHeight(
  reference: HtmlRenderReference,
  width: number,
  contentHeight?: number,
) {
  if (contentHeight !== undefined) return clampHtmlRenderFitHeight(contentHeight);
  const heights = reference.heights;
  if (!heights?.length || width < heights[0]![0] || width > heights[heights.length - 1]![0]) {
    return htmlRenderFrameHeight(reference, width);
  }
  const nearest = heights.reduce((best, sample) =>
    Math.abs(sample[0] - width) < Math.abs(best[0] - width) ? sample : best,
  );
  return clampHtmlRenderFitHeight(nearest[1]);
}

export function htmlRenderFileName(title: string) {
  const name = title
    .replace(/[\\/:*?"<>|\p{Cc}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120)
    .replace(/\p{Surrogate}$/u, "")
    .trim();
  return `${name || "Page"}.html`;
}

export function clampHtmlRenderHeight(height: number): number {
  return Math.min(HTML_RENDER_MAX_HEIGHT, Math.max(HTML_RENDER_MIN_HEIGHT, Math.round(height)));
}

export interface HtmlRenderFonts {
  readonly sans: string;
  readonly mono: string;
}

export const HTML_RENDER_DEFAULT_FONTS: HtmlRenderFonts = {
  sans: '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif',
  // Concrete names only: some engines alias `ui-monospace` to the proportional UI font.
  mono: '"SF Mono", "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace',
};

/** Arial-metric substitutes keep measured wrapping close to client system fonts. */
export const HTML_RENDER_MEASURE_FONTS: HtmlRenderFonts = {
  sans: '"Liberation Sans", Arimo, Arial, Helvetica, sans-serif',
  mono: '"Liberation Mono", Cousine, Menlo, Consolas, monospace',
};

export interface HtmlRenderTheme {
  readonly appearance: ThemeAppearance;
  readonly variables: Readonly<Record<string, string>>;
}

const FIXED_COLORS = {
  light: {
    success: "#10b981",
    successForeground: "#047857",
    info: "#3b82f6",
    infoForeground: "#1d4ed8",
    chart: ["#0d9488", "#d97706", "#9333ea", "#e11d48", "#65a30d"],
  },
  dark: {
    success: "#10b981",
    successForeground: "#34d399",
    info: "#3b82f6",
    infoForeground: "#60a5fa",
    chart: ["#2dd4bf", "#fbbf24", "#c084fc", "#fb7185", "#a3e635"],
  },
} as const;

type Rgb = readonly [number, number, number];

function parseHexColor(color: string): Rgb | undefined {
  if (!/^#[0-9a-f]{6}$/iu.test(color)) return undefined;
  const channel = (offset: number) => Number.parseInt(color.slice(offset, offset + 2), 16);
  return [channel(1), channel(3), channel(5)];
}

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((value) => {
    const scaled = value / 255;
    return scaled <= 0.04045 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrastRatio(a: Rgb, b: Rgb): number {
  const [first, second] = [luminance(a), luminance(b)];
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

/** Moves `color` toward white or black until lines drawn with it reach WCAG's 3:1 on `background`. */
function graphicColorOn(color: string, background: string): string {
  const ink = parseHexColor(color);
  const paper = parseHexColor(background);
  if (ink === undefined || paper === undefined || contrastRatio(ink, paper) >= 3) return color;
  const target = contrastRatio([255, 255, 255], paper) >= contrastRatio([0, 0, 0], paper) ? 255 : 0;
  let mixed = ink;
  for (let step = 1; step <= 20 && contrastRatio(mixed, paper) < 3; step += 1) {
    const toward = (value: number) => Math.round(value + ((target - value) * step) / 20);
    mixed = [toward(ink[0]), toward(ink[1]), toward(ink[2])];
  }
  return `#${mixed.map((value) => value.toString(16).padStart(2, "0")).join("")}`;
}

/** Uses app tokens, except --accent is the brand color rather than a neutral hover surface. */
export function htmlRenderTheme(
  colors: ThemeColors,
  appearance: ThemeAppearance,
  fonts: HtmlRenderFonts = HTML_RENDER_DEFAULT_FONTS,
): HtmlRenderTheme {
  const fixed = FIXED_COLORS[appearance];
  const accent = graphicColorOn(colors.accent, colors.canvas);
  return {
    appearance,
    variables: {
      "--background": colors.canvas,
      "--foreground": colors.text,
      "--muted": colors.muted,
      "--muted-foreground": colors.mutedForeground,
      "--card": colors.surface,
      "--card-foreground": colors.text,
      "--popover": colors.surfaceOverlay,
      "--popover-foreground": colors.text,
      "--secondary": colors.secondary,
      "--secondary-foreground": colors.secondaryForeground,
      "--border": colors.border,
      "--input": colors.input,
      "--ring": colors.focus,
      "--primary": colors.messageAction,
      "--primary-foreground": colors.messageActionForeground,
      "--accent": accent,
      "--accent-foreground": colors.accentForeground,
      "--accent-surface": colors.accentSurface,
      "--accent-surface-foreground": colors.accentSurfaceForeground,
      "--destructive": colors.error,
      "--destructive-foreground": colors.errorForeground,
      "--destructive-surface": colors.errorSurface,
      "--warning": colors.warning,
      "--warning-foreground": colors.warningForeground,
      "--warning-surface": colors.warningSurface,
      "--success": fixed.success,
      "--success-foreground": fixed.successForeground,
      "--info": fixed.info,
      "--info-foreground": fixed.infoForeground,
      "--code-background": colors.codeBackground,
      "--code-foreground": colors.codeForeground,
      "--chart-1": accent,
      ...Object.fromEntries(fixed.chart.map((color, index) => [`--chart-${index + 2}`, color])),
      "--radius": "0.625rem",
      "--font-sans": fonts.sans,
      "--font-mono": fonts.mono,
    },
  };
}

export const HTML_RENDER_THEME_GUIDE = [
  "Use theme CSS variables on :root, not fixed colors:",
  "--background, --foreground, --muted, --card, --popover, --secondary, --border, --ring, --primary, --accent, --destructive, --warning, --success, --info, --code-background",
  "(most have a matching -foreground; accent, destructive, and warning also have -surface),",
  "--chart-1 to --chart-6, --radius, --font-sans, --font-mono.",
  "The base sheet sets background, text, and font.",
].join(" ");

export const HTML_RENDER_LAYOUT_GUIDE = [
  `Frame width is reply width (${HTML_RENDER_COLUMN_WIDTH}px desktop, ~360px phones), on the thread background.`,
  "Leave html, body, and the outer element with no background color, no outer card, border, banner title, or side padding. This wins over any rule that sets a page background.",
  "T3 adds an overridable 8px html gutter for selection rings and shadows. Use fluid widths; wrap wide tables in overflow-x:auto divs.",
  "A box that needs its own background gets 16px padding and var(--radius) corners. Give charts fixed pixel heights.",
  "Let content set height; vh or height:100% on html/body is rejected or loops.",
].join(" ");

export const HTML_RENDER_FULLSCREEN_PARAM = "t3-fullscreen";
/** On a guest link, asks for a page's phone copy. A page without one is sent itself. */
export const HTML_RENDER_PHONE_PARAM = "t3-phone";

// A smaller image saves less than a round trip on a slow line.
const MIN_EMBEDDED_IMAGE_LENGTH = 20_000;
const SCRIPT_OR_IMAGE_SRC =
  /<script\b|<img\b[^<>]{0,1000}?\ssrc\s*=\s*["'](?=data:image\/(?:png|jpe?g|webp);base64,)/gi;

/** Only `<img>` sources: a script or a style sheet may need the exact pixels of its images. */
function embeddedImageSpans(page: string) {
  const spans: Array<{ readonly start: number; readonly end: number }> = [];
  const tokens = new RegExp(SCRIPT_OR_IMAGE_SRC);
  const scriptEnd = /<\/script[\t\n\f\r />]/gi;
  for (let token = tokens.exec(page); token; token = tokens.exec(page)) {
    const start = tokens.lastIndex;
    if (/^<script/i.test(token[0])) {
      scriptEnd.lastIndex = start;
      if (scriptEnd.exec(page) === null) break;
      tokens.lastIndex = scriptEnd.lastIndex;
      continue;
    }
    // One regular expression over a whole image overflows the stack from about 4 MB.
    const notBase64 = /[^A-Za-z0-9+/=]/g;
    notBase64.lastIndex = page.indexOf(",", start) + 1;
    const end = notBase64.exec(page)?.index;
    if (end === undefined) break;
    tokens.lastIndex = end;
    if (page[end] === page[start - 1] && end - start >= MIN_EMBEDDED_IMAGE_LENGTH) {
      spans.push({ start, end });
    }
  }
  return spans;
}

/** The large images a page shows from inside itself, each one once. */
export const htmlRenderEmbeddedImages = (page: string): ReadonlyArray<string> => [
  ...new Set(embeddedImageSpans(page).map(({ start, end }) => page.slice(start, end))),
];

/** A page with other versions of its large images. */
export function replaceHtmlRenderImages(
  page: string,
  replacements: ReadonlyMap<string, string>,
): string {
  const parts: string[] = [];
  let cursor = 0;
  for (const { start, end } of embeddedImageSpans(page)) {
    const replacement = replacements.get(page.slice(start, end));
    if (replacement === undefined) continue;
    parts.push(page.slice(cursor, start), replacement);
    cursor = end;
  }
  return parts.join("") + page.slice(cursor);
}

// Wider frames show enough detail for the copy's compression to be visible.
const MAX_PHONE_FRAME_WIDTH = 480;

/** Whether an inline frame loads a page's phone copy. A frame not laid out yet has no width. */
export const isHtmlRenderPhoneWidth = (frameWidth: number) =>
  frameWidth > 0 && frameWidth <= MAX_PHONE_FRAME_WIDTH;

// Served with the fullscreen document so previously published pages get the bridge too.
export const HTML_RENDER_ESCAPE_SCRIPT = `<script>${escape}</script>`;

export function readHtmlRenderContentSize(data: unknown) {
  if (typeof data !== "object" || data === null) return undefined;
  const { jsonrpc, method, params } = data as Record<string, unknown>;
  if (jsonrpc !== "2.0" || method !== SIZE_CHANGED_METHOD) return undefined;
  if (typeof params !== "object" || params === null) return undefined;
  const { height, width } = params as Record<string, unknown>;
  if (typeof height !== "number" || !Number.isFinite(height) || height <= 0) return undefined;
  return {
    height,
    width:
      typeof width === "number" && Number.isSafeInteger(width) && width > 0 ? width : undefined,
  };
}

export function readHtmlRenderContentHeight(data: unknown) {
  return readHtmlRenderContentSize(data)?.height;
}

const GROWTH_PAUSE_MS = 300;

/**
 * Holds the frame of a page that chases its height: for good once it keeps changing direction, or
 * until it shrinks or changes width once it keeps growing. A chasing page is quiet while the frame
 * pauses and grows right after; the second pause is longer, so steady growth cannot match both.
 */
export function htmlRenderHeightFollower() {
  let previous: number | undefined;
  let previousWidth: number | undefined;
  let direction = 0;
  let flips: number[] = [];
  let flipHeld = false;
  let grows: number[] = [];
  let chases = 0;
  let resumedAt = -Infinity;
  let pause: ReturnType<typeof setTimeout> | undefined;
  return (reported: number, width: number, apply: (height: number) => void) => {
    const now = performance.now();
    const paused = pause !== undefined;
    clearTimeout(pause);
    pause = undefined;
    if (flipHeld) return apply(previous!);
    // Changes count as the frame shows them, so a page past the fit cap is never held.
    const height = clampHtmlRenderFitHeight(reported);
    const shown = previous ?? height;
    const next = Math.sign(height - shown);
    const resized = width !== previousWidth;
    previousWidth = width;
    if (next !== 0 && next === -direction) {
      flips = [...flips.filter((at) => now - at < 1000), now];
      flipHeld = flips.length >= 4;
    }
    if (next !== 0) direction = next;
    if (flipHeld) {
      previous = Math.max(height, shown);
      return apply(previous);
    }
    if (resized || next < 0 || paused) {
      grows = [];
      chases = 0;
    } else if (next > 0) {
      if (chases === 2) return apply(shown);
      grows = [...grows.filter((at) => now - at < 2000), now];
      chases = now - resumedAt <= GROWTH_PAUSE_MS ? chases + 1 : 0;
      if (chases > 0 || grows.length >= 8) {
        if (chases < 2) {
          // oxlint-disable-next-line effecttsgo/global-timers -- runs in the browser, outside Effect
          pause = setTimeout(
            () => {
              pause = undefined;
              grows = [];
              resumedAt = performance.now();
              previous = height;
              apply(height);
            },
            GROWTH_PAUSE_MS * (chases + 1),
          );
        }
        return apply(shown);
      }
    }
    previous = height;
    apply(height);
  };
}

export function readHtmlRenderLinkRequest(data: unknown):
  | {
      readonly id: string | number;
      readonly url: string;
      readonly metaKey: boolean;
      readonly ctrlKey: boolean;
    }
  | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { jsonrpc, id, method, params } = data as Record<string, unknown>;
  if (jsonrpc !== "2.0" || method !== OPEN_LINK_METHOD) return undefined;
  if (typeof id !== "string" && typeof id !== "number") return undefined;
  if (typeof params !== "object" || params === null) return undefined;
  const { url, metaKey, ctrlKey } = params as Record<string, unknown>;
  return typeof url === "string" && /^https?:\/\//i.test(url)
    ? { id, url, metaKey: metaKey === true, ctrlKey: ctrlKey === true }
    : undefined;
}

interface HtmlRenderImage {
  readonly src: string;
  readonly name: string;
}

function isHtmlRenderImageSource(src: string): boolean {
  if (/^https?:\/\//i.test(src)) return true;
  if (!/^data:/i.test(src)) return false;
  const end = src.search(/[;,]/);
  if (end < 0) return false;
  // Browsers sniff the bytes of untyped or generic data URLs, so the page renders them.
  const mimeType = src.slice(5, end).trim().toLowerCase();
  return mimeType.startsWith("image/") || mimeType === "" || GENERIC_MIME_TYPES.has(mimeType);
}

function readHtmlRenderImage(src: unknown, name: unknown): HtmlRenderImage | undefined {
  if (typeof src !== "string" || !isHtmlRenderImageSource(src)) return undefined;
  const trimmed = typeof name === "string" ? name.trim() : "";
  // The page sends any alt text; never end the label inside a grapheme cluster.
  const characters = Array.from(trimmed);
  let end = 0;
  for (let units = 0; end < characters.length; end++) {
    units += characters[end]!.length;
    if (units > HTML_RENDER_MAX_TITLE_LENGTH) break;
  }
  const label = characters.slice(0, graphemeCutIndex(characters, end)).join("");
  return { src, name: label || "Image" };
}

/**
 * Published local images arrive as `data:image/` URLs. `images` and `index` carry the
 * page's other images; a page bootstrapped by an older server sends only `src` and `name`.
 */
export function readHtmlRenderImageRequest(
  data: unknown,
): { readonly images: ReadonlyArray<HtmlRenderImage>; readonly index: number } | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { jsonrpc, method, params } = data as Record<string, unknown>;
  if (jsonrpc !== "2.0" || method !== OPEN_IMAGE_METHOD) return undefined;
  if (typeof params !== "object" || params === null) return undefined;
  const { src, name, images, index } = params as Record<string, unknown>;
  const clicked = readHtmlRenderImage(src, name);
  if (clicked === undefined) return undefined;
  const gallery: HtmlRenderImage[] = [];
  let at = -1;
  if (Array.isArray(images)) {
    images.forEach((entry: unknown, position) => {
      if (typeof entry !== "object" || entry === null) return;
      const image = readHtmlRenderImage(
        (entry as Record<string, unknown>).src,
        (entry as Record<string, unknown>).name,
      );
      if (image === undefined) return;
      if (position === index) at = gallery.length;
      gallery.push(image);
    });
  }
  return at >= 0 && gallery[at]?.src === clicked.src
    ? { images: gallery, index: at }
    : { images: [clicked], index: 0 };
}

export function readHtmlRenderKeyDown(data: unknown):
  | {
      readonly key: string;
      readonly code: string;
      readonly metaKey: boolean;
      readonly ctrlKey: boolean;
      readonly shiftKey: boolean;
      readonly altKey: boolean;
      readonly repeat: boolean;
    }
  | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { jsonrpc, method, params } = data as Record<string, unknown>;
  if (jsonrpc !== "2.0" || method !== KEY_DOWN_METHOD) return undefined;
  if (typeof params !== "object" || params === null) return undefined;
  const { key, code, metaKey, ctrlKey, shiftKey, altKey, repeat } = params as Record<
    string,
    unknown
  >;
  if (typeof key !== "string" || typeof code !== "string") return undefined;
  return {
    key,
    code,
    metaKey: metaKey === true,
    ctrlKey: ctrlKey === true,
    shiftKey: shiftKey === true,
    altKey: altKey === true,
    repeat: repeat === true,
  };
}

export interface HtmlRenderShortcut {
  readonly key: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
}

export function htmlRenderShortcutsMessage(
  shortcuts: ReadonlyArray<HtmlRenderShortcut>,
  blocked: ReadonlyArray<HtmlRenderShortcut>,
) {
  return { jsonrpc: "2.0", method: SHORTCUTS_METHOD, params: { shortcuts, blocked } } as const;
}

export function htmlRenderResult(id: string | number) {
  return { jsonrpc: "2.0", id, result: {} } as const;
}

export function htmlRenderThemeFragment(theme: HtmlRenderTheme): string {
  return `#${THEME_FRAGMENT_KEY}=${encodeURIComponent(JSON.stringify(theme))}`;
}

/** Appended after the theme fragment for a frame whose page must not scroll the host. */
export const HTML_RENDER_CONTAIN_SCROLL_FRAGMENT = `&${CONTAIN_SCROLL_FRAGMENT_KEY}`;

/** For a frame whose sandbox cannot open links such as `mailto:`; clicking one does nothing. */
export const HTML_RENDER_INERT_LINKS_FRAGMENT = `&${INERT_LINKS_FRAGMENT_KEY}`;

export function htmlRenderThemeMessage(theme: HtmlRenderTheme) {
  return {
    jsonrpc: "2.0",
    method: HOST_CONTEXT_CHANGED_METHOD,
    params: { theme: theme.appearance, styles: { variables: theme.variables } },
  } as const;
}

function rootRule(theme: HtmlRenderTheme): string {
  const declarations = Object.entries(theme.variables)
    .map(([name, value]) => `${name}:${value};`)
    .join("");
  return `:root{color-scheme:${theme.appearance};${declarations}}`;
}

/**
 * A native WebView loads the render as its top page, where the bootstrap's frame bridge stays off.
 * Inject this there and read its messages with `readHtmlRenderImageRequest`.
 */
export const HTML_RENDER_NATIVE_OPEN_IMAGE_SCRIPT = `${nativeOpenImage}true;`;

// The tag patterns below stop at the next `<` outside a quoted value, so matching stays linear in
// the length of the document.
function hasViewportMeta(markup: string): boolean {
  for (const [, attrs = ""] of markup.matchAll(/<meta(?=[\s/])((?:[^"'<>]|"[^"]*"|'[^']*')*)>/gi)) {
    for (const [, attrName, doubleQuoted, singleQuoted, unquoted] of attrs.matchAll(
      /([^\s"'/<=>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g,
    )) {
      if (attrName?.toLowerCase() === "name") {
        const value = doubleQuoted ?? singleQuoted ?? unquoted;
        if (value?.toLowerCase() === "viewport") return true;
        break;
      }
    }
  }
  return false;
}

function bootstrapMarkup(markup: string): string {
  const dark = htmlRenderTheme(T3_CODE_DARK_THEME_COLORS, "dark");
  const light = htmlRenderTheme(T3_CODE_LIGHT_THEME_COLORS, "light");
  const defaultCss = `${rootRule(dark)}@media (prefers-color-scheme: light){${rootRule(light)}}`;
  return [
    /<meta\s[^<>]*charset/i.test(markup.slice(0, 4096)) ? "" : '<meta charset="utf-8">',
    hasViewportMeta(markup)
      ? ""
      : '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<style id="t3-theme">${defaultCss}</style>`,
    `<style>${baseCss}</style>`,
    `<script>${bootstrap}</script>`,
  ].join("");
}

// Blank inert content without shifting offsets so it cannot receive the bootstrap.
const blankNonMarkup = (html: string) => {
  const scan = html.replace(
    /<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript)\b[\s\S]*?(?:<\/\1\s*>|$)|<plaintext\b[\s\S]*$/gi,
    (match) => " ".repeat(match.length),
  );
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let at = 0;
  for (const match of scan.matchAll(/<(\/?)template(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?\/?>/gi)) {
    if (!match[1]) {
      if (depth++ === 0) start = match.index;
    } else if (depth > 0 && --depth === 0) {
      const end = match.index + match[0].length;
      parts.push(scan.slice(at, start), " ".repeat(end - start));
      at = end;
    }
  }
  if (depth > 0) {
    parts.push(scan.slice(at, start), " ".repeat(scan.length - start));
    at = scan.length;
  }
  parts.push(scan.slice(at));
  return parts.join("");
};

export function injectHtmlRenderBootstrap(html: string): string {
  const scan = blankNonMarkup(html);
  const markup = bootstrapMarkup(scan);
  const headOpen = /<head(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?>/i.exec(scan);
  if (headOpen) {
    const at = headOpen.index + headOpen[0].length;
    return html.slice(0, at) + markup + html.slice(at);
  }
  const htmlOpen = /<html(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?>/i.exec(scan);
  if (htmlOpen) {
    const at = htmlOpen.index + htmlOpen[0].length;
    return `${html.slice(0, at)}<head>${markup}</head>${html.slice(at)}`;
  }
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  if (doctype) {
    const at = doctype[0].length;
    return `${html.slice(0, at)}<head>${markup}</head>${html.slice(at)}`;
  }
  return `<!doctype html><head>${markup}</head>${html}`;
}

export interface FilePreviewScroll {
  readonly x: number;
  readonly y: number;
}

/**
 * Appended after a served workspace page so it lands at the end of the body without changing
 * the doctype. A preview frame is an opaque origin, so only the page can report and restore its
 * scroll position across the reload that follows each workspace change.
 */
export const FILE_PREVIEW_SCROLL_SCRIPT = `<script>${filePreviewScroll}</script>`;

export function readFilePreviewScroll(data: unknown): FilePreviewScroll | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { jsonrpc, method, params } = data as Record<string, unknown>;
  if (jsonrpc !== "2.0" || method !== FILE_PREVIEW_SCROLL_METHOD) return undefined;
  if (typeof params !== "object" || params === null) return undefined;
  const { x, y } = params as Record<string, unknown>;
  return typeof x === "number" && Number.isFinite(x) && typeof y === "number" && Number.isFinite(y)
    ? { x, y }
    : undefined;
}

export function isFilePreviewScrollRestored(data: unknown): boolean {
  return (
    typeof data === "object" &&
    data !== null &&
    (data as Record<string, unknown>).jsonrpc === "2.0" &&
    (data as Record<string, unknown>).method === FILE_PREVIEW_SCROLL_RESTORED_METHOD
  );
}

export function filePreviewRestoreScrollMessage(scroll: FilePreviewScroll) {
  return {
    jsonrpc: "2.0",
    method: FILE_PREVIEW_RESTORE_SCROLL_METHOD,
    params: { x: scroll.x, y: scroll.y },
  } as const;
}

export const HTML_RENDER_SELECTION_PARAM = "t3-selection";
export const HTML_RENDER_SELECTION_SCRIPT = `<script>${selection}</script>`;
export const HTML_RENDER_NATIVE_SELECTION_SCRIPT = `${selection}true;`;

export function readHtmlRenderSelection(data: unknown) {
  if (typeof data !== "object" || data === null) return undefined;
  const { jsonrpc, method, params } = data as Record<string, unknown>;
  if (jsonrpc !== "2.0" || method !== SELECTION_METHOD) return undefined;
  if (typeof params !== "object" || params === null) return undefined;
  const { text, left, right, top, bottom } = params as Record<string, unknown>;
  if (
    typeof text !== "string" ||
    text.length > 8001 ||
    typeof left !== "number" ||
    !Number.isFinite(left) ||
    typeof top !== "number" ||
    !Number.isFinite(top) ||
    typeof bottom !== "number" ||
    !Number.isFinite(bottom)
  )
    return undefined;
  if (!text.trim()) return null;
  return {
    text,
    left,
    // Older servers inject a script that does not report it.
    right: typeof right === "number" && Number.isFinite(right) ? right : undefined,
    top,
    bottom,
  };
}

/** Whether a selection message was sent because the page scrolled, not because it lost focus. */
export function isHtmlRenderSelectionScrolled(data: unknown): boolean {
  return (
    readHtmlRenderSelection(data) === null &&
    (data as { params: Record<string, unknown> }).params.scrolled === true
  );
}
