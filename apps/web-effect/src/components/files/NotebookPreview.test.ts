import { expect, it } from "@effect/vitest";

import { readNotebook } from "./NotebookPreview.ts";

it("hides terminal title commands in saved notebook output", () => {
  const notebook = readNotebook(
    JSON.stringify({
      nbformat: 4,
      metadata: {},
      cells: [
        {
          cell_type: "code",
          source: "run()",
          outputs: [
            {
              output_type: "display_data",
              data: { "text/plain": "\u001b]0;Analysis\u0007Finished\u001b]2;x\u001b\\" },
            },
            { output_type: "stream", name: "stdout", text: "\u001b]0;Run\u0007Streamed" },
            { output_type: "display_data", data: { "text/plain": "\u009d0;C1\u009cEight-bit" } },
            {
              output_type: "display_data",
              data: { "text/plain": "\u001b]0;Analysis\u009cKept\u0007Done" },
            },
            {
              output_type: "error",
              evalue: "\u001b]0;title\u0007\u001b[31mbad input\u001b[0m",
              traceback: [],
            },
          ],
        },
      ],
    }),
  );
  expect("cells" in notebook && notebook.cells[0]?.outputs.map((output) => output.text)).toEqual([
    "Finished",
    "Streamed",
    "Eight-bit",
    "Kept\u0007Done",
    "bad input",
  ]);
});

it("removes erased spinner text from saved notebook output, as apps/web (#59254)", () => {
  const notebook = readNotebook(
    JSON.stringify({
      nbformat: 4,
      metadata: {},
      cells: [
        {
          cell_type: "code",
          source: "install()",
          outputs: [
            {
              output_type: "stream",
              name: "stdout",
              text: "Before\nInstalling dependencies with npm\r\u001b[JInstalled\nAfter\n",
            },
          ],
        },
      ],
    }),
  );
  expect("cells" in notebook && notebook.cells[0]?.outputs.map((output) => output.text)).toEqual([
    "Before\nInstalled\nAfter\n",
  ]);
});

it("highlights a notebook with a Julia kernel name as Julia", () => {
  const notebook = readNotebook(
    JSON.stringify({
      nbformat: 4,
      metadata: { kernelspec: { name: "julia-1.10" } },
      cells: [],
    }),
  );
  expect("language" in notebook && notebook.language).toBe("julia");
});
