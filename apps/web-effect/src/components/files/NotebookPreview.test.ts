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

it("draws a saved SVG diagram and keeps a cut-off one as its text, as apps/web (#62685)", () => {
  // As matplotlib writes it: prolog, external DOCTYPE and comments.
  const figure = `<?xml version="1.0" encoding="utf-8" standalone="no"?>
<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN"
  "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 10 10">
 <!-- Created with matplotlib -->
 <defs><style type="text/css">*{stroke-linejoin: round}</style></defs>
 <g id="figure_1"><use xlink:href="#m1" x="1" y="2"/></g>
</svg>`;
  const notebook = readNotebook(
    JSON.stringify({
      nbformat: 4,
      metadata: {},
      cells: [
        {
          cell_type: "code",
          source: "plot()",
          outputs: [
            {
              output_type: "display_data",
              data: {
                "image/svg+xml": ['<svg xmlns="http://www.w3.org/2000/svg">', "<g/></svg>"],
                "text/plain": "<graphviz.graphs.Digraph>",
              },
            },
            {
              output_type: "display_data",
              data: { "image/svg+xml": figure, "text/plain": "<Figure>" },
            },
            {
              output_type: "display_data",
              data: {
                "image/svg+xml": '<svg xmlns="http://www.w3.org/2000/svg"><g>',
                "text/plain": "cut-off SVG label",
              },
            },
            {
              output_type: "display_data",
              data: {
                "image/svg+xml": '<!DOCTYPE svg [<!ENTITY a "b">]><svg>&a;</svg>',
                "text/plain": "declares entities",
              },
            },
          ],
        },
      ],
    }),
  );
  expect("cells" in notebook && notebook.cells[0]?.outputs).toEqual([
    {
      kind: "image",
      text: `data:image/svg+xml;charset=utf-8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg"><g/></svg>')}`,
      fallback: "<graphviz.graphs.Digraph>",
    },
    {
      kind: "image",
      text: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(figure)}`,
      fallback: "<Figure>",
    },
    { kind: "text", text: "cut-off SVG label" },
    { kind: "text", text: "declares entities" },
  ]);
});
