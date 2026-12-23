import type {
  DisplayPage,
  DisplayPrimitive,
  GlyphRunPrimitive,
} from "@betteroffice/docx/layout/render";

/**
 * The page as the canvas paints it. The engine sets each glyph no bundled face has, such as Thai or Devanagari ones and
 * emoji, as a run of its own, which the canvas draws with the system's fonts. Neighbouring runs join here, so the
 * canvas shapes their text whole and marks join their letters. A run wider than the room the engine left it shrinks
 * into that room, rather than over the text after it.
 */
export function withWholeMissingGlyphs(
  page: DisplayPage,
  measure: OffscreenCanvasRenderingContext2D,
): DisplayPage {
  const regions = [
    page.primitives,
    page.header?.primitives,
    page.footer?.primitives,
    ...(page.noteAreas ?? []).map((area) => area.primitives),
  ];

  if (!regions.some((primitives) => primitives?.some(missing))) return page;

  const encoder = new TextEncoder();
  // Engine emits runs left to right; reverse them so RTL neighbours are in document order.
  const join = (primitives: readonly DisplayPrimitive[]) =>
    joinRuns(joinRuns(primitives, false).reverse(), true)
      .reverse()
      .map((p) => (missing(p) ? fitted(p, measure) : p));
  const joinRuns = (primitives: readonly DisplayPrimitive[], rtl: boolean) => {
    const joined: DisplayPrimitive[] = [];
    let active: GlyphRunPrimitive | undefined;
    let bytes = 0;

    for (const primitive of primitives) {
      const previous = joined.at(-1);
      const isKeycap =
        previous?.kind === "glyphRun" &&
        primitive.kind === "glyphRun" &&
        !missing(previous) &&
        keycap(previous, primitive);
      if (
        previous?.kind === "glyphRun" &&
        primitive.kind === "glyphRun" &&
        Boolean(previous.rtl) === rtl &&
        Boolean(primitive.rtl) === rtl &&
        (missing(previous) ? missing(primitive) || joins(previous, primitive) : isKeycap) &&
        continues(previous, primitive)
      ) {
        if (!active) {
          active = { ...previous, glyphs: [...previous.glyphs] };
          joined[joined.length - 1] = active;
          bytes = encoder.encode(previous.text).length;
        }

        // Emoji fonts such as Noto Color Emoji need U+FE0F to compose a keycap glyph.
        const added = isKeycap && primitive.text === "\u20E3" ? "\uFE0F\u20E3" : primitive.text;
        const prefixBytes = added === primitive.text ? 0 : 3;
        const glyphs = primitive.glyphs.map((g) => ({
          ...g,
          cluster: g.cluster + bytes + prefixBytes,
        }));
        if (rtl) active.glyphs.unshift(...glyphs);
        else active.glyphs.push(...glyphs);
        bytes += encoder.encode(added).length;
        // A split surrogate pair encodes as four bytes together, six as two replacement characters.
        if (/^[\uDC00-\uDFFF]/u.test(added) && /[\uD800-\uDBFF]$/u.test(active.text)) {
          bytes -= 2;
        }
        active.text += added;
        if (primitive.docEnd !== undefined) active.docEnd = primitive.docEnd;
      } else {
        active = undefined;
        joined.push(primitive);
      }
    }

    return joined;
  };

  // Watermark primitives lead the body and count apart, so they join apart.
  const marks = join(page.primitives.slice(0, page.watermarkPrimitiveCount ?? 0));

  return {
    ...page,
    primitives: [...marks, ...join(page.primitives.slice(page.watermarkPrimitiveCount ?? 0))],
    ...(page.watermarkPrimitiveCount === undefined
      ? {}
      : { watermarkPrimitiveCount: marks.length }),
    ...(page.header
      ? { header: { ...page.header, primitives: join(page.header.primitives) } }
      : {}),
    ...(page.footer
      ? { footer: { ...page.footer, primitives: join(page.footer.primitives) } }
      : {}),
    ...(page.noteAreas
      ? {
          noteAreas: page.noteAreas.map((area) =>
            area.primitives ? { ...area, primitives: join(area.primitives) } : area,
          ),
        }
      : {}),
  };
}

function missing(primitive: DisplayPrimitive | undefined): primitive is GlyphRunPrimitive {
  return primitive?.kind === "glyphRun" && primitive.glyphs.some((glyph) => !glyph.id);
}

/**
 * The engine sets zero-width joiners and variation selectors apart from the emoji or conjunct they belong to, and an
 * emoji half after a joiner too when a bundled face has it, as with ♀, ♂, ↔ and ↕ (with or without the joiner in
 * the same run). They join whatever their face.
 */
function joins(previous: GlyphRunPrimitive, next: DisplayPrimitive): next is GlyphRunPrimitive {
  return (
    next.kind === "glyphRun" &&
    (/^[\u200D\uFE0E\uFE0F]+$/u.test(next.text) ||
      /^\u200D\p{Extended_Pictographic}[\uFE0E\uFE0F]?$/u.test(next.text) ||
      (previous.text.endsWith("\u200D") &&
        /^\p{Extended_Pictographic}[\uFE0E\uFE0F]?$/u.test(next.text)))
  );
}

/** Bundled faces cover ASCII keycap bases but miss U+20E3, so join the pair across faces. */
function keycap(a: GlyphRunPrimitive, b: GlyphRunPrimitive) {
  return /^[0-9#*]$/u.test(a.text) && missing(b) && /^\uFE0F?\u20E3$/u.test(b.text);
}

/** Neighbours in the document on one baseline whose runs differ only in their text and where it sits. */
function continues(previous: GlyphRunPrimitive, next: GlyphRunPrimitive) {
  return (
    previous.docEnd !== undefined &&
    previous.docEnd === next.docStart &&
    previous.glyphs[0]?.y === next.glyphs[0]?.y &&
    (joins(previous, next) || keycap(previous, next) || style(previous) === style(next))
  );
}

function style(run: GlyphRunPrimitive) {
  return JSON.stringify({
    ...run,
    text: undefined,
    glyphs: undefined,
    docStart: undefined,
    docEnd: undefined,
    logicalOrder: undefined,
  });
}

function fitted(run: GlyphRunPrimitive, measure: OffscreenCanvasRenderingContext2D) {
  const first = run.glyphs[0];
  const last = run.glyphs.at(-1);

  if (!first || !last) return run;

  const room = last.x + (last.advance ?? 0) - first.x;
  const font = run.fallbackFont ?? `${run.size}px sans-serif`;

  measure.font = font;

  const width = measure.measureText(run.text).width;

  if (width <= room || room <= 0) return run;

  // Smaller rather than narrower, so emoji keep their shape.
  return {
    ...run,
    fallbackFont: font.replace(
      /(\d+(?:\.\d+)?)px/u,
      (_, size) => `${(Number(size) * room) / width}px`,
    ),
  };
}
