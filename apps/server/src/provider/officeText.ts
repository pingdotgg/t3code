// oxlint-disable effecttsgo/node-builtin-import -- Runs in the isolated parser process.
import * as NodeFSP from "node:fs/promises";

import * as Yauzl from "yauzl";

// The engines unpack whole parts into memory, so a small archive must not expand without bound.
const MAX_EXPANDED = 64 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 1024 * 1024;

// A formula followed by no <v>, or by an empty one, which in a t="str" cell is a saved empty string.
const FORMULA = String.raw`<(?:\w+:)?f\b(?:[^>]*/>|[^>]*>[^<]*</(?:\w+:)?f>)\s*`;
const EMPTY_VALUE = String.raw`<(?:\w+:)?v\s*(?:/>|>\s*</)`;
const FORMULA_WITHOUT_RESULT = new RegExp(
  String.raw`${FORMULA}</(?:\w+:)?c>|<(?:\w+:)?c\b(?![^>]*\bt=["']str["'])[^>]*>\s*${FORMULA}${EMPTY_VALUE}`,
  "u",
);
// BetterOffice reads an empty <v> in these cells as a saved FALSE or "".
const EMPTY_BOOLEAN_OR_ERROR = new RegExp(
  String.raw`<(?:\w+:)?c\b(?=[^>]*\bt=["'][be]["'])[^>]*\br=["'](\w+)["'][^>]*>\s*${FORMULA}${EMPTY_VALUE}`,
  "gu",
);
// Longer than an escaped cell at Excel's 8,192-character formula limit.
const CELL_OVERLAP = 64 * 1024;

/** The boolean and error cells to correct, or undefined when every formula has a result. */
async function findFormulasWithoutResult(bytes: Uint8Array) {
  const zip = await Yauzl.fromBufferPromise(
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length),
  );
  let cells: Set<string> | undefined;
  for await (const entry of zip.eachEntry()) {
    if (!/^xl\/worksheets\/[^/]+\.xml$/iu.test(entry.fileName)) continue;
    const scan = (text: string) => {
      if (!FORMULA_WITHOUT_RESULT.test(text)) return;
      cells ??= new Set();
      for (const [, cell] of text.matchAll(EMPTY_BOOLEAN_OR_ERROR)) {
        cells.add(`${entry.fileName}!${cell}`);
      }
    };
    let text = "";
    let scanned = 0;
    for await (const chunk of await zip.openReadStreamPromise(entry)) {
      text += (chunk as Buffer).toString("latin1");
      if (text.length - scanned < 1024 * 1024) continue;
      scan(text);
      text = text.slice(-CELL_OVERLAP);
      scanned = text.length;
    }
    scan(text);
  }
  return cells;
}

const engines = {
  ".docx": async (bytes: Uint8Array) => {
    const { exportDocxMarkdown } = await import("@betteroffice/docx");
    return exportDocxMarkdown(bytes, {
      revisionView: "accepted",
      stories: ["body", "footnotes", "endnotes", "comments"],
      // Export time grows faster than the block count; this many fill the output.
      maxBlocks: 10_000,
      maxBytes: MAX_OUTPUT_BYTES,
    });
  },
  ".xlsx": async (bytes: Uint8Array) => {
    const { exportXlsxMarkdown, exportXlsxStructured, renderXlsxMarkdown } =
      await import("@betteroffice/xlsx");
    const limits = {
      maxRows: 10_000,
      maxColumns: 512,
      maxCells: 200_000,
      maxBytes: MAX_OUTPUT_BYTES,
    };
    // The structured export costs more, and parsing twice could pass the time limit.
    const emptyCells = await findFormulasWithoutResult(bytes);
    if (!emptyCells) return exportXlsxMarkdown(bytes, {}, limits);
    const workbook = await exportXlsxStructured(bytes);
    for (const sheet of workbook.sheets) {
      for (const cell of sheet.cells) {
        // A typed cell without a result reads as "" or FALSE. A format can also hide a real value.
        if (
          cell.formula &&
          (cell.value.kind === "empty" ||
            cell.formulaResult === "missing" ||
            (cell.anchor.kind === "cell" &&
              emptyCells.has(`${sheet.source?.part}!${cell.anchor.a1}`)))
        ) {
          cell.displayText = `=${cell.formula}`;
        }
      }
    }
    return renderXlsxMarkdown(workbook, limits);
  },
  ".pptx": async (bytes: Uint8Array) => {
    const { exportPptxMarkdown } = await import("@betteroffice/pptx");
    return exportPptxMarkdown(bytes, { includeNotes: true, maxBytes: MAX_OUTPUT_BYTES });
  },
};

function isOfficeExtension(extension: string): extension is keyof typeof engines {
  return Object.hasOwn(engines, extension);
}

async function assertExpandedSize(path: string) {
  const zip = await Yauzl.openPromise(path, { autoClose: false });
  try {
    let expanded = 0;
    for await (const entry of zip.eachEntry()) {
      expanded += entry.uncompressedSize;
      if (expanded > MAX_EXPANDED) throw new Error("Document expands past the size limit");
    }
  } finally {
    zip.close();
  }
}

export async function extractOfficeText(path: string, extension: string) {
  if (!isOfficeExtension(extension)) throw new Error("Unsupported document type");
  await assertExpandedSize(path);
  const { markdown, truncated, diagnostics } = await engines[extension](
    await NodeFSP.readFile(path),
  );
  // These markers address blocks for BetterOffice's editing API. The other stories keep theirs,
  // which tells a reviewer's comment or a footnote from the document's own text.
  const text = markdown.replaceAll(
    /<!-- (?:(?:docx|xlsx|pptx)-export|docx-story: body)[^>]*-->\n*/gu,
    "",
  );
  if (!text.trim()) throw new Error("No text extracted");
  const notes = [
    diagnostics.some(({ code }) => code === "formula-result-missing") &&
      "[Some formulas have no saved result.]",
    truncated && "[Extracted text truncated.]",
  ].filter(Boolean);
  return [text.trimEnd(), ...notes].join("\n\n");
}
