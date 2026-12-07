import type { SurfaceStyle } from "@t3tools/contracts/settings";
import { msg, type Msg } from "gt-i18n";
import {
  flattenThemeColor,
  themeColorContrastRatio,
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

export interface OklchColor {
  readonly l: number;
  readonly c: number;
  readonly h: number;
}

export interface ShiftOklchOptions {
  readonly l?: number;
  readonly dl?: number;
  readonly lMin?: number;
  readonly lMax?: number;
  readonly c?: number;
  readonly cScale?: number;
  readonly cMin?: number;
  readonly cMax?: number;
  readonly h?: number;
  readonly dh?: number;
}

function srgbChannelToLinear(channel: number): number {
  const value = channel / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function linearChannelToSrgb(value: number): number {
  const converted = value <= 0.0031308 ? 12.92 * value : 1.055 * value ** (1 / 2.4) - 0.055;
  return Math.round(Math.min(1, Math.max(0, converted)) * 255);
}

function parseRgbChannels(color: string): readonly [number, number, number] | null {
  const trimmed = color.trim();
  const hex6 = /^#([\da-f]{2})([\da-f]{2})([\da-f]{2})(?:[\da-f]{2})?$/i.exec(trimmed);
  if (hex6) {
    return [
      Number.parseInt(hex6[1]!, 16),
      Number.parseInt(hex6[2]!, 16),
      Number.parseInt(hex6[3]!, 16),
    ];
  }
  const hex3 = /^#([\da-f])([\da-f])([\da-f])$/i.exec(trimmed);
  if (hex3) {
    return [
      Number.parseInt(hex3[1]! + hex3[1]!, 16),
      Number.parseInt(hex3[2]! + hex3[2]!, 16),
      Number.parseInt(hex3[3]! + hex3[3]!, 16),
    ];
  }
  const rgb = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(trimmed);
  if (rgb) {
    return [
      Math.max(0, Math.min(255, Math.round(Number(rgb[1])))),
      Math.max(0, Math.min(255, Math.round(Number(rgb[2])))),
      Math.max(0, Math.min(255, Math.round(Number(rgb[3])))),
    ];
  }
  return null;
}

function channelsToHex(channels: readonly [number, number, number]): string {
  return `#${channels.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
}

export function hexToOklch(color: string): OklchColor {
  const channels = parseRgbChannels(color);
  if (!channels) return { l: 0, c: 0, h: 0 };
  const r = srgbChannelToLinear(channels[0]);
  const g = srgbChannelToLinear(channels[1]);
  const b = srgbChannelToLinear(channels[2]);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const lightness = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const bLab = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const chroma = Math.hypot(a, bLab);
  const hue = chroma < 1e-6 ? 0 : ((((Math.atan2(bLab, a) * 180) / Math.PI) % 360) + 360) % 360;
  return { l: lightness, c: chroma, h: hue };
}

export function oklchToHex(color: OklchColor): string {
  const lightness = Math.min(1, Math.max(0, color.l));
  const chroma = Math.max(0, color.c);
  const radians = (color.h * Math.PI) / 180;
  const a = chroma * Math.cos(radians);
  const b = chroma * Math.sin(radians);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const r = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const bl = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
  return channelsToHex([linearChannelToSrgb(r), linearChannelToSrgb(g), linearChannelToSrgb(bl)]);
}

function shiftOklchColor(base: OklchColor, options: ShiftOklchOptions): OklchColor {
  let l = options.l !== undefined ? options.l : base.l + (options.dl ?? 0);
  if (options.lMin !== undefined) l = Math.max(l, options.lMin);
  if (options.lMax !== undefined) l = Math.min(l, options.lMax);
  let c = options.c !== undefined ? options.c : base.c * (options.cScale ?? 1);
  if (options.cMin !== undefined) c = Math.max(c, options.cMin);
  if (options.cMax !== undefined) c = Math.min(c, options.cMax);
  const rawHue = options.h !== undefined ? options.h : base.h + (options.dh ?? 0);
  const h = ((rawHue % 360) + 360) % 360;
  return { l, c, h };
}

export function shiftOklch(color: string, options: ShiftOklchOptions): string {
  return oklchToHex(shiftOklchColor(hexToOklch(color), options));
}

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
  readonly shadows?: ReadonlyArray<SurfaceShadowToken>;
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
  panel: SurfaceTokens;
  composer: SurfaceTokens;
  bubble: SurfaceTokens;
  tableSurface: SurfaceTokens;
  codeBlockSurface: SurfaceTokens;
  bubbleWellSurface: SurfaceTokens;
  lit: SurfaceTokens;
  litForegroundColor: string;
  raised: SurfaceTokens;
  raisedForegroundColor: string;
  destructive: SurfaceTokens;
  destructiveForegroundColor: string;
  codeBlockHeaderOverlay: string;
  codeBlockHeaderDivider: string;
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

export type MarkdownSurfaceSegment =
  | { readonly kind: "markdown"; readonly text: string; readonly line: number }
  | { readonly kind: "table"; readonly text: string; readonly line: number }
  | { readonly kind: "code"; readonly text: string; readonly line: number };

export type MarkdownTableAlignment = "left" | "center" | "right" | null;

export interface ParsedMarkdownTable {
  readonly headers: ReadonlyArray<string>;
  readonly alignments: ReadonlyArray<MarkdownTableAlignment>;
  readonly rows: ReadonlyArray<ReadonlyArray<string>>;
  readonly refDefs: string;
}

export interface EstimateMarkdownTableColumnWidthsOptions {
  readonly fontSize?: number;
  readonly cellPaddingHorizontal?: number;
  readonly minWidth?: number;
  readonly maxWidth?: number;
}

const FENCE_OPEN = /^[ ]{0,3}(`{3,}|~{3,})/;
const TABLE_DELIMITER = /^[ ]{0,3}\|?[ \t]*:?-{1,}:?[ \t]*(?:\|[ \t]*:?-{1,}:?[ \t]*)*\|?[ \t]*$/;
const TABLE_BLOCK_BREAK =
  /^[ ]{0,3}(?:#{1,6}(?:[ \t]|$)|>|(?:[*+-]|[0-9]{1,9}[.)])[ \t]|(?:[*_-][ \t]*){3,}$)/;
const LIST_ITEM_OPEN = /^([ ]{0,3}(?:[*+-]|[0-9]{1,9}[.)])[ \t]+)/;
const REFERENCE_DEF = /^[ ]{0,3}\[[^\]]+\]:[ \t]*\S/;
const DELIMITER_CELL = /^:?-{1,}:?$/;
const CELL_LINE_BREAK = /<br\s*\/?>|&#10;|&#x0*a;/gi;

function matchOpeningFence(
  line: string,
): { readonly marker: string; readonly indent: number } | null {
  const match = FENCE_OPEN.exec(line);
  if (!match) return null;
  const marker = match[1]!;
  // CommonMark forbids backticks in a backtick fence's info string (inline triple-backtick code).
  if (marker[0] === "`" && line.slice(match[0].length).includes("`")) return null;
  return { marker, indent: match[0].length - marker.length };
}

function closingFenceMatches(line: string, fence: string): boolean {
  const match = FENCE_OPEN.exec(line);
  if (!match) return false;
  const marker = match[1]!;
  if (marker[0] !== fence[0] || marker.length < fence.length) return false;
  return line.slice(match[0].length).trim().length === 0;
}

function countBacktickRun(text: string, start: number): number {
  let count = 0;
  while (start + count < text.length && text[start + count] === "`") {
    count += 1;
  }
  return count;
}

function hasClosingBacktickRun(text: string, from: number, targetLen: number): boolean {
  for (let i = from; i < text.length; i += 1) {
    if (text[i] !== "`") continue;
    const runLen = countBacktickRun(text, i);
    if (runLen === targetLen) return true;
    i += runLen - 1;
  }
  return false;
}

function stripOuterTablePipes(line: string): string {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) {
    let backslashes = 0;
    for (let i = trimmed.length - 2; i >= 0 && trimmed[i] === "\\"; i -= 1) {
      backslashes += 1;
    }
    if (backslashes % 2 === 0) trimmed = trimmed.slice(0, -1);
  }
  return trimmed;
}

function replaceCellLineBreaks(cell: string): string {
  if (!cell.includes("<") && !cell.includes("&")) return cell;
  let result = "";
  let buffer = "";
  let codeTickLen = 0;
  for (let i = 0; i < cell.length; i += 1) {
    if (cell[i] === "`") {
      const runLen = countBacktickRun(cell, i);
      const ticks = cell.slice(i, i + runLen);
      if (codeTickLen === 0 && hasClosingBacktickRun(cell, i + runLen, runLen)) {
        result += buffer.replace(CELL_LINE_BREAK, "\n");
        buffer = "";
        result += ticks;
        codeTickLen = runLen;
      } else if (codeTickLen > 0) {
        result += ticks;
        if (runLen === codeTickLen) codeTickLen = 0;
      } else {
        buffer += ticks;
      }
      i += runLen - 1;
      continue;
    }
    if (codeTickLen > 0) {
      result += cell[i]!;
    } else {
      buffer += cell[i]!;
    }
  }
  if (buffer.length > 0) result += buffer.replace(CELL_LINE_BREAK, "\n");
  return result;
}

function splitTableRowCells(line: string): string[] {
  const trimmed = stripOuterTablePipes(line);
  const cells: string[] = [];
  let current = "";
  let codeTickLen = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === "\\" && i + 1 < trimmed.length && trimmed[i + 1] === "|") {
      current += "|";
      i += 1;
      continue;
    }
    if (ch === "`") {
      const runLen = countBacktickRun(trimmed, i);
      current += trimmed.slice(i, i + runLen);
      if (codeTickLen === 0) {
        if (hasClosingBacktickRun(trimmed, i + runLen, runLen)) codeTickLen = runLen;
      } else if (runLen === codeTickLen) {
        codeTickLen = 0;
      }
      i += runLen - 1;
      continue;
    }
    if (ch === "|" && codeTickLen === 0) {
      cells.push(replaceCellLineBreaks(current).trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(replaceCellLineBreaks(current).trim());
  return cells;
}

function countTableColumns(line: string): number {
  return splitTableRowCells(line).length;
}

function hasUnescapedPipe(line: string): boolean {
  let codeTickLen = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === "\\" && codeTickLen === 0) {
      i += 1;
      continue;
    }
    if (ch === "`") {
      const runLen = countBacktickRun(line, i);
      if (codeTickLen === 0) {
        if (hasClosingBacktickRun(line, i + runLen, runLen)) codeTickLen = runLen;
      } else if (runLen === codeTickLen) {
        codeTickLen = 0;
      }
      i += runLen - 1;
      continue;
    }
    if (ch === "|" && codeTickLen === 0) return true;
  }
  return false;
}

export function parseMarkdownTable(tableMarkdown: string): ParsedMarkdownTable | null {
  const lines = tableMarkdown.split(/\r?\n/);
  const refDefLines: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (line.trim().length === 0) {
      index += 1;
      continue;
    }
    if (REFERENCE_DEF.test(line)) {
      refDefLines.push(line);
      index += 1;
      continue;
    }
    break;
  }

  if (index + 1 >= lines.length) return null;
  const headerLine = lines[index]!;
  const delimiterLine = lines[index + 1]!;
  if (
    matchOpeningFence(delimiterLine) !== null ||
    !TABLE_DELIMITER.test(delimiterLine) ||
    (!hasUnescapedPipe(headerLine) && !hasUnescapedPipe(delimiterLine))
  ) {
    return null;
  }

  const headers = splitTableRowCells(headerLine);
  const delimiterCells = splitTableRowCells(delimiterLine);
  if (headers.length === 0 || headers.length !== delimiterCells.length) return null;

  const alignments: MarkdownTableAlignment[] = [];
  for (const cell of delimiterCells) {
    if (!DELIMITER_CELL.test(cell)) return null;
    const starts = cell.startsWith(":");
    const ends = cell.endsWith(":");
    alignments.push(starts && ends ? "center" : starts ? "left" : ends ? "right" : null);
  }

  const rows: Array<ReadonlyArray<string>> = [];
  let rowIndex = index + 2;
  for (; rowIndex < lines.length; rowIndex += 1) {
    const line = lines[rowIndex]!;
    if (line.trim().length === 0 || REFERENCE_DEF.test(line) || !hasUnescapedPipe(line)) {
      break;
    }
    const rawCells = splitTableRowCells(line);
    const normalized =
      rawCells.length === headers.length
        ? rawCells
        : rawCells.length < headers.length
          ? [...rawCells, ...Array.from({ length: headers.length - rawCells.length }, () => "")]
          : rawCells.slice(0, headers.length);
    rows.push(normalized);
  }

  for (; rowIndex < lines.length; rowIndex += 1) {
    const line = lines[rowIndex]!;
    if (REFERENCE_DEF.test(line)) refDefLines.push(line);
  }

  return {
    headers,
    alignments,
    rows,
    refDefs: refDefLines.join("\n"),
  };
}

function stripNonCodeInlineMarkdown(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/!\[([^\]]*)\]\[[^\]]*\]/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1")
    .replace(/<(https?:\/\/[^>\s]+)>/gi, "$1")
    .replace(/<\/?[a-zA-Z][^>]*>/g, "")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/\*\*\*([^*]+)\*\*\*/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/___([^_]+)___/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/(^|[^\w])_([^_]+)_(?=$|[^\w])/g, "$1$2")
    .replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, "$1");
}

function stripInlineMarkdownForWidth(cell: string): string {
  let result = "";
  let buffer = "";
  for (let i = 0; i < cell.length; i += 1) {
    if (cell[i] !== "`") {
      buffer += cell[i]!;
      continue;
    }
    const runLen = countBacktickRun(cell, i);
    let closingIndex = -1;
    for (let j = i + runLen; j < cell.length; j += 1) {
      if (cell[j] !== "`") continue;
      const candidateLen = countBacktickRun(cell, j);
      if (candidateLen === runLen) {
        closingIndex = j;
        break;
      }
      j += candidateLen - 1;
    }
    if (closingIndex === -1) {
      buffer += cell.slice(i, i + runLen);
      i += runLen - 1;
      continue;
    }
    if (buffer.length > 0) {
      result += stripNonCodeInlineMarkdown(buffer);
      buffer = "";
    }
    let inner = cell.slice(i + runLen, closingIndex);
    if (
      inner.length >= 2 &&
      inner.startsWith(" ") &&
      inner.endsWith(" ") &&
      inner.trim().length > 0
    ) {
      inner = inner.slice(1, -1);
    }
    result += inner;
    i = closingIndex + runLen - 1;
  }
  if (buffer.length > 0) result += stripNonCodeInlineMarkdown(buffer);
  return result;
}

function measurePlainLineUnits(line: string): number {
  let units = 0;
  for (const ch of line) {
    const cp = ch.codePointAt(0) ?? 0;
    units += cp > 0x2e7f ? 1.7 : 1;
  }
  return units;
}

export function estimateMarkdownTableColumnWidths(
  table: ParsedMarkdownTable,
  options?: EstimateMarkdownTableColumnWidthsOptions,
): ReadonlyArray<number> {
  const fontSize = options?.fontSize ?? 14;
  const cellPaddingHorizontal =
    options?.cellPaddingHorizontal ?? MOBILE_TABLE_LAYOUT.cellPaddingHorizontal;
  const minWidth = options?.minWidth ?? 64;
  const maxWidth = Math.max(minWidth, options?.maxWidth ?? 280);
  const chromeWidth = cellPaddingHorizontal * 2 + 4;
  const headerCharWidth = fontSize * 0.64;
  const bodyCharWidth = fontSize * 0.6;

  return table.headers.map((header, colIndex) => {
    let widest = 0;
    for (const line of stripInlineMarkdownForWidth(header).split("\n")) {
      widest = Math.max(widest, measurePlainLineUnits(line.trim()) * headerCharWidth + chromeWidth);
    }
    for (const row of table.rows) {
      const cell = row[colIndex] ?? "";
      for (const line of stripInlineMarkdownForWidth(cell).split("\n")) {
        widest = Math.max(widest, measurePlainLineUnits(line.trim()) * bodyCharWidth + chromeWidth);
      }
    }
    return Math.min(maxWidth, Math.max(minWidth, Math.ceil(widest)));
  });
}

function collectReferenceDefinitions(markdown: string, lines: ReadonlyArray<string>): string[] {
  if (!markdown.includes("]:")) return [];
  const refDefs: string[] = [];
  let fence: string | null = null;
  for (const line of lines) {
    if (fence !== null) {
      if (closingFenceMatches(line, fence)) fence = null;
      continue;
    }
    const open = matchOpeningFence(line);
    if (open) {
      fence = open.marker;
      continue;
    }
    if (REFERENCE_DEF.test(line)) refDefs.push(line);
  }
  return refDefs;
}

function isTableStart(lines: ReadonlyArray<string>, index: number): boolean {
  if (index + 1 >= lines.length) return false;
  const line = lines[index]!;
  const next = lines[index + 1]!;
  return (
    !/^[ \t]/.test(line) &&
    !TABLE_BLOCK_BREAK.test(line) &&
    matchOpeningFence(next) === null &&
    TABLE_DELIMITER.test(next) &&
    (hasUnescapedPipe(line) || hasUnescapedPipe(next)) &&
    countTableColumns(line) === countTableColumns(next)
  );
}

function consumeTableEndIndex(lines: ReadonlyArray<string>, startIndex: number): number {
  let j = startIndex + 2;
  while (j < lines.length) {
    const row = lines[j]!;
    if (
      row.trim().length === 0 ||
      matchOpeningFence(row) !== null ||
      TABLE_BLOCK_BREAK.test(row) ||
      !hasUnescapedPipe(row)
    ) {
      break;
    }
    j += 1;
  }
  return j;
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
  const refDefs = collectReferenceDefinitions(markdown, lines);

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
    const open = matchOpeningFence(line);
    if (open) {
      fence = open.marker;
      buffer.push(line);
      continue;
    }

    if (isTableStart(lines, i)) {
      flushMarkdown();
      foundTable = true;
      const end = consumeTableEndIndex(lines, i);
      segments.push({ kind: "table", text: lines.slice(i, end).join("\n"), line: i });
      i = end - 1;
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

/**
 * Splits top-level GFM tables and top-level fenced code blocks out of markdown so native surfaces
 * can frame both with the active surface style while keeping nested list fences inline.
 */
export function splitMarkdownSurfaceBlocks(
  markdown: string,
): ReadonlyArray<MarkdownSurfaceSegment> {
  if (!markdown.includes("|") && !markdown.includes("```") && !markdown.includes("~~~")) {
    return [{ kind: "markdown", text: markdown, line: 0 }];
  }
  const lines = markdown.split(/\r?\n/);
  const refDefs = collectReferenceDefinitions(markdown, lines);

  const segments: MarkdownSurfaceSegment[] = [];
  let buffer: string[] = [];
  let bufferStart = 0;
  let nestedFence: string | null = null;
  let listIndent: number | null = null;
  let foundSurface = false;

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

    if (nestedFence !== null) {
      if (closingFenceMatches(line, nestedFence)) nestedFence = null;
      buffer.push(line);
      continue;
    }

    const open = matchOpeningFence(line);
    if (open) {
      if (listIndent !== null && open.indent >= listIndent) {
        nestedFence = open.marker;
        buffer.push(line);
        continue;
      }
      flushMarkdown();
      foundSurface = true;
      listIndent = null;
      const codeStart = i;
      let j = i + 1;
      while (j < lines.length) {
        if (closingFenceMatches(lines[j]!, open.marker)) {
          j += 1;
          break;
        }
        j += 1;
      }
      segments.push({ kind: "code", text: lines.slice(codeStart, j).join("\n"), line: codeStart });
      i = j - 1;
      continue;
    }

    if (isTableStart(lines, i)) {
      flushMarkdown();
      foundSurface = true;
      listIndent = null;
      const end = consumeTableEndIndex(lines, i);
      segments.push({ kind: "table", text: lines.slice(i, end).join("\n"), line: i });
      i = end - 1;
      continue;
    }

    const listMatch = LIST_ITEM_OPEN.exec(line);
    if (listMatch) {
      listIndent = listMatch[1]!.length;
    } else if (line.trim().length > 0) {
      const leadingSpaces = line.length - line.trimStart().length;
      if (listIndent !== null && leadingSpaces < listIndent && !line.startsWith("\t")) {
        listIndent = null;
      }
    }

    buffer.push(line);
  }

  if (!foundSurface) {
    return [{ kind: "markdown", text: markdown, line: 0 }];
  }
  flushMarkdown();
  if (refDefs.length === 0) return segments;
  const refBlock = refDefs.join("\n");
  return segments.map((segment) =>
    segment.kind !== "code" &&
    segment.text.includes("[") &&
    !refDefs.every((def) => segment.text.includes(def))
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

function opaqueHex(color: string, fallback: string): string {
  const channels = parseRgbChannels(color);
  return channels ? channelsToHex(channels) : fallback;
}

function ensureReadableFill(fill: string, foreground: string, minimum = 4.5): string {
  return themeColorContrastRatio(foreground, fill) >= minimum
    ? fill
    : themeColorWithContrast(fill, foreground, minimum);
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
  const primary = colors["--color-primary"];
  const primaryForeground = colors["--color-primary-foreground"];
  const grouped = colors["--color-grouped-card"];
  const bubble = colors["--color-user-bubble"];
  const defaultComposer = flattenThemeColor(colors["--color-composer-surface"], canvas);
  const destructiveBase = opaqueHex(colors["--color-danger-border"], "#e5484d");
  const canvasOklch = hexToOklch(canvas);
  const ssBackground = dark ? shiftOklch(canvas, { lMin: 0.195734 }) : canvas;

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
    readonly shadow?: SurfaceShadowToken | null;
    readonly shadows?: ReadonlyArray<SurfaceShadowToken>;
  }): SurfaceTokens => ({
    backgroundColor: options.backgroundColor,
    borderColor: options.borderColor,
    borderTopColor: options.borderTopColor ?? options.borderColor,
    fillColors: options.fillColors ?? [options.backgroundColor, options.backgroundColor],
    ...(options.fillLocations ? { fillLocations: options.fillLocations } : {}),
    rimColors: options.rimColors ?? null,
    topHighlightColor: null,
    shadow: options.shadow ?? options.shadows?.[options.shadows.length - 1] ?? null,
    ...(options.shadows ? { shadows: options.shadows } : {}),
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

  const codeBlockHeaderOverlay = dark ? "rgba(255, 255, 255, 0.024)" : "rgba(0, 0, 0, 0.018)";
  const codeBlockHeaderDivider = dark ? "rgba(255, 255, 255, 0.055)" : "rgba(0, 0, 0, 0.05)";
  const activeSlotBg = dark ? "rgba(255, 255, 255, 0.12)" : "rgba(0, 0, 0, 0.08)";
  const pillMutedFg = themeColorWithAlpha(foreground, 0.52);

  const standardComposerTop = dark
    ? shiftOklch(defaultComposer, { dl: 0.017 })
    : shiftOklch(canvas, { dl: 0.03, lMax: 1 });
  const standardComposerBottom = dark
    ? defaultComposer
    : shiftOklch(canvas, { dl: 0.012, lMax: 0.985 });
  const standardComposerBorder = dark ? "transparent" : "rgba(0, 0, 0, 0.055)";

  switch (style) {
    case "gradient-rim": {
      const cardTop = dark ? mix(grouped, "#ffffff", 0.03) : mix(grouped, "#ffffff", 0.35);
      const cardBottom = grouped;
      const panelRim: readonly [string, string] = dark
        ? ["rgba(255, 255, 255, 0.08)", "rgba(255, 255, 255, 0.012)"]
        : ["rgba(0, 0, 0, 0.05)", "rgba(0, 0, 0, 0.008)"];
      const panelShadow = makeShadow(3, 9, dark ? 0.35 : 0.07, 3);
      const composerShadows = [
        makeShadow(1, 2, dark ? 0.3 : 0.063, 1),
        makeShadow(3, 10, dark ? 0.22 : 0.043, 3),
      ] as const;

      const tableTop = dark ? mix(canvas, "#000000", 0.14) : mix(canvas, "#000000", 0.045);
      const tableBottom = mix(canvas, "#000000", 0.02);
      const tableFill = dark ? mix(canvas, "#000000", 0.08) : mix(canvas, "#000000", 0.032);
      const tableHeaderFill = dark
        ? mix(tableFill, "#ffffff", 0.028)
        : mix(tableFill, "#000000", 0.02);
      const tableHeaderOverlay = dark ? "rgba(255, 255, 255, 0.028)" : "rgba(0, 0, 0, 0.02)";
      const wellRim: readonly [string, string] = dark
        ? ["rgba(0, 0, 0, 0.6)", "rgba(255, 255, 255, 0.16)"]
        : ["rgba(0, 0, 0, 0.27)", "rgba(0, 0, 0, 0.1)"];

      const bubbleWellTop = shiftOklch(bubble, { dl: dark ? -0.032 : -0.03, lMin: 0 });
      const bubbleWellBottom = shiftOklch(bubble, { dl: -0.012, lMin: 0 });
      const bubbleWellBg = shiftOklch(bubble, { dl: dark ? -0.022 : -0.02, lMin: 0 });
      const bubbleWellRim: readonly [string, string] = dark
        ? [
            shiftOklch(bubbleWellTop, { dl: -0.052, lMin: 0 }),
            shiftOklch(bubbleWellBottom, { dl: 0.155, lMax: 1 }),
          ]
        : wellRim;

      const raisedRim: readonly [string, string] = dark
        ? ["rgba(255, 255, 255, 0.22)", "rgba(255, 255, 255, 0.02)"]
        : ["rgba(0, 0, 0, 0.133)", "rgba(0, 0, 0, 0.012)"];
      const pillBg = dark ? mix(canvas, "#000000", 0.36) : mix(canvas, "#000000", 0.055);
      const pillShadow = makeShadow(1, 3, dark ? 0.33 : 0.067, 1);

      const raisedBg = dark
        ? shiftOklch(ssBackground, { dl: 0.039 })
        : shiftOklch(canvas, { dl: 0.03, lMax: 1 });
      const raisedShadow = makeShadow(1, 2, dark ? 0.275 : 0.055, 1);

      const litBg = ensureReadableFill(primary, primaryForeground);
      const litRim: readonly [string, string] = [
        mix(litBg, "#ffffff", dark ? 0.65 : 0.55),
        "rgba(255, 255, 255, 0)",
      ];
      const litShadow = makeShadow(1, 2, dark ? 0.22 : 0.043, 1);

      const destructiveBg = ensureReadableFill(destructiveBase, "#ffffff");
      const destructiveRim: readonly [string, string] = [
        mix(destructiveBg, "#ffffff", 0.55),
        themeColorWithAlpha(destructiveBg, 0),
      ];

      const rimFallback = line(dark ? 0.1 : 0.08);
      const wellSurface = surface({
        backgroundColor: tableFill,
        borderColor: rimFallback,
        borderTopColor: wellRim[0],
        fillColors: [tableTop, tableBottom],
        rimColors: wellRim,
      });

      return {
        card: surface({
          backgroundColor: cardBottom,
          borderColor: "transparent",
          fillColors: [cardTop, cardBottom],
        }),
        panel: surface({
          backgroundColor: cardBottom,
          borderColor: dark ? "rgba(255, 255, 255, 0.05)" : "rgba(0, 0, 0, 0.035)",
          borderTopColor: panelRim[0],
          fillColors: [cardTop, cardBottom],
          rimColors: panelRim,
          shadow: panelShadow,
        }),
        composer: surface({
          backgroundColor: standardComposerBottom,
          borderColor: standardComposerBorder,
          fillColors: [standardComposerTop, standardComposerBottom],
          shadows: composerShadows,
        }),
        bubble: surface({
          backgroundColor: bubble,
          borderColor: "transparent",
          fillColors: [dark ? mix(bubble, "#ffffff", 0.04) : mix(bubble, "#ffffff", 0.35), bubble],
        }),
        tableSurface: wellSurface,
        codeBlockSurface: wellSurface,
        bubbleWellSurface: surface({
          backgroundColor: bubbleWellBg,
          borderColor: rimFallback,
          borderTopColor: bubbleWellRim[0],
          fillColors: [bubbleWellTop, bubbleWellBottom],
          rimColors: bubbleWellRim,
        }),
        lit: surface({
          backgroundColor: litBg,
          borderColor: rimFallback,
          borderTopColor: litRim[0],
          rimColors: litRim,
          shadow: litShadow,
        }),
        litForegroundColor: themeColorWithContrast(primaryForeground, litBg),
        raised: surface({
          backgroundColor: raisedBg,
          borderColor: rimFallback,
          borderTopColor: raisedRim[0],
          rimColors: raisedRim,
          shadow: raisedShadow,
        }),
        raisedForegroundColor: themeColorWithContrast(foreground, raisedBg),
        destructive: surface({
          backgroundColor: destructiveBg,
          borderColor: rimFallback,
          borderTopColor: destructiveRim[0],
          rimColors: destructiveRim,
          shadow: litShadow,
        }),
        destructiveForegroundColor: "#ffffff",
        codeBlockHeaderOverlay,
        codeBlockHeaderDivider,
        pill: {
          surface: surface({
            backgroundColor: pillBg,
            borderColor: rimFallback,
            borderTopColor: raisedRim[0],
            rimColors: raisedRim,
            shadow: pillShadow,
          }),
          foregroundColor: foreground,
          iconColor: mutedIcon,
          mutedForegroundColor: pillMutedFg,
          stopColor: dangerForeground,
          activeSlotBackground: activeSlotBg,
        },
        shadowOpacity: composerShadows[0].opacity,
        table: table(
          tableFill,
          tableHeaderFill,
          tableHeaderOverlay,
          0.08,
          dark ? 0.055 : 0.04,
          true,
          false,
        ),
      };
    }

    case "flat": {
      const flatHigh = dark
        ? shiftOklch(ssBackground, { dl: 0.073, lMin: 0.268734 })
        : canvasOklch.l < 0.975
          ? shiftOklch(canvas, { dl: 0.03, lMax: 1 })
          : shiftOklch(canvas, { dl: -0.025 });
      const flatMiddle = dark
        ? shiftOklch(ssBackground, { dl: 0.026 })
        : shiftOklch(canvas, { dl: -0.04 });
      const flatPill = dark
        ? shiftOklch(ssBackground, { dl: -0.037, lMin: 0 })
        : shiftOklch(canvas, { dl: -0.06 });
      const flatHeader = dark ? flatHigh : shiftOklch(canvas, { dl: 0.03, lMax: 1 });
      const hairline = line(0.1);

      const bubbleWellBg = dark
        ? shiftOklch(flatHigh, { dl: 0.026, lMax: 1 })
        : hexToOklch(flatHigh).l >= 0.985
          ? shiftOklch(flatHigh, { dl: -0.028 })
          : shiftOklch(flatHigh, { dl: 0.026, lMax: 1 });

      const rawLit = dark
        ? shiftOklch(primary, { dl: -0.012, lMin: 0 })
        : shiftOklch(primary, { dl: 0.018, lMax: 1 });
      const litBg = ensureReadableFill(rawLit, primaryForeground);
      const destructiveBg = ensureReadableFill(
        shiftOklch(destructiveBase, { dl: -0.1, lMin: 0.32 }),
        "#ffffff",
      );

      return {
        card: surface({ backgroundColor: flatMiddle, borderColor: hairline }),
        panel: surface({ backgroundColor: flatHigh, borderColor: hairline }),
        composer: surface({ backgroundColor: flatHigh, borderColor: "transparent" }),
        bubble: surface({ backgroundColor: flatHigh, borderColor: "transparent" }),
        tableSurface: surface({ backgroundColor: flatMiddle, borderColor: hairline }),
        codeBlockSurface: surface({ backgroundColor: flatHigh, borderColor: "transparent" }),
        bubbleWellSurface: surface({ backgroundColor: bubbleWellBg, borderColor: hairline }),
        lit: surface({ backgroundColor: litBg, borderColor: "transparent" }),
        litForegroundColor: themeColorWithContrast(primaryForeground, litBg),
        raised: surface({ backgroundColor: flatHigh, borderColor: "transparent" }),
        raisedForegroundColor: themeColorWithContrast(foreground, flatHigh),
        destructive: surface({ backgroundColor: destructiveBg, borderColor: "transparent" }),
        destructiveForegroundColor: "#ffffff",
        codeBlockHeaderOverlay,
        codeBlockHeaderDivider,
        pill: {
          surface: surface({ backgroundColor: flatPill, borderColor: "transparent" }),
          foregroundColor: foreground,
          iconColor: mutedIcon,
          mutedForegroundColor: pillMutedFg,
          stopColor: dangerForeground,
          activeSlotBackground: activeSlotBg,
        },
        shadowOpacity: 0,
        table: table(flatMiddle, flatHeader, flatHeader, 0.1, 0.1, false, true),
      };
    }

    case "soft-gradient": {
      // On light #fcfcfc (L≈0.99), anchor Soft's gradient base to web's #f5f5f5 so rimless fills read cleanly.
      const softBase = dark
        ? ssBackground
        : canvasOklch.l >= 0.985
          ? shiftOklch(canvas, { dl: -0.02 })
          : canvas;
      const raisedTop = dark
        ? shiftOklch(softBase, { dl: 0.105 })
        : shiftOklch(softBase, { dl: 0.03, lMax: 1 });
      const raisedBottom = dark ? shiftOklch(softBase, { dl: 0.052 }) : softBase;
      const raisedMid = dark
        ? shiftOklch(softBase, { dl: 0.078 })
        : shiftOklch(softBase, { dl: 0.015, lMax: 1 });

      const pillTop = dark
        ? shiftOklch(softBase, { dl: 0.073 })
        : shiftOklch(softBase, { dl: 0.03, lMax: 1 });
      const pillBottom = dark
        ? shiftOklch(softBase, { dl: -0.032, lMin: 0 })
        : shiftOklch(softBase, { dl: -0.027 });
      const pillMid = dark ? shiftOklch(softBase, { dl: 0.02 }) : softBase;

      const litTop = dark
        ? shiftOklch(primary, { dl: 0.021, lMax: 1 })
        : shiftOklch(primary, { dl: 0.125, cScale: 0.35, lMax: 0.98 });
      const litBottom = dark
        ? shiftOklch(primary, { dl: -0.07, lMin: 0 })
        : shiftOklch(primary, { dl: 0.023, lMax: 0.98 });
      const litBg = ensureReadableFill(litBottom, primaryForeground);

      const destructiveTop = shiftOklch(destructiveBase, {
        dl: 0.029,
        lMax: 0.55,
        cScale: 0.833,
        dh: -4.399,
      });
      const destructiveBottom = shiftOklch(destructiveBase, {
        dl: -0.076,
        lMax: 0.48,
        cScale: 0.944,
        dh: -1.58,
      });
      const destructiveBg = ensureReadableFill(destructiveBottom, "#ffffff");

      const bubbleWellTop = dark ? shiftOklch(softBase, { dl: 0.1835 }) : softBase;
      const bubbleWellBottom = dark
        ? shiftOklch(softBase, { dl: 0.1305 })
        : shiftOklch(softBase, { dl: -0.028 });
      const bubbleWellMid = dark
        ? shiftOklch(softBase, { dl: 0.157 })
        : shiftOklch(softBase, { dl: -0.014 });

      const softShadow = makeShadow(1, 2, dark ? 0.35 : 0.071, 2);
      const raisedSurface = surface({
        backgroundColor: raisedMid,
        borderColor: "transparent",
        fillColors: [raisedTop, raisedBottom],
        shadow: softShadow,
      });
      const shadowlessWellSurface = surface({
        backgroundColor: raisedMid,
        borderColor: "transparent",
        fillColors: [raisedTop, raisedBottom],
      });

      return {
        card: raisedSurface,
        panel: raisedSurface,
        composer: raisedSurface,
        bubble: shadowlessWellSurface,
        tableSurface: shadowlessWellSurface,
        codeBlockSurface: shadowlessWellSurface,
        bubbleWellSurface: surface({
          backgroundColor: bubbleWellMid,
          borderColor: "transparent",
          fillColors: [bubbleWellTop, bubbleWellBottom],
        }),
        lit: surface({
          backgroundColor: litBg,
          borderColor: "transparent",
          fillColors: [litTop, litBottom],
          shadow: softShadow,
        }),
        litForegroundColor: themeColorWithContrast(primaryForeground, litBg),
        raised: raisedSurface,
        raisedForegroundColor: themeColorWithContrast(foreground, raisedMid),
        destructive: surface({
          backgroundColor: destructiveBg,
          borderColor: "transparent",
          fillColors: [destructiveTop, destructiveBottom],
          shadow: softShadow,
        }),
        destructiveForegroundColor: "#ffffff",
        codeBlockHeaderOverlay,
        codeBlockHeaderDivider,
        pill: {
          surface: surface({
            backgroundColor: pillMid,
            borderColor: "transparent",
            fillColors: [pillTop, pillBottom],
            shadow: softShadow,
          }),
          foregroundColor: foreground,
          iconColor: mutedIcon,
          mutedForegroundColor: pillMutedFg,
          stopColor: dangerForeground,
          activeSlotBackground: activeSlotBg,
        },
        shadowOpacity: softShadow.opacity,
        table: table(
          raisedMid,
          raisedTop,
          "transparent",
          dark ? 0.07 : 0.055,
          dark ? 0.055 : 0.045,
          true,
          false,
        ),
      };
    }

    case "aqua-gloss-full":
    case "aqua-blue": {
      const glossLocations = [0, 0.5, 0.5, 1] as const;
      const aquaBase = dark
        ? ssBackground
        : canvasOklch.l >= 0.985
          ? shiftOklch(canvas, { dl: -0.02 })
          : canvas;
      const containerTop = dark
        ? shiftOklch(aquaBase, { dl: 0.065 })
        : shiftOklch(aquaBase, { dl: 0.03, lMax: 1 });
      const containerBottom = dark ? shiftOklch(aquaBase, { dl: 0.04 }) : aquaBase;
      const containerMid = dark
        ? shiftOklch(aquaBase, { dl: 0.052 })
        : shiftOklch(aquaBase, { dl: 0.015, lMax: 1 });

      const containerShadow = makeShadow(1, 2, dark ? 0.4 : 0.082, 2);
      const pillShadow = makeShadow(1, 3, dark ? 0.55 : 0.12, 2);
      const wellRim: readonly [string, string] = dark
        ? ["rgba(255, 255, 255, 0.09)", "rgba(255, 255, 255, 0.04)"]
        : ["rgba(0, 0, 0, 0.09)", "rgba(0, 0, 0, 0.06)"];

      const raisedFillColors = dark
        ? [
            shiftOklch(aquaBase, { dl: 0.153, cScale: 0.35 }),
            shiftOklch(aquaBase, { dl: 0.105 }),
            shiftOklch(aquaBase, { dl: 0.031 }),
            shiftOklch(aquaBase, { dl: 0.073 }),
          ]
        : [
            shiftOklch(aquaBase, { dl: 0.03, lMax: 1 }),
            aquaBase,
            shiftOklch(aquaBase, { dl: -0.042 }),
            shiftOklch(aquaBase, { dl: -0.018 }),
          ];
      const raisedBg = raisedFillColors[3]!;

      const destructiveFillColors = [
        shiftOklch(destructiveBase, { dl: 0.069, lMax: 0.55, cScale: 0.795, dh: -1.176 }),
        shiftOklch(destructiveBase, { dl: 0.005, lMax: 0.51, cScale: 0.91, dh: -0.566 }),
        shiftOklch(destructiveBase, { dl: -0.086, lMax: 0.44, cScale: 0.967, dh: 0.842 }),
        shiftOklch(destructiveBase, { dl: -0.028, lMax: 0.49, cScale: 0.894, dh: -0.252 }),
      ];
      const destructiveBg = ensureReadableFill(destructiveFillColors[2]!, "#ffffff");

      const bubbleWellTop = dark ? shiftOklch(aquaBase, { dl: 0.1175 }) : aquaBase;
      const bubbleWellBottom = dark
        ? shiftOklch(aquaBase, { dl: 0.0925 })
        : shiftOklch(aquaBase, { dl: -0.028 });
      const bubbleWellMid = dark
        ? shiftOklch(aquaBase, { dl: 0.105 })
        : shiftOklch(aquaBase, { dl: -0.014 });

      const containerSurface = surface({
        backgroundColor: containerMid,
        borderColor: "transparent",
        fillColors: [containerTop, containerBottom],
        shadow: containerShadow,
      });
      const wellSurface = surface({
        backgroundColor: containerMid,
        borderColor: wellRim[0],
        borderTopColor: wellRim[0],
        fillColors: [containerTop, containerBottom],
        rimColors: wellRim,
      });

      const isAccent = style === "aqua-blue";
      let litFillColors: ReadonlyArray<string>;
      let litBg: string;
      let litForegroundColor: string;
      let pillFillColors: ReadonlyArray<string>;
      let pillBg: string;
      let primaryFill: string | undefined;
      let selectionFill: string | undefined;

      if (isAccent) {
        const accentOklch = hexToOklch(accent);
        const isDefaultBlue =
          accent.toLowerCase() === "#346bf1" || accent.toLowerCase() === "#1b4ed8";
        const aquaRingSource = accentOklch.c < 0.02 ? hexToOklch("#346bf1") : accentOklch;
        const aquaHueOffset = accentOklch.c < 0.02 || isDefaultBlue ? 0 : 16;
        const aquaRing = shiftOklchColor(aquaRingSource, {
          lMax: 0.55,
          cMin: 0.14,
          dh: aquaHueOffset,
        });
        litFillColors = [
          oklchToHex(shiftOklchColor(aquaRing, { dl: 0.01, cScale: 0.562, dh: -20.792 })),
          oklchToHex(shiftOklchColor(aquaRing, { dl: -0.04, cScale: 1.005, dh: -17.959 })),
          oklchToHex(shiftOklchColor(aquaRing, { dl: -0.13, cScale: 1.257, dh: -13.96 })),
          oklchToHex(shiftOklchColor(aquaRing, { dl: -0.07, cScale: 1.124, dh: -16.183 })),
        ];
        pillFillColors = [
          oklchToHex(shiftOklchColor(aquaRing, { dl: -0.01, cScale: 0.852, dh: -19.055 })),
          oklchToHex(shiftOklchColor(aquaRing, { dl: -0.07, cScale: 1.218, dh: -15.644 })),
          oklchToHex(shiftOklchColor(aquaRing, { dl: -0.18, cScale: 1.354, dh: -11.766 })),
          oklchToHex(shiftOklchColor(aquaRing, { dl: -0.11, cScale: 1.295, dh: -13.81 })),
        ];
        primaryFill = ensureReadableFill(litFillColors[3]!, "#ffffff");
        litBg = primaryFill;
        litForegroundColor = "#ffffff";
        pillBg = ensureReadableFill(pillFillColors[3]!, "#ffffff");
        selectionFill = mix(containerMid, primaryFill, dark ? 0.22 : 0.14);
      } else {
        litFillColors = dark
          ? [
              shiftOklch(primary, { dl: 0.045, lMax: 1 }),
              shiftOklch(primary, { dl: 0.006, lMax: 1 }),
              shiftOklch(primary, { dl: -0.085, lMin: 0 }),
              shiftOklch(primary, { dl: -0.024, lMin: 0 }),
            ]
          : [
              shiftOklch(primary, { dl: 0.168, lMax: 0.6, cScale: 0.8 }),
              shiftOklch(primary, { dl: 0.125, lMax: 0.56, cScale: 0.8 }),
              shiftOklch(primary, { dl: 0.023, lMax: 0.98 }),
              shiftOklch(primary, { dl: 0.092, lMax: 0.98 }),
            ];
        litBg = ensureReadableFill(litFillColors[2]!, primaryForeground);
        litForegroundColor = themeColorWithContrast(primaryForeground, litBg);
        pillFillColors = dark
          ? [
              shiftOklch(aquaBase, { dl: 0.089 }),
              shiftOklch(aquaBase, { dl: 0.022 }),
              shiftOklch(aquaBase, { dl: -0.081, lMin: 0 }),
              shiftOklch(aquaBase, { dl: -0.037, lMin: 0 }),
            ]
          : [
              shiftOklch(aquaBase, { dl: 0.03, lMax: 1 }),
              shiftOklch(aquaBase, { dl: -0.009 }),
              shiftOklch(aquaBase, { dl: -0.06 }),
              shiftOklch(aquaBase, { dl: -0.039 }),
            ];
        pillBg = pillFillColors[2]!;
      }

      return {
        card: containerSurface,
        panel: containerSurface,
        composer: surface({
          backgroundColor: standardComposerBottom,
          borderColor: standardComposerBorder,
          fillColors: [standardComposerTop, standardComposerBottom],
          shadow: containerShadow,
        }),
        bubble: surface({
          backgroundColor: containerMid,
          borderColor: "transparent",
          fillColors: [containerTop, containerBottom],
        }),
        tableSurface: wellSurface,
        codeBlockSurface: wellSurface,
        bubbleWellSurface: surface({
          backgroundColor: bubbleWellMid,
          borderColor: wellRim[0],
          borderTopColor: wellRim[0],
          fillColors: [bubbleWellTop, bubbleWellBottom],
          rimColors: wellRim,
        }),
        lit: surface({
          backgroundColor: litBg,
          borderColor: "transparent",
          fillColors: litFillColors,
          fillLocations: glossLocations,
          shadow: containerShadow,
        }),
        litForegroundColor,
        raised: surface({
          backgroundColor: raisedBg,
          borderColor: "transparent",
          fillColors: raisedFillColors,
          fillLocations: glossLocations,
          shadow: containerShadow,
        }),
        raisedForegroundColor: themeColorWithContrast(foreground, raisedBg),
        destructive: surface({
          backgroundColor: destructiveBg,
          borderColor: "transparent",
          fillColors: destructiveFillColors,
          fillLocations: glossLocations,
          shadow: containerShadow,
        }),
        destructiveForegroundColor: "#ffffff",
        codeBlockHeaderOverlay,
        codeBlockHeaderDivider,
        pill: {
          surface: surface({
            backgroundColor: pillBg,
            borderColor: "transparent",
            fillColors: pillFillColors,
            fillLocations: glossLocations,
            shadow: pillShadow,
          }),
          foregroundColor: isAccent ? "#ffffff" : foreground,
          iconColor: isAccent ? "#ffffff" : mutedIcon,
          mutedForegroundColor: isAccent ? "rgba(255, 255, 255, 0.64)" : pillMutedFg,
          stopColor: isAccent ? "#ff6b6b" : dangerForeground,
          activeSlotBackground: isAccent ? "rgba(255, 255, 255, 0.18)" : activeSlotBg,
        },
        shadowOpacity: containerShadow.opacity,
        ...(primaryFill ? { primaryFill } : {}),
        ...(selectionFill ? { selectionFill } : {}),
        table: table(
          containerMid,
          containerTop,
          "transparent",
          dark ? 0.09 : 0.075,
          dark ? 0.06 : 0.05,
          true,
          false,
        ),
      };
    }

    case "gradient-rim-everywhere": {
      const raised = dark
        ? shiftOklch(ssBackground, { dl: 0.065 })
        : shiftOklch(canvas, { dl: 0.03, lMax: 1 });
      const pillBg = dark
        ? shiftOklch(ssBackground, { dl: -0.032, lMin: 0 })
        : shiftOklch(canvas, { dl: -0.018 });
      const fadingRim: readonly [string, string] = dark
        ? ["rgba(255, 255, 255, 0.22)", "rgba(255, 255, 255, 0.02)"]
        : ["rgba(0, 0, 0, 0.133)", "rgba(0, 0, 0, 0.012)"];
      const rimBorder = dark ? "rgba(255, 255, 255, 0.11)" : "rgba(0, 0, 0, 0.08)";
      const topRim = fadingRim[0];

      const bubbleWellBg = dark
        ? shiftOklch(raised, { dl: 0.048, lMax: 1 })
        : hexToOklch(raised).l >= 0.985
          ? shiftOklch(raised, { dl: -0.028 })
          : shiftOklch(raised, { dl: 0.028, lMax: 1 });

      const rawLit = dark
        ? shiftOklch(primary, { dl: -0.006, lMin: 0 })
        : shiftOklch(primary, { dl: 0.009, lMax: 1 });
      const litBg = ensureReadableFill(rawLit, primaryForeground);
      const litRim: readonly [string, string] = dark
        ? [shiftOklch(primary, { dl: 0.045, lMax: 1 }), "rgba(255, 255, 255, 0)"]
        : [shiftOklch(primary, { dl: 0.832, cScale: 0.35, lMax: 1 }), "rgba(0, 0, 0, 0)"];

      const rawDestructive = shiftOklch(destructiveBase, {
        dl: -0.04,
        lMax: 0.55,
        cScale: 0.945,
        dh: -3.934,
      });
      const destructiveBg = ensureReadableFill(rawDestructive, "#ffffff");
      const destructiveRim: readonly [string, string] = [
        shiftOklch(destructiveBase, { dl: 0.172, lMax: 0.55, cScale: 0.438, dh: -3.603 }),
        themeColorWithAlpha(destructiveBg, 0),
      ];

      const rimmedSurface = surface({
        backgroundColor: raised,
        borderColor: rimBorder,
        borderTopColor: topRim,
        rimColors: fadingRim,
      });

      return {
        card: rimmedSurface,
        panel: rimmedSurface,
        composer: rimmedSurface,
        bubble: surface({
          backgroundColor: raised,
          borderColor: "transparent",
        }),
        tableSurface: rimmedSurface,
        codeBlockSurface: rimmedSurface,
        bubbleWellSurface: surface({
          backgroundColor: bubbleWellBg,
          borderColor: rimBorder,
          borderTopColor: topRim,
          rimColors: fadingRim,
        }),
        lit: surface({
          backgroundColor: litBg,
          borderColor: rimBorder,
          borderTopColor: litRim[0],
          rimColors: litRim,
        }),
        litForegroundColor: themeColorWithContrast(primaryForeground, litBg),
        raised: rimmedSurface,
        raisedForegroundColor: themeColorWithContrast(foreground, raised),
        destructive: surface({
          backgroundColor: destructiveBg,
          borderColor: rimBorder,
          borderTopColor: destructiveRim[0],
          rimColors: destructiveRim,
        }),
        destructiveForegroundColor: "#ffffff",
        codeBlockHeaderOverlay,
        codeBlockHeaderDivider,
        pill: {
          surface: surface({
            backgroundColor: pillBg,
            borderColor: rimBorder,
            borderTopColor: topRim,
            rimColors: fadingRim,
          }),
          foregroundColor: foreground,
          iconColor: mutedIcon,
          mutedForegroundColor: pillMutedFg,
          stopColor: dangerForeground,
          activeSlotBackground: activeSlotBg,
        },
        shadowOpacity: 0,
        table: table(
          raised,
          raised,
          "transparent",
          dark ? 0.14 : 0.11,
          dark ? 0.08 : 0.065,
          true,
          false,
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
