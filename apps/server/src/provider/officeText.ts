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
// Libraries that do not calculate, such as openpyxl, save a formula with an empty <v>. The engine
// reads that as an empty cell, or as FALSE or "" in a boolean or error cell, and reports nothing.
const EMPTY_VALUE = /<(?:\w+:)?v(?:\s[^<>]*)?(?:\/>|>\s*<\/)/u;
const EMPTY_VALUE_OVERLAP = 1024;
// An empty <v> in these is a saved empty string.
const TEXT_TYPES = new Set(["str", "s", "inlineStr"]);

interface EmptyResults {
  found: boolean;
  /** `part!A1` of the cells whose type makes the engine invent a value. */
  readonly typed: Set<string>;
}

function collectEmptyResults(xml: Buffer, part: string, results: EmptyResults) {
  let cell: { tag: string; formula: boolean; empty: boolean } | undefined;
  let value = -1;
  let open = xml.indexOf("<");
  while (open !== -1) {
    const comment = xml.toString("latin1", open, open + 4) === "<!--";
    const close = xml.indexOf(comment ? "-->" : ">", open);
    if (close === -1) return;
    const tag = comment ? "" : xml.toString("latin1", open + 1, close);
    const [, slash, name] = /^(\/?)(?:[^\s/:]+:)?([^\s/]+)/u.exec(tag) ?? [];
    if (name === "c" && !slash) {
      cell = tag.endsWith("/") ? undefined : { tag, formula: false, empty: false };
    } else if (name === "c") {
      const type = /\st\s*=\s*["']([^"']*)/u.exec(cell?.tag ?? "")?.[1];
      if (cell?.formula && cell.empty && !TEXT_TYPES.has(type ?? "")) {
        results.found = true;
        const ref = /\sr\s*=\s*["']([^"']*)/u.exec(cell.tag)?.[1];
        if (type && ref) results.typed.add(`${part}!${ref}`);
      }
      cell = undefined;
    } else if (cell && name === "f") {
      cell.formula = true;
    } else if (cell && name === "v") {
      if (tag.endsWith("/")) cell.empty = true;
      else if (slash) cell.empty = xml.toString("latin1", value, open).trim() === "";
      else value = close + 1;
    }
    open = xml.indexOf("<", close);
  }
}

/** The typed cells among the formulas saved with an empty <v>, or undefined when there is none. */
async function emptyFormulaResults(bytes: Uint8Array) {
  const zip = await Yauzl.fromBufferPromise(
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length),
  );
  const results: EmptyResults = { found: false, typed: new Set() };
  for await (const entry of zip.eachEntry()) {
    if (!entry.fileName.toLowerCase().endsWith(".xml")) continue;
    let tail = "";
    let hit = false;
    for await (const chunk of await zip.openReadStreamPromise(entry)) {
      const text = tail + (chunk as Buffer).toString("latin1");
      hit = EMPTY_VALUE.test(text);
      if (hit) break;
      tail = text.slice(-EMPTY_VALUE_OVERLAP);
    }
    // Reading cell by cell is slow, and a workbook saved by a spreadsheet app never gets here.
    if (hit) {
      const xml = Buffer.concat(await Array.fromAsync(await zip.openReadStreamPromise(entry)));
      collectEmptyResults(xml, entry.fileName, results);
    }
  }
  return results.found ? results.typed : undefined;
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
    const emptyResults = codes.has("formula-cache-unverified")
      ? await emptyFormulaResults(bytes)
      : undefined;
    if (!emptyResults && !codes.has("formula-result-missing")) return exported;
    const workbook = await exportXlsxStructured(bytes);
    let changed = false;
    for (const { cells, source } of workbook.sheets) {
      for (const cell of cells) {
        // A formula never calculates to an empty cell, so an empty one was saved without a result.
        if (
          cell.formula &&
          (cell.value.kind === "empty" ||
            cell.formulaResult === "missing" ||
            (cell.anchor.kind === "cell" && emptyResults?.has(`${source?.part}!${cell.anchor.a1}`)))
        ) {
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
