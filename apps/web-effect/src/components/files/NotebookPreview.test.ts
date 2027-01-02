import { expect, it } from "@effect/vitest";

import { readNotebook } from "./NotebookPreview.ts";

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

it("keeps a saved image's text for when the image is damaged, as apps/web (#66241)", () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAAB";
  const notebook = readNotebook(
    JSON.stringify({
      nbformat: 4,
      metadata: {},
      cells: [
        {
          cell_type: "code",
          source: "plot()",
          outputs: [
            { output_type: "display_data", data: { "image/png": png, "text/plain": "PNG label" } },
            {
              output_type: "display_data",
              data: { "image/png": png, "text/plain": "a".repeat(256_001) },
            },
          ],
        },
      ],
    }),
  );
  expect("cells" in notebook && notebook.cells[0]?.outputs).toEqual([
    { kind: "image", text: `data:image/png;base64,${png}`, fallback: "PNG label" },
    { kind: "image", text: `data:image/png;base64,${png}`, fallback: "" },
  ]);
});

it("shows a saved equation instead of IPython's object label, as apps/web (#66799)", () => {
  const notebook = readNotebook(
    JSON.stringify({
      nbformat: 4,
      metadata: {},
      cells: [
        {
          cell_type: "code",
          source: "display(Math('x^2'))",
          outputs: [
            {
              output_type: "display_data",
              data: {
                "text/plain": "<IPython.core.display.Math object>",
                "text/latex": ["$\\displaystyle ", "x^2$"],
              },
            },
            {
              output_type: "display_data",
              data: { "text/plain": "<IPython.core.display.Latex object>", "text/latex": "$y$" },
            },
            {
              output_type: "execute_result",
              data: { "text/plain": "x**2", "text/latex": "$x^{2}$" },
            },
          ],
        },
      ],
    }),
  );
  expect("cells" in notebook && notebook.cells[0]?.outputs.map((output) => output.text)).toEqual([
    "$\\displaystyle x^2$",
    "$y$",
    "x**2",
  ]);
});

it("shows an equation saved only as LaTeX, as apps/web (#67957)", () => {
  const notebook = readNotebook(
    JSON.stringify({
      nbformat: 4,
      metadata: {},
      cells: [
        {
          cell_type: "code",
          source: "display(Latex(r'$$\\frac{a}{b}$$'))",
          outputs: [
            { output_type: "display_data", data: { "text/latex": ["$$\\frac{a}", "{b}$$"] } },
          ],
        },
      ],
    }),
  );
  expect("cells" in notebook && notebook.cells[0]?.outputs.map((output) => output.text)).toEqual([
    "$$\\frac{a}{b}$$",
  ]);
});

it("shows saved JSON instead of IPython's object label, as apps/web (#68140)", () => {
  const label = "<IPython.core.display.JSON object>";
  const notebook = readNotebook(
    JSON.stringify({
      nbformat: 4,
      metadata: {},
      cells: [
        {
          cell_type: "code",
          source: "display(JSON(rows))",
          outputs: [
            {
              output_type: "display_data",
              data: { "text/plain": label, "application/json": { rows: ["a", "b"] } },
            },
            {
              output_type: "display_data",
              data: { "text/plain": label, "application/json": "a".repeat(256_001) },
            },
            { output_type: "display_data", data: { "application/json": ["a", "b"] } },
          ],
        },
      ],
    }),
  );
  expect("cells" in notebook && notebook.cells[0]?.outputs.map((output) => output.text)).toEqual([
    '{"rows":["a","b"]}',
    label,
    '["a","b"]',
  ]);
});

it("shows saved GeoJSON instead of IPython's object label, as apps/web (#68857)", () => {
  const label = "<IPython.display.GeoJSON object>";
  const notebook = readNotebook(
    JSON.stringify({
      nbformat: 4,
      metadata: {},
      cells: [
        {
          cell_type: "code",
          source: "display(GeoJSON(point))",
          outputs: [
            {
              output_type: "display_data",
              data: {
                "text/plain": label,
                "application/geo+json": { type: "Point", coordinates: [90.4, 23.8] },
              },
            },
            {
              output_type: "display_data",
              data: { "text/plain": label, "application/geo+json": "a".repeat(256_001) },
            },
          ],
        },
      ],
    }),
  );
  expect("cells" in notebook && notebook.cells[0]?.outputs.map((output) => output.text)).toEqual([
    '{"type":"Point","coordinates":[90.4,23.8]}',
    label,
  ]);
});

it("shows nothing for an output cleared with empty HTML, as apps/web (#69862)", () => {
  const label = "<IPython.core.display.HTML object>";
  const notebook = readNotebook(
    JSON.stringify({
      nbformat: 4,
      metadata: {},
      cells: [
        {
          cell_type: "code",
          source: "learn.fit(1)",
          outputs: [
            { output_type: "display_data", data: { "text/html": [], "text/plain": [label] } },
            {
              output_type: "display_data",
              data: {
                "text/html": "",
                "text/plain": label,
                "application/vnd.plotly.v1+json": { data: [] },
              },
            },
          ],
        },
      ],
    }),
  );
  expect("cells" in notebook && notebook.cells[0]?.outputs.map((output) => output.text)).toEqual([
    label,
  ]);
});

it("keeps the pictures pasted into a Markdown cell, as apps/web (#67053)", () => {
  const notebook = readNotebook(
    JSON.stringify({
      nbformat: 4,
      metadata: {},
      cells: [
        {
          cell_type: "markdown",
          source: ["![plot](attachment:plot.png)"],
          attachments: {
            "plot.png": { "image/png": ["iVBORw0KGgoAAAAN\n", "SUhEUgAAAAIAAAAB"] },
            "damaged.png": { "image/png": "not base64" },
            "large.png": { "image/png": "a".repeat(4 * 1024 * 1024 + 4) },
          },
        },
      ],
    }),
  );
  expect("cells" in notebook && notebook.cells[0]?.images).toEqual({
    "plot.png": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAAB",
  });
});

it("names each .NET notebook cell in its own language, as apps/web (#70741)", () => {
  const notebook = readNotebook(
    JSON.stringify({
      nbformat: 4,
      metadata: {
        kernelspec: { name: ".net-csharp", language: "C#" },
        language_info: { name: "polyglot-notebook" },
      },
      cells: [
        { cell_type: "markdown", metadata: { polyglot_notebook: { kernelName: "markdown" } } },
        ...[
          { dotnet_interactive: { language: "fsharp" } },
          { polyglot_notebook: { kernelName: "sql-sales" } },
          {},
        ].map((metadata) => ({ cell_type: "code", metadata, source: "x" })),
      ],
    }),
  );
  expect("cells" in notebook && notebook.language).toBe("C#");
  expect("cells" in notebook && notebook.cells.map((cell) => cell.language)).toEqual([
    undefined,
    "F#",
    "sql",
    undefined,
  ]);
});
