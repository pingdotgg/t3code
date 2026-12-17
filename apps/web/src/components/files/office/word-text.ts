// Adapted from opencode (MIT). Copyright (c) 2025 opencode. See LICENSE.opencode.
import {
  fontSizePxFromShorthand,
  glyphRunRect,
  textRunRect,
  type DisplayPage,
  type DisplayPrimitive,
  type GeoRect,
  type GlyphRunPrimitive,
  type TextRunPrimitive,
} from "@betteroffice/docx/layout/render";
import { wordLink } from "./links";
import { lineHeight, type WordSpan } from "./word-protocol";

/** Measures text in the layer's font. */
export type TextMeasure = {
  /** The natural width of `text` at a font size of 1. */
  readonly width: (text: string) => number;
  /** The font's ascent and descent, at a font size of 1. */
  readonly ascent: number;
  readonly descent: number;
};

/**
 * Builds a page's text layer from its display list: its header, body, notes and footer in reading order. Each glyph
 * run's text sits over its painted glyphs, merged with its neighbours on the line while their text runs on, so
 * selection, find and screen readers see whole words and lines.
 */
export function pageText(page: DisplayPage, measure: TextMeasure): WordSpan[] {
  const body = page.primitives.slice(
    Math.min(page.watermarkPrimitiveCount ?? 0, page.primitives.length),
  );
  const notes = (page.noteAreas ?? []).map((area) => area.primitives ?? []);

  return [page.header?.primitives ?? [], body, ...notes, page.footer?.primitives ?? []].flatMap(
    (region) => regionText(region, page, measure),
  );
}

/**
 * The page and height of the first body text at or after a document position, such as a bookmark's: the heading a
 * table of contents entry points to. Undefined when no text follows it. A page whose content is not built yet is
 * built through `build` only when its body reaches the position.
 */
export function positionTarget(
  pages: readonly DisplayPage[],
  position: number,
  build: (index: number) => DisplayPage | undefined,
) {
  for (const [index, listed] of pages.entries()) {
    const page = listed.unbuilt
      ? (listed.positionSpan?.[1] ?? -1) >= position
        ? build(index)
        : undefined
      : listed;
    const first = page && bodyAfter(page, position);

    if (first) return { index, y: first.y };
  }

  return undefined;
}

function bodyAfter(page: DisplayPage, position: number) {
  let first: { start: number; y: number } | undefined;
  for (const primitive of page.primitives) {
    if (primitive.kind !== "text" && primitive.kind !== "glyphRun") continue;
    const start = primitive.docStart;
    if (start === undefined || !(start >= position) || (first && start >= first.start)) continue;
    const piece = toPiece(primitive);
    if (!piece) continue;
    first = { start, y: piece.rect.y };
    if (start === position) break;
  }
  return first;
}

type Piece = {
  readonly text: string;
  readonly rect: GeoRect;
  readonly baseline: number;
  readonly size: number;
  readonly dir: "ltr" | "rtl";
  readonly href: string | undefined;
  readonly title: string | undefined;
  readonly rotation: number;
  readonly line: string;
  readonly paragraph: string | undefined;
  /** A list item's number or bullet, which Word follows with a tab. */
  readonly marker: boolean;
  readonly start: number | undefined;
  readonly end: number | undefined;
  readonly order: number | undefined;
  /** The logical order after the piece's last run. */
  readonly orderEnd: number | undefined;
};

function regionText(
  primitives: readonly DisplayPrimitive[],
  page: DisplayPage,
  measure: TextMeasure,
): WordSpan[] {
  const lines = primitives
    .flatMap((primitive) => {
      const piece = toPiece(primitive);

      return piece ? [piece] : [];
    })
    .reduce<Piece[][]>((groups, piece) => {
      const line = groups.at(-1);
      const first = line?.[0];

      if (
        line &&
        first &&
        first.line === piece.line &&
        Math.abs(first.baseline - piece.baseline) < first.size * 0.6
      ) {
        line.push(piece);

        return groups;
      }

      groups.push([piece]);

      return groups;
    }, [])
    .map((line) => mergeLine(logical(line)));

  return lines.flatMap((line, index) => {
    const next = lines[index + 1]?.[0];
    const last = line.at(-1);
    // A line that wraps inside its paragraph runs on into the next: copied text joins them as one paragraph.
    const wraps = !!next && !!last && follows(last, next);

    return line.map((piece, at) => {
      const following = line[at + 1];

      if (!following) return toSpan(piece, page, measure, wraps ? undefined : "br");

      return toSpan(piece, page, measure, separated(piece, following) ? "tab" : undefined);
    });
  });
}

/** Neighbours on a line with a gap between them and no space on either side of it read as separate words. */
function separated(previous: Piece, next: Piece) {
  if (/\s$/u.test(previous.text) || /^\s/u.test(next.text)) return false;

  // A number's painted width runs up to its text, over the tab between them.
  if (previous.marker) return true;

  const gap = Math.max(
    next.rect.x - (previous.rect.x + previous.rect.w),
    previous.rect.x - (next.rect.x + next.rect.w),
  );

  return gap > next.size * 0.35;
}

function toPiece(primitive: DisplayPrimitive): Piece | undefined {
  if (primitive.kind === "glyphRun") return glyphPiece(primitive);

  if (primitive.kind === "text") return textPiece(primitive);

  return undefined;
}

function glyphPiece(primitive: GlyphRunPrimitive): Piece | undefined {
  if (!primitive.text || primitive.glyphs.length === 0 || primitive.decorative) return undefined;

  // Marks sit off the baseline with no advance; the first glyph that advances sits on it.
  const base = primitive.glyphs.find((glyph) => glyph.advance) ?? primitive.glyphs[0];

  return {
    ...common(primitive),
    text: primitive.text,
    rect: glyphRunRect(primitive),
    baseline: base?.y ?? 0,
    size: primitive.size,
  };
}

function textPiece(primitive: TextRunPrimitive): Piece | undefined {
  if (!primitive.text || primitive.decorative) return undefined;

  return {
    ...common(primitive),
    text: primitive.text,
    rect: textRunRect(primitive),
    baseline: primitive.baselineY,
    size: fontSizePxFromShorthand(primitive.font),
  };
}

function common(primitive: GlyphRunPrimitive | TextRunPrimitive) {
  const link = wordLink(primitive.href);

  return {
    dir:
      primitive.rtl || (primitive.bidiLevel ?? 0) % 2 === 1 ? ("rtl" as const) : ("ltr" as const),
    href: link ? primitive.href : undefined,
    title:
      primitive.linkTitle ??
      primitive.tooltip ??
      (link?.kind === "external" ? link.url : undefined),
    rotation: primitive.rotationDeg ?? 0,
    line: `${primitive.blockKey ?? ""}|${primitive.lineIndex ?? ""}|${primitive.cell?.cellId ?? `${primitive.cell?.row ?? ""},${primitive.cell?.col ?? ""}`}`,
    paragraph: primitive.blockKey,
    marker: primitive.listMarker ?? false,
    start: primitive.docStart,
    end: primitive.docEnd,
    order: primitive.logicalOrder,
    orderEnd: primitive.logicalOrder === undefined ? undefined : primitive.logicalOrder + 1,
  };
}

/** A line paints right-to-left runs in visual order; document positions restore the order they are read in. */
function logical(line: Piece[]) {
  if (line.every((piece) => piece.start !== undefined))
    return line.toSorted((left, right) => (left.start ?? 0) - (right.start ?? 0));

  // Runs with no document positions, such as a text box's, still carry their reading order.
  if (line.every((piece) => piece.order !== undefined))
    return line.toSorted((left, right) => (left.order ?? 0) - (right.order ?? 0));

  return line;
}

/**
 * Joins pieces whose text runs on: same link, direction and size, next in the document and touching on the page. A wide
 * gap, such as a tab or a justified space, starts a new span, so each span's text stays close to its glyphs.
 */
function mergeLine(line: Piece[]) {
  return line.reduce<Piece[]>((merged, piece) => {
    const previous = merged.at(-1);

    if (!previous || !joins(previous, piece)) {
      merged.push(piece);

      return merged;
    }

    const left = Math.min(previous.rect.x, piece.rect.x);
    const right = Math.max(previous.rect.x + previous.rect.w, piece.rect.x + piece.rect.w);

    merged[merged.length - 1] = {
      ...previous,
      text: previous.text + piece.text,
      rect: { ...previous.rect, x: left, w: right - left },
      end: piece.end,
      orderEnd: piece.orderEnd,
    };

    return merged;
  }, []);
}

function joins(previous: Piece, piece: Piece) {
  if (previous.marker || piece.marker) return false;

  if (previous.href !== piece.href || previous.dir !== piece.dir || previous.title !== piece.title)
    return false;

  if (
    previous.rotation !== 0 ||
    piece.rotation !== 0 ||
    Math.abs(previous.size - piece.size) > 0.01
  )
    return false;

  if (!follows(previous, piece)) return false;

  const gap =
    piece.dir === "rtl"
      ? previous.rect.x - (piece.rect.x + piece.rect.w)
      : piece.rect.x - (previous.rect.x + previous.rect.w);

  return Math.abs(gap) < piece.size * 0.35;
}

/**
 * The engine numbers a text box paragraph's runs this far apart and counts code points within each. It gives a break
 * or tab a run of its own, even inside one `w:r`. This is undocumented, so check it when `@betteroffice/docx` moves.
 */
const runOrders = 1_000_000;

/** Next in reading order: by document position, or, for runs with none such as a text box's, by logical order. */
function follows(previous: Piece, next: Piece) {
  if (previous.end !== undefined) return next.start === previous.end;
  if (previous.orderEnd === undefined || next.order === undefined || next.start !== undefined)
    return false;

  // Later in the same run, or the start of the next one; a break or tab between them skips a run.
  return (
    next.paragraph === previous.paragraph &&
    next.order >= previous.orderEnd &&
    next.order <= (Math.floor(previous.orderEnd / runOrders) + 1) * runOrders
  );
}

function toSpan(
  piece: Piece,
  page: DisplayPage,
  measure: TextMeasure,
  after: WordSpan["after"],
): WordSpan {
  const natural = measure.width(piece.text);
  const stretch = natural > 0 && piece.rect.w > 0 ? piece.rect.w / (natural * piece.size) : 1;
  // The line box puts the baseline this many ems below its top.
  const above = (lineHeight + measure.ascent - measure.descent) / 2;
  const top = piece.baseline - piece.size * above;
  const width = piece.rect.w / piece.size;
  const middle = (piece.rect.y + piece.rect.h / 2 - top) / piece.size;

  // A rotated run turns about its painted box's centre; ems keep the turn in step with the page's scale.
  const rotation =
    piece.rotation === 0
      ? ""
      : `translate(${width / 2}em, ${middle}em) rotate(${piece.rotation}deg) translate(${-width / 2}em, ${-middle}em) `;

  return {
    text: piece.text,
    left: piece.rect.x / page.width,
    top: top / page.height,
    size: piece.size / page.width,
    transform: `${rotation}scaleX(${stretch})`,
    dir: piece.dir,
    link: wordLink(piece.href),
    title: piece.title,
    after,
  };
}
