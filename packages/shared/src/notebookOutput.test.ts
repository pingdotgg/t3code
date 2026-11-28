import { expect, it } from "vite-plus/test";

import { notebookStreamText } from "./notebookOutput.ts";

it.each([
  ["x".repeat(70_000) + "\u001b[K!", "x".repeat(70_000) + "!"],
  ["x".repeat(150_000) + "end\u001b[150001G\u001b[K!", "x".repeat(150_000) + "!"],
  ["A" + "x".repeat(65_536) + "\u001b[2G\u001b[K", "A"],
  ["A\r\u0301\r\u001b[2G\u001b[K", "\u0301A"],
  ["A\u0301\rX\u001b[K", "X"],
  ["A\u0301B\r\u001b[2G\u001b[K", "A\u0301"],
  ["keep\u001b]0;\u009b2K\u0007end", "keepend"],
  ["keep\u001b]0;\u001b[2K\u0007end", "    end"],
  ["keep\u001b]0;\u001b[2K\u0007end\u001b[1GX", "X   end"],
  ["keep\u001b]0;\u009b2K\u001b\\end", "keepend"],
  ["waiting\u001b]0;unfinished\u001b[1G\u001b[2KDone", "Done"],
  ["progress\u001bPpayload\u001b[2KDone", "        Done"],
  ["progress\u001b^payload\u001b[2KDone", "        Done"],
  ["progress\u001b_payload\u001b[2KDone", "        Done"],
  ["HELLO\u001b[s\u001b[1G\u001b[KX\u001b[u!", "X    !"],
  ["HELLO\u001b7\u001b[1G\u001b[KX\u001b8Y", "X    Y"],
  ["def\u001b[1E\u001b[Kdone", "done"],
  ["def\u001b[F\u001b[Kdone", "done"],
  ["A\u001b[31m\u0301\u001b[K", "A\u0301"],
  ["\u009b31mStatus: waiting\r\u009b9G\u009bKdone", "Status: done"],
  ["Status: waiting\u001b[1;9f\u001b[Kdone", "Status: done"],
  ["Status: waiting\r\u001b[2;9H\u001b[Kdone", "Status: done"],
  ["waiting\u001b[H\u001b[Kdone", "done"],
  ["Processing\r\u009b2KDone", "Done"],
  ["Processing…\u001b[2K\u001b[1GDone", "Done"],
  ["Status: waiting\r\u001b[9G\u001b[Kdone", "Status: done"],
  ["Status: waiting\u001b[7D\u001b[Kdone", "Status: done"],
  ["Status: waiting\r\u001b[8C\u001b[Kdone", "Status: done"],
  ["界界界界界\u001b[2K!", "          !"],
  ["界".repeat(8_000) + "\rX".repeat(5_000) + "\r\u001b[2KDone", "Done"],
  ["界界界\rABC\rX\u001b[KDone", "XDone"],
  ["界界界\rABC\rX\u001b[1K!", " !C 界"],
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
