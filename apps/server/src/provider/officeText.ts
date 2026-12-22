// oxlint-disable effecttsgo/node-builtin-import -- Runs in the isolated parser process.
import * as NodeFSP from "node:fs/promises";

import * as Yauzl from "yauzl";

// The engines unpack whole parts into memory, so a small archive must not expand without bound.
const MAX_EXPANDED = 64 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 1024 * 1024;

const XLSX_LIMITS = {
  maxRows: 10_000,
  maxColumns: 512,
  maxCells: 200_000,
  maxBytes: MAX_OUTPUT_BYTES,
};
// Libraries that do not calculate, such as openpyxl, save a formula with an empty <v>, which the
// engine reads as an empty cell without reporting a missing result.
const EMPTY_VALUE = /<(?:\w+:)?v(?:\s[^<>]*)?(?:\/>|>\s*<\/)/u;
const EMPTY_VALUE_OVERLAP = 1024;

async function hasEmptyValue(bytes: Uint8Array) {
  const zip = await Yauzl.fromBufferPromise(
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length),
  );
  for await (const entry of zip.eachEntry()) {
    if (!entry.fileName.toLowerCase().endsWith(".xml")) continue;
    let tail = "";
    for await (const chunk of await zip.openReadStreamPromise(entry)) {
      const text = tail + (chunk as Buffer).toString("latin1");
      if (EMPTY_VALUE.test(text)) return true;
      tail = text.slice(-EMPTY_VALUE_OVERLAP);
    }
  }
  return false;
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
    const exported = await exportXlsxMarkdown(bytes, {}, XLSX_LIMITS);
    // The export is as costly again in structured form, so only workbooks that can need it pay.
    const codes = new Set(exported.diagnostics.map(({ code }) => code));
    const mayLackResults =
      codes.has("formula-result-missing") ||
      (codes.has("formula-cache-unverified") && (await hasEmptyValue(bytes)));
    if (!mayLackResults) return exported;
    const workbook = await exportXlsxStructured(bytes);
    let changed = false;
    for (const { cells } of workbook.sheets) {
      for (const cell of cells) {
        // A formula never calculates to an empty cell, so an empty one was saved without a result.
        if (cell.formula && (cell.value.kind === "empty" || cell.formulaResult === "missing")) {
          cell.displayText = `=${cell.formula}`;
          changed = true;
        }
      }
    }
    return changed ? renderXlsxMarkdown(workbook, XLSX_LIMITS) : exported;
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
