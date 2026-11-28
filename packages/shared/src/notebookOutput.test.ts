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
  ["keep\u001b]0;\u001b[2K\u0007end\u001b[1GX", "keependX"],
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
