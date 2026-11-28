import { expect, it } from "vite-plus/test";

import { notebookStreamText } from "./notebookOutput.ts";

it.each([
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
