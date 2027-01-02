// oxlint-disable effecttsgo/node-builtin-import -- Runs in the isolated parser process.
import * as NodeFSP from "node:fs/promises";

import * as Yauzl from "yauzl";

// The engines unpack whole parts into memory, so a small archive must not expand without bound.
const MAX_EXPANDED = 64 * 1024 * 1024;
const markdownOptions = { maxBytes: 1024 * 1024, blockMarkers: false };

const engines = {
  ".docx": async (bytes: Uint8Array) => {
    const { exportDocxMarkdown } = await import("@betteroffice/docx");
    return exportDocxMarkdown(
      bytes,
      {
        revisionView: "accepted",
        stories: ["body", "footnotes", "endnotes", "comments"],
        maxBlocks: 10_000,
      },
      markdownOptions,
    );
  },
  ".xlsx": async (bytes: Uint8Array) => {
    const { exportXlsxMarkdown } = await import("@betteroffice/xlsx");
    return exportXlsxMarkdown(
      bytes,
      {},
      { ...markdownOptions, maxRows: 10_000, maxColumns: 512, maxCells: 200_000 },
    );
  },
  ".pptx": async (bytes: Uint8Array) => {
    const { exportPptxMarkdown } = await import("@betteroffice/pptx");
    return exportPptxMarkdown(bytes, { includeNotes: true }, markdownOptions);
  },
};

// The same document as the plain format. The engines only read it, so its macros never run.
const plainExtensions = new Map([
  [".docm", ".docx"],
  [".pptm", ".pptx"],
  [".xlsm", ".xlsx"],
]);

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

export async function extractOfficeText(path: string, fileExtension: string) {
  const extension = plainExtensions.get(fileExtension) ?? fileExtension;
  if (!isOfficeExtension(extension)) throw new Error("Unsupported document type");
  await assertExpandedSize(path);
  const { markdown, truncated } = await engines[extension](await NodeFSP.readFile(path));
  // Keep the story labels that distinguish comments and notes from the document body.
  const text = markdown.replace(/^<!-- docx-story: body body -->\n*/u, "").trimEnd();
  if (!text) throw new Error("No text extracted");
  return truncated ? `${text}\n\n[Extracted text truncated.]` : text;
}
