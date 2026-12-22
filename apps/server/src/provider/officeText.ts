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
// An empty <v> in these is a saved empty string.
const TEXT_TYPES = new Set(["str", "s", "inlineStr"]);
const NAME_END = new Set([..." \t\r\n/>"].map((char) => char.charCodeAt(0)));
const LESS = "<".charCodeAt(0);
const GREATER = ">".charCodeAt(0);
const SLASH = "/".charCodeAt(0);
const VALUE = "v".charCodeAt(0);
const tagName = (tag: string) => /^(\/?)(?:[^\s/:]+:)?([^\s/]+)/u.exec(tag) ?? [];

/** What follows a formula in its cell: a saved value, an empty <v>, or no <v>. */
function formulaResult(xml: Buffer, from: number) {
  let result: "saved" | "empty" | "absent" = "absent";
  let value = -1;
  for (let open = xml.indexOf("<", from); open !== -1;) {
    const close = xml.indexOf(">", open);
    if (close === -1) break;
    const tag = xml.toString("latin1", open + 1, close);
    const [, slash, name] = tagName(tag);
    if (name === "c" && slash) return result;
    // Not a cell this can read. Stopping here also keeps the scan linear in the part's size.
    if (name === "c" || name === "f" || name === "row") break;
    if (name === "v") {
      if (tag.endsWith("/")) result = "empty";
      else if (!slash) value = close + 1;
      else if (value === -1) break;
      else result = xml.toString("latin1", value, open).trim() ? "saved" : "empty";
    }
    open = xml.indexOf("<", close);
  }
  return "saved";
}

/** The index after the formula element whose start tag holds `at`, or -1 when it is not one. */
function formulaEnd(xml: Buffer, at: number) {
  // Neither a tag nor a formula's text holds a "<", so no search here goes past the next tag.
  const next = xml.indexOf("<", at + 1);
  const startEnd = xml.subarray(at, next === -1 ? xml.length : next).indexOf(">");
  if (startEnd === -1) return -1;
  if (xml[at + startEnd - 1] === SLASH) return at + startEnd + 1;
  if (next === -1 || xml[next + 1] !== SLASH) return -1;
  const close = xml.subarray(next, next + 64).indexOf(">");
  return close === -1 ? -1 : next + close + 1;
}

/**
 * Whether a formula in this part was saved without a result. Adds `part!A1` for the typed cells
 * among them, where the engine reads the empty <v> as FALSE or "" and cannot tell it from a result.
 */
function scanFormulas(xml: Buffer, part: string, typed: Set<string>) {
  let found = false;
  // Only formulas are looked at, so a sheet of plain values costs two searches of its bytes.
  for (const needle of ["<f", ":f"]) {
    let comment = xml.indexOf("<!--");
    for (let at = xml.indexOf(needle); at !== -1; at = xml.indexOf(needle, at + 2)) {
      if (!NAME_END.has(xml[at + 2] ?? 0)) continue;
      let commented = false;
      while (!commented && comment !== -1 && comment < at) {
        const end = xml.indexOf("-->", comment);
        if (end === -1) return found;
        comment = xml.indexOf("<!--", end);
        if (at < end) {
          at = end;
          commented = true;
        }
      }
      if (commented) continue;
      const prefix = xml.subarray(Math.max(0, at - 64), at);
      const open = needle === "<f" ? at : at - prefix.length + prefix.lastIndexOf("<");
      if (open !== at && !/^<[\w.-]+$/u.test(xml.toString("latin1", open, at))) continue;
      const after = formulaEnd(xml, at);
      if (after === -1) continue;
      // A cell saved by a spreadsheet app: <v> with a value right after the formula.
      const first = xml[after + 3] ?? LESS;
      if (
        xml[after] === LESS &&
        xml[after + 1] === VALUE &&
        xml[after + 2] === GREATER &&
        first !== LESS &&
        first > 32
      ) {
        continue;
      }
      const result = formulaResult(xml, after);
      if (result === "saved") continue;
      const before = xml.subarray(Math.max(0, open - 256), open);
      const cell = before.toString("latin1", before.lastIndexOf("<") + 1);
      if (tagName(cell)[2]?.replace(/>$/u, "") !== "c") continue;
      const type = /\st\s*=\s*["']([^"']*)/u.exec(cell)?.[1];
      if (result === "empty" && TEXT_TYPES.has(type ?? "")) continue;
      found = true;
      const ref = /\sr\s*=\s*["']([^"']*)/u.exec(cell)?.[1];
      if (result === "empty" && type && ref) typed.add(`${part}!${ref}`);
    }
  }
  return found;
}

/**
 * The typed cells among the formulas saved without a result, or undefined when every formula has
 * one. Libraries that do not calculate, such as openpyxl, save a formula with an empty <v>, which
 * the engine does not report.
 */
async function formulasWithoutResult(bytes: Uint8Array) {
  const zip = await Yauzl.fromBufferPromise(
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length),
  );
  const typed = new Set<string>();
  let found = false;
  for await (const entry of zip.eachEntry()) {
    if (!entry.fileName.toLowerCase().endsWith(".xml")) continue;
    const xml = Buffer.allocUnsafe(entry.uncompressedSize);
    let length = 0;
    for await (const chunk of await zip.openReadStreamPromise(entry)) {
      length += (chunk as Buffer).copy(xml, length);
    }
    if (scanFormulas(xml.subarray(0, length), entry.fileName, typed)) found = true;
  }
  return found ? typed : undefined;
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
    // A workbook is read once: parsing a large one twice can pass the parser's time limit.
    const withoutResult = await formulasWithoutResult(bytes);
    if (!withoutResult) return exportXlsxMarkdown(bytes, {}, XLSX_LIMITS);
    const workbook = await exportXlsxStructured(bytes);
    for (const { cells, source } of workbook.sheets) {
      for (const cell of cells) {
        // A formula never calculates to an empty cell, so an empty one was saved without a result.
        if (
          cell.formula &&
          (cell.value.kind === "empty" ||
            cell.formulaResult === "missing" ||
            (cell.anchor.kind === "cell" && withoutResult.has(`${source?.part}!${cell.anchor.a1}`)))
        ) {
          cell.displayText = `=${cell.formula}`;
        }
      }
    }
    return renderXlsxMarkdown(workbook, XLSX_LIMITS);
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
