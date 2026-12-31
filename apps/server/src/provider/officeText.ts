// @effect-diagnostics nodeBuiltinImport:off -- Runs in the isolated parser process.
import * as NodeFSP from "node:fs/promises";
import * as NodeV8 from "node:v8";

import * as Yauzl from "yauzl";

// The engines unpack whole parts into memory, so a small archive must not expand without bound.
const MAX_EXPANDED = 64 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 1024 * 1024;
// Engine memory follows the number of paragraphs and runs, not bytes: 50 KB of Word can take 4 GiB.
const MAX_ENGINE_PAGES = (768 * 1024 * 1024) / (64 * 1024);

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
    const { exportXlsxMarkdown } = await import("@betteroffice/xlsx");
    return exportXlsxMarkdown(
      bytes,
      {},
      { maxRows: 10_000, maxColumns: 512, maxCells: 200_000, maxBytes: MAX_OUTPUT_BYTES },
    );
  },
  ".pptx": async (bytes: Uint8Array) => {
    const { exportPptxMarkdown } = await import("@betteroffice/pptx");
    return exportPptxMarkdown(bytes, { includeNotes: true, maxBytes: MAX_OUTPUT_BYTES });
  },
};

function isOfficeExtension(extension: string): extension is keyof typeof engines {
  return Object.hasOwn(engines, extension);
}

const ROW_OR_CELL = /<(?:[\w.-]+:)?(row|c)(?=[\s/>])([^<>]*)>/gu;
const MAX_TAG_LENGTH = 64 * 1024;

/** A row and its cells may omit `r`, but the engine then writes each such row over the one before. */
async function assertRowsPlaced(zip: Yauzl.ZipFile, entry: Yauzl.Entry) {
  let openTag = "";
  let rowPlaced = true;
  for await (const chunk of await zip.openReadStreamPromise(entry)) {
    const xml = openTag + chunk.toString("latin1");
    for (const [, name, attributes = ""] of xml.matchAll(ROW_OR_CELL)) {
      const placed = /\sr\s*=/u.test(attributes);
      if (name === "row") rowPlaced = placed;
      else if (!placed && !rowPlaced) throw new Error("Spreadsheet cells have no position");
    }
    const tag = xml.lastIndexOf("<");
    openTag = tag === -1 || xml.includes(">", tag) ? "" : xml.slice(tag);
    if (openTag.length > MAX_TAG_LENGTH) throw new Error("Spreadsheet tag is too long");
  }
}

async function assertReadable(path: string) {
  const zip = await Yauzl.openPromise(path, { autoClose: false });
  try {
    let expanded = 0;
    for await (const entry of zip.eachEntry()) {
      expanded += entry.uncompressedSize;
      if (expanded > MAX_EXPANDED) throw new Error("Document expands past the size limit");
      if (/^xl\/.*\.xml$/iu.test(entry.fileName)) await assertRowsPlaced(zip, entry);
    }
  } finally {
    zip.close();
  }
}

export async function extractOfficeText(path: string, extension: string) {
  if (!isOfficeExtension(extension)) throw new Error("Unsupported document type");
  await assertReadable(path);
  NodeV8.setFlagsFromString(`--wasm-max-mem-pages=${MAX_ENGINE_PAGES}`);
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
      "[Some formulas have no saved result and appear as empty cells.]",
    truncated && "[Extracted text truncated.]",
  ].filter(Boolean);
  return [text.trimEnd(), ...notes].join("\n\n");
}
