import { expect, it } from "vite-plus/test";

import { createReadOnlyPromptFilter } from "./terminalOutput.ts";

const REDRAWS = "\x1b]133;A;redraw=1\x07";
const KEEPS = "\x1b]133;A;redraw=0\x07";

it.each(["1", "last"])(
  "turns off a redraw=%s mark that ends after the viewer turns read-only",
  (redraw) => {
    const filter = createReadOnlyPromptFilter();
    const written = [
      filter.filter("done\r\n\x1b]133;A;redraw=", false),
      filter.filter(`${redraw}\x07$ `, true),
    ];
    expect(written.join("")).toBe(`done\r\n${KEEPS}$ `);
  },
);

it("turns off a whole redraw=1 mark that ends a read-only viewer's output", () => {
  const filter = createReadOnlyPromptFilter();
  expect(filter.filter("done\r\n\x1b]133;A;redraw=1", true)).toBe("done\r\n\x1b]133;A;redraw=0");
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
