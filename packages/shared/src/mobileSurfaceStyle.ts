import type { SurfaceStyle } from "@t3tools/contracts/settings";
import { msg, type Msg } from "gt-i18n";
import {
  flattenThemeColor,
  themeColorWithAlpha,
  themeColorWithContrast,
  type MobileThemeVariables,
} from "./mobileTheme.ts";

export const MOBILE_SURFACE_STYLE_LABELS: Readonly<Record<SurfaceStyle, string | Msg>> = {
  "gradient-rim": msg({ context: "surface style" })`Standard`,
  flat: msg({ context: "surface style" })`Flat`,
  "soft-gradient": msg({ context: "surface style" })`Soft`,
  "aqua-gloss-full": msg({ context: "surface style" })`Gloss`,
  "aqua-blue": msg({ context: "surface style" })`Accent gloss`,
  "gradient-rim-everywhere": msg({ context: "surface style" })`Outline`,
};
export const MOBILE_SURFACE_STYLE_LABEL = msg({ context: "surface style picker" })`Style`;

// Matches web's --radius-row-card (10px) and table cell padding (0.5rem 0.75rem).
export const MOBILE_TABLE_LAYOUT = {
  borderRadius: 10,
  cellPaddingHorizontal: 12,
  cellPaddingVertical: 8,
};

export interface SurfaceShadowToken {
  readonly color: string;
  readonly opacity: number;
  readonly offsetY: number;
  readonly radius: number;
  readonly elevation: number;
  readonly cssColor: string;
}

export interface SurfaceTokens {
  readonly backgroundColor: string;
  readonly borderColor: string;
  readonly borderTopColor: string;
  readonly fillColors: ReadonlyArray<string>;
  readonly fillLocations?: ReadonlyArray<number>;
  readonly rimColors: readonly [string, string] | null;
  readonly topHighlightColor: string | null;
  readonly shadow: SurfaceShadowToken | null;
}

export interface ComposerPillTokens {
  readonly surface: SurfaceTokens;
  readonly foregroundColor: string;
  readonly iconColor: string;
  readonly mutedForegroundColor: string;
  readonly stopColor: string;
  readonly activeSlotBackground: string;
}

export type MobileSurfaceStyleTokens = Readonly<{
  card: SurfaceTokens;
  composer: SurfaceTokens;
  bubble: SurfaceTokens;
  tableSurface: SurfaceTokens;
  codeBlockSurface: SurfaceTokens;
  pill: ComposerPillTokens;
  shadowOpacity: number;
  primaryFill?: string;
  selectionFill?: string;
  table: Readonly<{
    fill: string;
    headerFill: string;
    headerOverlay: string;
    border: string;
    hairline: string;
    columnRules: boolean;
    headerBold: boolean;
  }>;
}>;

export function formatLinearGradientCss(
  colors: ReadonlyArray<string>,
  locations?: ReadonlyArray<number>,
): string | undefined {
  if (colors.length < 2) return undefined;
  const stops = colors.map((color, index) => {
    const location = locations?.[index];
    return location === undefined ? color : `${color} ${Math.round(location * 1000) / 10}%`;
  });
  return `linear-gradient(180deg, ${stops.join(", ")})`;
}

export type MarkdownTableSegment =
  | { readonly kind: "markdown"; readonly text: string; readonly line: number }
  | { readonly kind: "table"; readonly text: string; readonly line: number };

const FENCE_OPEN = /^[ ]{0,3}(`{3,}|~{3,})/;
const TABLE_DELIMITER = /^[ ]{0,3}\|?[ \t]*:?-{1,}:?[ \t]*(?:\|[ \t]*:?-{1,}:?[ \t]*)*\|?[ \t]*$/;
const TABLE_BLOCK_BREAK =
  /^[ ]{0,3}(?:#{1,6}(?:[ \t]|$)|>|(?:[*+-]|[0-9]{1,9}[.)])[ \t]|(?:[*_-][ \t]*){3,}$)/;
const REFERENCE_DEF = /^[ ]{0,3}\[[^\]]+\]:[ \t]*\S/;

function countTableColumns(line: string): number {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);
  let cells = 1;
  let inCode = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === "\\" && !inCode) {
      i += 1;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      continue;
    }
    if (ch === "|" && !inCode) cells += 1;
  }
  return cells;
}

function hasUnescapedPipe(line: string): boolean {
  let inCode = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === "\\" && !inCode) {
      i += 1;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      continue;
    }
    if (ch === "|" && !inCode) return true;
  }
  return false;
}

function closingFenceMatches(line: string, fence: string): boolean {
  const match = FENCE_OPEN.exec(line);
  if (!match) return false;
  const marker = match[1]!;
  if (marker[0] !== fence[0] || marker.length < fence.length) return false;
  return line.slice(match[0].length).trim().length === 0;
}

/**
 * Splits top-level GFM tables out of markdown so native surfaces can wrap each table in a
 * gradient-rimmed, shadowed frame while keeping surrounding markdown intact.
 */
export function splitMarkdownTableBlocks(markdown: string): ReadonlyArray<MarkdownTableSegment> {
  if (!markdown.includes("|")) {
    return [{ kind: "markdown", text: markdown, line: 0 }];
  }
  const lines = markdown.split(/\r?\n/);
  const refDefs: string[] = [];
  if (markdown.includes("]:")) {
    let fence: string | null = null;
    for (const line of lines) {
      if (fence !== null) {
        if (closingFenceMatches(line, fence)) fence = null;
        continue;
      }
      const open = FENCE_OPEN.exec(line);
      if (open) {
        fence = open[1]!;
        continue;
      }
      if (REFERENCE_DEF.test(line)) refDefs.push(line);
    }
  }

  const segments: MarkdownTableSegment[] = [];
  let buffer: string[] = [];
  let bufferStart = 0;
  let fence: string | null = null;
  let foundTable = false;

  const flushMarkdown = () => {
    const text = buffer.join("\n");
    if (text.trim().length > 0) {
      segments.push({ kind: "markdown", text, line: bufferStart });
    }
    buffer = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (buffer.length === 0) bufferStart = i;
    if (fence !== null) {
      if (closingFenceMatches(line, fence)) fence = null;
      buffer.push(line);
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    if (open) {
      fence = open[1]!;
      buffer.push(line);
      continue;
    }

    const next = i + 1 < lines.length ? lines[i + 1]! : null;
    if (
      next !== null &&
      !/^[ \t]/.test(line) &&
      !TABLE_BLOCK_BREAK.test(line) &&
      !FENCE_OPEN.test(next) &&
      TABLE_DELIMITER.test(next) &&
      (hasUnescapedPipe(line) || hasUnescapedPipe(next)) &&
      countTableColumns(line) === countTableColumns(next)
    ) {
      flushMarkdown();
      foundTable = true;
      const tableStart = i;
      const tableLines: string[] = [line, next];
      let j = i + 2;
      while (j < lines.length) {
        const row = lines[j]!;
        if (
          row.trim().length === 0 ||
          FENCE_OPEN.test(row) ||
          TABLE_BLOCK_BREAK.test(row) ||
          !hasUnescapedPipe(row)
        ) {
          break;
        }
        tableLines.push(row);
        j += 1;
      }
      segments.push({ kind: "table", text: tableLines.join("\n"), line: tableStart });
      i = j - 1;
      continue;
    }

    buffer.push(line);
  }

  if (!foundTable) {
    return [{ kind: "markdown", text: markdown, line: 0 }];
  }
  flushMarkdown();
  if (refDefs.length === 0) return segments;
  const refBlock = refDefs.join("\n");
  return segments.map((segment) =>
    segment.text.includes("[") && !refDefs.every((def) => segment.text.includes(def))
      ? { ...segment, text: `${segment.text}\n\n${refBlock}` }
      : segment,
  );
}

function makeShadow(
  offsetY: number,
  radius: number,
  opacity: number,
  elevation: number,
): SurfaceShadowToken {
  return {
    color: "#000000",
    opacity,
    offsetY,
    radius,
    elevation,
    cssColor: `rgba(0, 0, 0, ${opacity})`,
  };
}

function buildTokens(
  style: SurfaceStyle,
  colors: MobileThemeVariables,
  dark: boolean,
): MobileSurfaceStyleTokens {
  const canvas = colors["--color-thread-canvas"];
  const foreground = colors["--color-foreground"];
  const mutedIcon = colors["--color-icon-muted"];
  const dangerForeground = colors["--color-danger-foreground"];
  const accent = colors["--color-focus"];
  const grouped = colors["--color-grouped-card"];
  const bubble = colors["--color-user-bubble"];
  const codeBg = colors["--color-md-code-bg"];
  const defaultComposer = flattenThemeColor(colors["--color-composer-surface"], canvas);

  const mix = (fill: string, tint: string, amount: number) =>
    flattenThemeColor(themeColorWithAlpha(tint, amount), fill);
  const line = (amount: number) => themeColorWithAlpha(foreground, amount);

  const surface = (options: {
    readonly backgroundColor: string;
    readonly borderColor: string;
    readonly borderTopColor?: string;
    readonly fillColors?: ReadonlyArray<string>;
    readonly fillLocations?: ReadonlyArray<number>;
    readonly rimColors?: readonly [string, string] | null;
    readonly topHighlightColor?: string | null;
    readonly shadow?: SurfaceShadowToken | null;
  }): SurfaceTokens => ({
    backgroundColor: options.backgroundColor,
    borderColor: options.borderColor,
    borderTopColor: options.borderTopColor ?? options.borderColor,
    fillColors: options.fillColors ?? [options.backgroundColor, options.backgroundColor],
    ...(options.fillLocations ? { fillLocations: options.fillLocations } : {}),
    rimColors: options.rimColors ?? null,
    topHighlightColor: options.topHighlightColor ?? null,
    shadow: options.shadow ?? null,
  });

  // The native grid draws neighboring cell edges over each other, so use opaque strokes.
  const table = (
    fill: string,
    headerFill: string,
    headerOverlay: string,
    edge: number,
    grid: number,
    columnRules = true,
    headerBold = false,
  ) => ({
    fill,
    headerFill,
    headerOverlay,
    border: mix(fill, foreground, edge),
    hairline: mix(fill, foreground, grid),
    columnRules,
    headerBold,
  });

  const activeSlotBg = dark ? "rgba(255, 255, 255, 0.12)" : "rgba(0, 0, 0, 0.08)";

  switch (style) {
    case "gradient-rim": {
      // Web Standard: vertical raised fills with top-to-bottom fading rims, sunken wells for
      // tables/codeblocks with gradient rims and calibrated drop shadows, and contrast send pill.
      const tableFill = dark ? mix(canvas, "#000000", 0.08) : mix(canvas, "#000000", 0.03);
      const tableTop = dark ? mix(canvas, "#000000", 0.14) : mix(canvas, "#000000", 0.045);
      const tableBottom = dark ? mix(canvas, "#000000", 0.04) : mix(canvas, "#000000", 0.015);
      const tableHeaderFill = dark
        ? mix(tableFill, "#ffffff", 0.045)
        : mix(tableFill, "#000000", 0.025);
      const tableHeaderOverlay = dark ? "rgba(255, 255, 255, 0.04)" : "rgba(0, 0, 0, 0.025)";
      const raisedRim: readonly [string, string] = dark
        ? ["rgba(255, 255, 255, 0.22)", "rgba(255, 255, 255, 0.02)"]
        : ["rgba(0, 0, 0, 0.13)", "rgba(0, 0, 0, 0.015)"];
      const wellRim: readonly [string, string] = dark
        ? ["rgba(255, 255, 255, 0.20)", "rgba(255, 255, 255, 0.035)"]
        : ["rgba(0, 0, 0, 0.20)", "rgba(0, 0, 0, 0.05)"];
      const rim = line(dark ? 0.1 : 0.08);
      const topRim = dark ? "rgba(255, 255, 255, 0.22)" : "rgba(0, 0, 0, 0.13)";
      const cardShadow = makeShadow(1, 3, dark ? 0.24 : 0.055, 1);
      const composerShadow = makeShadow(2, 9, dark ? 0.32 : 0.075, 3);
      const wellShadow = makeShadow(1, 3, dark ? 0.28 : 0.065, 1);
      const pillBg = dark ? mix(canvas, "#000000", 0.34) : mix(defaultComposer, "#000000", 0.06);
      const pillBottom = dark
        ? mix(canvas, "#000000", 0.42)
        : mix(defaultComposer, "#000000", 0.09);
      const pillShadow = makeShadow(1, 3, dark ? 0.33 : 0.07, 1);
      const codeTop = dark ? mix(codeBg, "#000000", 0.1) : mix(codeBg, "#000000", 0.02);
      const codeBottom = dark ? mix(codeBg, "#ffffff", 0.02) : mix(codeBg, "#ffffff", 0.15);
      return {
        card: surface({
          backgroundColor: grouped,
          borderColor: rim,
          borderTopColor: topRim,
          fillColors: [
            dark ? mix(grouped, "#ffffff", 0.03) : mix(grouped, "#ffffff", 0.35),
            grouped,
          ],
          rimColors: raisedRim,
          shadow: cardShadow,
        }),
        composer: surface({
          backgroundColor: defaultComposer,
          borderColor: rim,
          borderTopColor: topRim,
          fillColors: [
            dark ? mix(defaultComposer, "#ffffff", 0.035) : mix(defaultComposer, "#ffffff", 0.55),
            defaultComposer,
          ],
          rimColors: raisedRim,
          shadow: composerShadow,
        }),
        bubble: surface({
          backgroundColor: bubble,
          borderColor: rim,
          borderTopColor: topRim,
          fillColors: [dark ? mix(bubble, "#ffffff", 0.04) : mix(bubble, "#ffffff", 0.35), bubble],
          rimColors: raisedRim,
          shadow: cardShadow,
        }),
        tableSurface: surface({
          backgroundColor: tableFill,
          borderColor: rim,
          borderTopColor: wellRim[0],
          fillColors: [tableTop, tableBottom],
          rimColors: wellRim,
          shadow: wellShadow,
        }),
        codeBlockSurface: surface({
          backgroundColor: codeBg,
          borderColor: rim,
          borderTopColor: wellRim[0],
          fillColors: [codeTop, codeBottom],
          rimColors: wellRim,
          shadow: wellShadow,
        }),
        pill: {
          surface: surface({
            backgroundColor: pillBg,
            borderColor: rim,
            borderTopColor: topRim,
            fillColors: [pillBg, pillBottom],
            rimColors: raisedRim,
            shadow: pillShadow,
          }),
          foregroundColor: foreground,
          iconColor: mutedIcon,
          mutedForegroundColor: themeColorWithAlpha(foreground, 0.36),
          stopColor: dangerForeground,
          activeSlotBackground: activeSlotBg,
        },
        shadowOpacity: cardShadow.opacity,
        table: table(
          tableFill,
          tableHeaderFill,
          tableHeaderOverlay,
          dark ? 0.1 : 0.095,
          dark ? 0.065 : 0.06,
        ),
      };
    }
    case "flat": {
      // Web Flat: solid two-step fill ladder (middle/high), no rims on composer/bubble/pill,
      // bold table header on elevated flat-high, single 10% hairline, no column rules, no shadows.
      const flatMiddle = dark ? mix(canvas, "#ffffff", 0.035) : mix(canvas, "#000000", 0.04);
      const flatHigh = dark ? mix(canvas, "#ffffff", 0.085) : mix(grouped, "#ffffff", 0.65);
      const flatPill = dark ? mix(canvas, "#000000", 0.28) : mix(canvas, "#000000", 0.06);
      const hairline = line(0.1);
      return {
        card: surface({ backgroundColor: flatMiddle, borderColor: hairline }),
        composer: surface({ backgroundColor: flatHigh, borderColor: "transparent" }),
        bubble: surface({
          backgroundColor: mix(bubble, flatHigh, 0.45),
          borderColor: "transparent",
        }),
        tableSurface: surface({ backgroundColor: flatMiddle, borderColor: hairline }),
        codeBlockSurface: surface({ backgroundColor: flatMiddle, borderColor: hairline }),
        pill: {
          surface: surface({ backgroundColor: flatPill, borderColor: "transparent" }),
          foregroundColor: foreground,
          iconColor: mutedIcon,
          mutedForegroundColor: themeColorWithAlpha(foreground, 0.36),
          stopColor: dangerForeground,
          activeSlotBackground: activeSlotBg,
        },
        shadowOpacity: 0,
        table: table(flatMiddle, flatHigh, flatHigh, 0.1, 0.09, false, true),
      };
    }
    case "soft-gradient": {
      // Web Soft: rimless vertical gradient faces with a gentle drop shadow and calm table hairlines.
      const raisedTop = dark ? mix(canvas, "#ffffff", 0.105) : mix(grouped, "#ffffff", 0.72);
      const raised = dark ? mix(canvas, "#ffffff", 0.075) : mix(grouped, "#ffffff", 0.55);
      const raisedBottom = dark ? mix(canvas, "#ffffff", 0.048) : mix(grouped, "#000000", 0.015);
      const tableFill = dark ? mix(canvas, "#ffffff", 0.045) : mix(canvas, "#000000", 0.02);
      const tableTop = dark ? mix(canvas, "#ffffff", 0.068) : mix(grouped, "#ffffff", 0.45);
      const tableBottom = dark ? mix(canvas, "#ffffff", 0.03) : mix(canvas, "#000000", 0.03);
      const tableHeaderFill = dark ? raised : mix(grouped, "#ffffff", 0.4);
      const tableHeaderOverlay = dark ? "rgba(255, 255, 255, 0.05)" : "rgba(0, 0, 0, 0.025)";
      const bubbleMid = mix(bubble, raised, 0.5);
      const pillTop = dark ? mix(canvas, "#ffffff", 0.065) : mix(grouped, "#ffffff", 0.55);
      const pillBottom = dark ? mix(canvas, "#000000", 0.16) : mix(canvas, "#000000", 0.065);
      const softShadow = makeShadow(2, 6, dark ? 0.34 : 0.08, 2);
      const pillShadow = makeShadow(1, 3, dark ? 0.35 : 0.075, 1);
      return {
        card: surface({
          backgroundColor: raised,
          borderColor: "transparent",
          fillColors: [raisedTop, raisedBottom],
          shadow: softShadow,
        }),
        composer: surface({
          backgroundColor: raised,
          borderColor: "transparent",
          fillColors: [raisedTop, raisedBottom],
          shadow: softShadow,
        }),
        bubble: surface({
          backgroundColor: bubbleMid,
          borderColor: "transparent",
          fillColors: [
            mix(bubbleMid, "#ffffff", dark ? 0.05 : 0.4),
            mix(bubbleMid, "#000000", 0.03),
          ],
          shadow: softShadow,
        }),
        tableSurface: surface({
          backgroundColor: tableFill,
          borderColor: "transparent",
          fillColors: [tableTop, tableBottom],
          shadow: softShadow,
        }),
        codeBlockSurface: surface({
          backgroundColor: tableFill,
          borderColor: "transparent",
          fillColors: [tableTop, tableBottom],
          shadow: softShadow,
        }),
        pill: {
          surface: surface({
            backgroundColor: dark ? mix(canvas, "#000000", 0.08) : mix(canvas, "#000000", 0.04),
            borderColor: "transparent",
            fillColors: [pillTop, pillBottom],
            shadow: pillShadow,
          }),
          foregroundColor: foreground,
          iconColor: mutedIcon,
          mutedForegroundColor: themeColorWithAlpha(foreground, 0.36),
          stopColor: dangerForeground,
          activeSlotBackground: activeSlotBg,
        },
        shadowOpacity: softShadow.opacity,
        table: table(
          tableFill,
          tableHeaderFill,
          tableHeaderOverlay,
          dark ? 0.07 : 0.055,
          dark ? 0.055 : 0.045,
        ),
      };
    }
    case "aqua-gloss-full":
    case "aqua-blue": {
      // Web Gloss / Accent gloss: vertical sheen containers with soft gradient rim, specular top
      // edge, and drop shadow; send pill carries Aqua's 4-stop split (accent blue in aqua-blue).
      const containerTop = dark ? mix(canvas, "#ffffff", 0.085) : mix(grouped, "#ffffff", 0.78);
      const containerFill = dark ? mix(canvas, "#ffffff", 0.055) : mix(grouped, "#ffffff", 0.45);
      const containerBottom = dark ? mix(canvas, "#ffffff", 0.032) : mix(grouped, "#000000", 0.02);
      const subtleEdge = line(dark ? 0.09 : 0.07);
      const specularTop = dark ? "rgba(255, 255, 255, 0.16)" : "rgba(255, 255, 255, 0.85)";
      const glossRim: readonly [string, string] = dark
        ? ["rgba(255, 255, 255, 0.16)", "rgba(255, 255, 255, 0.04)"]
        : ["rgba(0, 0, 0, 0.09)", "rgba(0, 0, 0, 0.05)"];
      const tableHeaderFill = dark
        ? mix(containerFill, "#ffffff", 0.04)
        : mix(containerFill, "#000000", 0.025);
      const tableHeaderOverlay = dark ? "rgba(255, 255, 255, 0.045)" : "rgba(0, 0, 0, 0.025)";
      const glossShadow = makeShadow(2, 6, dark ? 0.38 : 0.09, 2);
      const pillShadow = makeShadow(1, 4, dark ? 0.46 : 0.12, 2);
      const bubbleMid = mix(bubble, containerFill, 0.45);

      const isAccent = style === "aqua-blue";
      const primaryFill = isAccent ? themeColorWithContrast(accent, "#ffffff") : undefined;
      const pillLocations = [0, 0.5, 0.5, 1] as const;
      const pillFillColors =
        isAccent && primaryFill
          ? [
              mix(primaryFill, "#ffffff", 0.24),
              mix(primaryFill, "#ffffff", 0.06),
              mix(primaryFill, "#000000", 0.18),
              mix(primaryFill, "#000000", 0.04),
            ]
          : dark
            ? [
                mix(canvas, "#ffffff", 0.12),
                mix(canvas, "#ffffff", 0.045),
                mix(canvas, "#000000", 0.32),
                mix(canvas, "#000000", 0.18),
              ]
            : [
                mix(grouped, "#ffffff", 0.72),
                mix(grouped, "#000000", 0.02),
                mix(grouped, "#000000", 0.1),
                mix(grouped, "#000000", 0.05),
              ];

      return {
        card: surface({
          backgroundColor: containerFill,
          borderColor: subtleEdge,
          borderTopColor: specularTop,
          fillColors: [containerTop, containerBottom],
          rimColors: glossRim,
          topHighlightColor: specularTop,
          shadow: glossShadow,
        }),
        composer: surface({
          backgroundColor: defaultComposer,
          borderColor: subtleEdge,
          borderTopColor: specularTop,
          fillColors: [
            dark ? mix(defaultComposer, "#ffffff", 0.04) : mix(defaultComposer, "#ffffff", 0.6),
            defaultComposer,
          ],
          rimColors: glossRim,
          topHighlightColor: specularTop,
          shadow: glossShadow,
        }),
        bubble: surface({
          backgroundColor: bubbleMid,
          borderColor: subtleEdge,
          borderTopColor: specularTop,
          fillColors: [
            mix(bubbleMid, "#ffffff", dark ? 0.05 : 0.45),
            mix(bubbleMid, "#000000", 0.025),
          ],
          rimColors: glossRim,
          topHighlightColor: specularTop,
          shadow: glossShadow,
        }),
        tableSurface: surface({
          backgroundColor: containerFill,
          borderColor: subtleEdge,
          borderTopColor: specularTop,
          fillColors: [containerTop, containerBottom],
          rimColors: glossRim,
          topHighlightColor: specularTop,
          shadow: glossShadow,
        }),
        codeBlockSurface: surface({
          backgroundColor: containerFill,
          borderColor: subtleEdge,
          borderTopColor: specularTop,
          fillColors: [containerTop, containerBottom],
          rimColors: glossRim,
          topHighlightColor: specularTop,
          shadow: glossShadow,
        }),
        pill: {
          surface: surface({
            backgroundColor: primaryFill ?? pillFillColors[2]!,
            borderColor: isAccent ? "transparent" : subtleEdge,
            borderTopColor: specularTop,
            fillColors: pillFillColors,
            fillLocations: pillLocations,
            rimColors: isAccent ? null : glossRim,
            topHighlightColor: isAccent ? "rgba(255, 255, 255, 0.32)" : specularTop,
            shadow: pillShadow,
          }),
          foregroundColor: isAccent ? "#ffffff" : foreground,
          iconColor: isAccent ? "rgba(255, 255, 255, 0.88)" : mutedIcon,
          mutedForegroundColor: isAccent
            ? "rgba(255, 255, 255, 0.5)"
            : themeColorWithAlpha(foreground, 0.36),
          stopColor: isAccent ? "#ff6b6b" : dangerForeground,
          activeSlotBackground: isAccent ? "rgba(255, 255, 255, 0.18)" : activeSlotBg,
        },
        shadowOpacity: glossShadow.opacity,
        ...(isAccent && primaryFill
          ? {
              primaryFill,
              selectionFill: mix(containerFill, accent, dark ? 0.22 : 0.14),
            }
          : {}),
        table: table(
          containerFill,
          tableHeaderFill,
          tableHeaderOverlay,
          dark ? 0.09 : 0.075,
          dark ? 0.06 : 0.05,
        ),
      };
    }
    case "gradient-rim-everywhere": {
      // Web Outline: solid raised fills (never transparent), no drop shadow, crisp top-lit fading rim.
      const raised = dark ? mix(canvas, "#ffffff", 0.065) : mix(grouped, "#ffffff", 0.5);
      const rim = dark ? "rgba(255, 255, 255, 0.11)" : "rgba(0, 0, 0, 0.08)";
      const topRim = dark ? "rgba(255, 255, 255, 0.22)" : "rgba(0, 0, 0, 0.14)";
      const fadingRim: readonly [string, string] = dark
        ? ["rgba(255, 255, 255, 0.22)", "rgba(255, 255, 255, 0.02)"]
        : ["rgba(0, 0, 0, 0.135)", "rgba(0, 0, 0, 0.012)"];
      const tableFill = dark ? mix(canvas, "#ffffff", 0.03) : mix(canvas, "#000000", 0.02);
      const tableHeaderFill = dark ? raised : mix(canvas, "#000000", 0.045);
      const tableHeaderOverlay = dark ? "rgba(255, 255, 255, 0.045)" : "rgba(0, 0, 0, 0.03)";
      const pillBg = dark ? mix(canvas, "#000000", 0.22) : mix(canvas, "#000000", 0.04);
      return {
        card: surface({
          backgroundColor: raised,
          borderColor: rim,
          borderTopColor: topRim,
          rimColors: fadingRim,
        }),
        composer: surface({
          backgroundColor: raised,
          borderColor: topRim,
          borderTopColor: topRim,
          rimColors: fadingRim,
        }),
        bubble: surface({
          backgroundColor: mix(bubble, raised, 0.4),
          borderColor: rim,
          borderTopColor: topRim,
          rimColors: fadingRim,
        }),
        tableSurface: surface({
          backgroundColor: tableFill,
          borderColor: rim,
          borderTopColor: topRim,
          rimColors: fadingRim,
        }),
        codeBlockSurface: surface({
          backgroundColor: tableFill,
          borderColor: rim,
          borderTopColor: topRim,
          rimColors: fadingRim,
        }),
        pill: {
          surface: surface({
            backgroundColor: pillBg,
            borderColor: rim,
            borderTopColor: topRim,
            rimColors: fadingRim,
          }),
          foregroundColor: foreground,
          iconColor: mutedIcon,
          mutedForegroundColor: themeColorWithAlpha(foreground, 0.36),
          stopColor: dangerForeground,
          activeSlotBackground: activeSlotBg,
        },
        shadowOpacity: 0,
        table: table(
          tableFill,
          tableHeaderFill,
          tableHeaderOverlay,
          dark ? 0.14 : 0.11,
          dark ? 0.08 : 0.065,
        ),
      };
    }
  }
}

const tokensByPalette = new WeakMap<MobileThemeVariables, Map<string, MobileSurfaceStyleTokens>>();

export function resolveMobileSurfaceStyleTokens(
  style: SurfaceStyle,
  colors: MobileThemeVariables,
  dark: boolean,
): MobileSurfaceStyleTokens {
  let tokensByStyle = tokensByPalette.get(colors);
  if (tokensByStyle === undefined) {
    tokensByStyle = new Map();
    tokensByPalette.set(colors, tokensByStyle);
  }
  const key = `${style}:${dark}`;
  let tokens = tokensByStyle.get(key);
  if (tokens === undefined) {
    tokens = buildTokens(style, colors, dark);
    tokensByStyle.set(key, tokens);
  }
  return tokens;
}
