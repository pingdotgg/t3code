import { expect, it } from "vite-plus/test";

import { thoughtPreviewDirection, thoughtPreviewNodes } from "./thoughtPreview.ts";

const textOf = (nodes: ReadonlyArray<Node>) =>
  nodes.map((node) => (node instanceof Text ? node.data : "[math]")).join("");

it("flattens a thought to one line of text, keeping its formulas drawn inline", () => {
  const nodes = thoughtPreviewNodes(
    [
      "Weigh $x^2$ against **the cost** and `code`, see [the docs](https://example.com) <b>now</b>.",
      "",
      "- one",
      "- two",
      "",
      "$$y=1$$",
    ].join("\n"),
    "Thought",
  );
  expect(textOf(nodes)).toBe(
    "Weigh [math] against the cost and code, see the docs now. one two [math]",
  );
  const formulas = nodes.filter((node): node is Element => node instanceof Element);
  expect(formulas.map((svg) => svg.getAttribute("aria-label"))).toEqual(["x^2", "y=1"]);
  // A display formula shows inline, as apps/web's preview draws it.
  expect(formulas[1]?.getAttribute("style")).toBe(
    "display:inline;vertical-align:middle;overflow:visible",
  );
});

it("shows the fallback for a thought with no text, and cuts a long one", () => {
  expect(textOf(thoughtPreviewNodes("", "Thought"))).toBe("Thought");
  expect(textOf(thoughtPreviewNodes("a ".repeat(3_000), "Thought")).length).toBeLessThanOrEqual(
    2_048,
  );
});

it("keeps code in angle brackets in an already-flattened live thought, as apps/web", () => {
  const line = "verify bold/path, <Button>, Promise<void> and (a+b)**2 = 4.";
  expect(textOf(thoughtPreviewNodes(line, "Thought", "text"))).toBe(line);
});

it.each([
  ["هذا نص عربي يشرح الخطة", "rtl"],
  // A link's target is not shown, so it cannot turn a right-to-left label around.
  ["[هذا نص عربي](https://example.com/a/long/english/path/to/somewhere)", "rtl"],
  ["Read [the docs](https://example.com/عربي/عربي/عربي)", "ltr"],
])("a collapsed thought %j reads %s, as apps/web (#61743)", (source, direction) => {
  expect(thoughtPreviewDirection(source)).toBe(direction);
});
