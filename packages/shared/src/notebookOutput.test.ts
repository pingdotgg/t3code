import { expect, it } from "vite-plus/test";

import { notebookStreamText } from "./notebookOutput.ts";

it.each([
  ["Processing…\r\u001b[2KDone", "Done"],
  ["Status: waiting\r\u001b[9G\u001b[Kdone", "Status: done"],
  ["Status: waiting\u001b[7D\u001b[Kdone", "Status: done"],
  ["Status: waiting\u001b[1;9f\u001b[Kdone", "Status: done"],
  ["\u009b31mStatus: waiting\r\u009b9G\u009bKdone", "Status: done"],
  ["HELLO\u001b[s\u001b[1G\u001b[KX\u001b[u!", "X    !"],
  ["def\u001b[F\u001b[Kdone", "done"],
  ["A\u001b[31ḿ\u001b[K", "Á"],
  ["界界界\rABC\rX\u001b[KDone", "XDone"],
  ["界界界\rABC\rX\u001b[1K!", " !C 界"],
  ["keep\u001b]0;\u009b2K\u0007end", "keepend"],
  ["keep\u001b]0;\u001b[2K\u0007end", "    end"],
  ["界".repeat(8_000) + "\rX".repeat(5_000) + "\r\u001b[2KDone", "Done"],
  ["á".repeat(110_000) + "\u001b[K".repeat(110_000) + "\r\u001b[2KDone", "Done"],
  [
    "a".repeat(1_000_000) + "\u001b[1K".repeat(1_000_000) + "\r" + "a".repeat(1_000_000),
    "a".repeat(1_000_000),
  ],
  ["a" + "\u001b[999999C\u001b[2Kb\u001b[1G".repeat(100_000), "a" + "b".repeat(100_000)],
])(
  "applies horizontal cursor movement and line erases in a notebook stream (%#)",
  (input, expected) => {
    expect(notebookStreamText(input)).toBe(expected);
  },
);

it("bounds cursor padding across many short notebook lines", () => {
  const input = "\u001b[999999999C\u001b[Kb\n\u009b999999999G\u009bKc\n".repeat(200);
  const output = notebookStreamText(input);
  expect(output.length).toBeLessThanOrEqual(input.length + 400);
  expect(
    output
      .trim()
      .split("\n")
      .map((line) => line.trimStart()),
  ).toEqual(Array.from({ length: 200 }, () => ["b", "c"]).flat());
});

it.each([
  ["\u001b]8;;https://example.com\u001b\\visible label\u001b]8;;\u001b\\", "visible label"],
  ["a \u001b]8;id=1;https://example.com\u0007link\u001b]8;;\u0007 b\nnext", "a link b\nnext"],
])("hides OSC 8 hyperlink wrappers in a notebook stream (%#)", (input, expected) => {
  expect(notebookStreamText(input)).toBe(expected);
});

it("keeps text after an OSC 8 opener cancelled before its terminator", () => {
  const output = notebookStreamText(
    "\u001b]8;;https://a.test\u0018label\u001b]8;;\u001b\\\n\u001b]8;;https://b.test\nnext\u0007",
  );
  expect(output).toContain("label");
  expect(output).toContain("next");
});
