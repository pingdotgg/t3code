import { expect, it } from "vite-plus/test";

import { createReadOnlyPromptFilter } from "./terminalOutput.ts";

const REDRAWS = "\x1b]133;A;redraw=1\x07";
const KEEPS = "\x1b]133;A;redraw=0\x07";

it("turns off a redraw mark that ends after the viewer turns read-only", () => {
  const filter = createReadOnlyPromptFilter();
  const written = [
    filter.filter("done\r\n\x1b]133;A;re", false),
    filter.filter("draw=1\x07$ ", true),
  ];
  expect(written.join("")).toBe(`done\r\n${KEEPS}$ `);
});

it("passes a writable viewer's output through unchanged, a held mark start included", () => {
  const filter = createReadOnlyPromptFilter();
  const written = [
    filter.filter("done\r\n\x1b]133;A;re", false),
    filter.filter("draw=1\x07$ ", false),
  ];
  expect(written.join("")).toBe(`done\r\n${REDRAWS}$ `);
  expect(filter.filter("\x1b[0m", false)).toBe("\x1b[0m");
});
