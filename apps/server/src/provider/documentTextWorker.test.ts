// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import { expect, it } from "vite-plus/test";
import { extractDocumentText } from "./documentTextWorker.ts";

const cellHeading = "## Cell 1 (code)\n";
const outputHeading = "\nOutput:\n";

it.each([
  {
    name: "omits the output heading when only half an emoji fits after it",
    source: "x".repeat(1_000_000 - cellHeading.length - outputHeading.length - 1),
    outputs: ["😀"],
    remainder: "\n\n[Extracted text truncated at document extraction limits.]",
  },
  {
    name: "keeps reading after a high surrogate in an output below the limit",
    source: "run()",
    outputs: ["\uD83D", "\uDE00"],
    remainder: "\nOutput:\n\uD83D\n\uDE00\n\n## Cell 2 (markdown)\nLater cell",
  },
  {
    name: "counts the stream's own trailing newline before the next cell",
    source: "run()",
    outputs: ["Finished\n"],
    remainder: "\nOutput:\nFinished\n\n## Cell 2 (markdown)\nLater cell",
  },
  {
    name: "preserves saved blank lines that exceed the gap before the next cell",
    source: "run()",
    outputs: ["Finished\n\n\n"],
    remainder: "\nOutput:\nFinished\n\n\n## Cell 2 (markdown)\nLater cell",
  },
  {
    name: "keeps all saved trailing blank lines in the final stream",
    source: "run()",
    outputs: ["Finished\n\n\n"],
    lastCell: true,
    remainder: "\nOutput:\nFinished\n\n\n",
  },
])("$name", async ({ source, outputs, remainder, lastCell }) => {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-notebook-budget-"));
  try {
    const path = NodePath.join(folder, "output.ipynb");
    await NodeFSP.writeFile(
      path,
      JSON.stringify({
        cells: [
          {
            cell_type: "code",
            source,
            outputs: outputs.map((text, index) => ({
              output_type: "stream",
              name: index === 0 ? "stdout" : "stderr",
              text,
            })),
          },
          ...(lastCell ? [] : [{ cell_type: "markdown", source: "Later cell" }]),
        ],
      }),
    );
    const extracted = await extractDocumentText(path, ".ipynb");
    expect(extracted).toBe(cellHeading + source + remainder);
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});

function storedZip(entries: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const fileName = Buffer.from(name);
    const data = Buffer.from(text);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt32LE(NodeZlib.crc32(data), 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(fileName.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    header.copy(entry, 16, 14, 26);
    entry.writeUInt16LE(fileName.length, 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(header, fileName, data);
    central.push(entry, fileName);
    offset += header.length + fileName.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length / 2, 8);
  end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

it("omits labels hidden by important inline styles in standalone EPUB SVG chapters", async () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="100">
  <text x="10" y="28">Board at Gate 12.</text>
  <g style="display:none !important"><text x="10" y="54">Board at Gate 4.</text></g>
  <text x="10" y="80" style="display:none!important;display:inline!important">Departure 09:30.</text>
</svg>`;
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-epub-svg-"));
  try {
    const path = NodePath.join(folder, "gates.epub");
    await NodeFSP.writeFile(
      path,
      storedZip({
        mimetype: "application/epub+zip",
        "META-INF/container.xml":
          '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
        "book.opf":
          '<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><manifest><item id="map" href="map.svg" media-type="image/svg+xml"/></manifest><spine><itemref idref="map"/></spine></package>',
        "map.svg": svg,
      }),
    );
    const extracted = await extractDocumentText(path, ".epub");
    expect(extracted).toContain("Board at Gate 12.");
    expect(extracted).toContain("Departure 09:30.");
    expect(extracted).not.toContain("Board at Gate 4.");
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
});
