// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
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
  {
    name: "preserves the final source's trailing whitespace when no output is visible",
    source: "run()  \r\n\r\n",
    outputs: ["\n"],
    lastCell: true,
    remainder: "",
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
