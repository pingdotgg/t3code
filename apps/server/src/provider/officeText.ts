// oxlint-disable effecttsgo/node-builtin-import -- Runs in the isolated parser process.
import * as NodeFSP from "node:fs/promises";

import * as Yauzl from "yauzl";

// The engines unpack whole parts into memory, so a small archive must not expand without bound.
const MAX_EXPANDED = 64 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 1024 * 1024;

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

export function isOfficeExtension(extension: string): extension is keyof typeof engines {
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

export async function extractOfficeText(path: string, extension: keyof typeof engines) {
  await assertExpandedSize(path);
  const { markdown, truncated } = await engines[extension](await NodeFSP.readFile(path));
  // The markers address blocks for BetterOffice's editing API.
  const text = markdown.replaceAll(/<!-- (?:docx|xlsx|pptx)-(?:export|story)[^>]*-->\n*/gu, "");
  if (!text.trim()) throw new Error("No text extracted");
  return truncated ? `${text.trimEnd()}\n\n[Extracted text truncated.]` : text;
}
