import { expect, it } from "vite-plus/test";

import { notebookPlainText, notebookStreamText } from "./notebookOutput.ts";

it.each([
  ["Processing…\r\u001b[2KDone", "Done"],
  ["NOT READY\r\u001b[4P", "READY"],
  ["12 failed | done\rOK\u001b[7X!", "OK!       | done"],
  ["Status: waiting\r\u001b[9G\u001b[Kdone", "Status: done"],
  [
    "Before\nInstalling dependencies with npm\r\u001b[JInstalled\nInstalling tools\rReady\u009b0\0J\nAfter\n",
    "Before\nInstalled\nReady\nAfter\n",
  ],
  ["a\tb\u001b[J", "a\tb"],
  ["one\u001b]0;window\ntitle\u0007two\nworking\r\u001b[Jok", "onetwo\nok"],
  ["Result: FAIL\u001b[9`PASS", "Result: PASS"],
  ["Status: FAIL\r\u001b[8aPASS", "Status: PASS"],
  ["FAIL\rPAS\u001b[1b", "PASS"],
  ["=\u001b[79b\r\u001b[2C\u001b[KPASS", "==PASS"],
  ["ABCDE\r\u001b[X\u001b[C\u001b[b", "  CDE"],
  ["10%\b\b\b20%\b\b\b30%", "30%"],
  ["10%\u001b[3D20%", "20%"],
  ["a\tBAD\u001b[ZOK!", "a       OK!"],
  ["lint:   FAIL\r\u001b[IPASS", "lint:   PASS"],
  ["\u001b[I\u001b[5CX", " ".repeat(13) + "X"],
  ["FAIL\u001b[10I!\r\u001b[2K".repeat(30) + "lint:\u001b[IPASS", "lint:   PASS"],
  ["FAIL\u001b[10I!" + "\r\u001b[99X".repeat(30) + "\r\u001b[2KOK", "OK"],
  ["task: ready\r\u001b[6C\u001b[2@✓ ", "task: ✓ ready"],
  ["ready\r\u001b[2@✓ ", "✓ ready"],
  ["\u001b[1mbold\u001b(B\u001b[m text\n", "bold text\n"],
  ["\u001b8\ra\n", "a\n"],
  ["web: FAIL\u0085api: PASS\r\n", "web: FAIL\napi: PASS\r\n"],
  ["web: FAIL\u001bEapi: PASS\r\n", "web: FAIL\napi: PASS\r\n"],
  ["a\u001bPpay\u0085load\u001b\\b\u001b[K\n", "ab\n"],
  ["a\u001bPpayload\u001b\\\u0085b\u001b[K\n", "a\nb\n"],
])(
  "applies horizontal cursor movement and line erases in a notebook stream (%#)",
  (input, expected) => {
    expect(notebookStreamText(input)).toBe(expected);
  },
);

it.each([
  ["\u001b7", "\u001b8"],
  ["\u001b[s", "\u001b[u"],
  ["\u009bs", "\u009bu"],
])("replays a cursor restore within the same saved notebook line (%#)", (save, restore) => {
  expect(notebookStreamText(`Status: ${save}10%${restore}20%\nReady\n`)).toBe(
    "Status: 20%\nReady\n",
  );
  expect(notebookStreamText(`Status: ${save}10%\n${restore}20%\n`)).toBe("Status: 10%\n20%\n");
});

it("hides a terminal reset in a saved notebook stream, as it hides a screen clear", () => {
  // Python scripts clear the console with print("\033c"); the rows before it stay.
  expect(notebookStreamText("Epoch 1: loss 0.52\n\u001bcEpoch 2: loss 0.31\n")).toBe(
    "Epoch 1: loss 0.52\nEpoch 2: loss 0.31\n",
  );
  expect(notebookStreamText("\u001bcStatus: 10%\r\u001b[KStatus: done\n")).toBe("Status: done\n");
  // A reset's ESC also ends an open control string or CSI, so the text after it stays.
  expect(notebookStreamText("A\n\u001bPp\u001bcText\u001b[K\n")).toBe("A\nText\n");
  expect(notebookStreamText("A\n\u001b[\u001bcPASS\u001b[K\n")).toBe("A\nPASS\n");
});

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
  expect(notebookStreamText("\u001b[999999999Id")).toBe(" ".repeat(256) + "d");
});

it("strips terminal control strings in a notebook stream without line edits", () => {
  expect(notebookStreamText("a\u001bPpayload\u001b\\b\n")).toBe("ab\n");
  expect(notebookStreamText("a\u001b_Ga=T;foo\rbar\u001b\\b\n")).toBe("ab\n");
  expect(
    notebookStreamText("a\u0090dcs\u009cb\u0098sos\u009c\u009epm\u009c\u009fapc\u009cc\n"),
  ).toBe("abc\n");
});

it("strips ESC-opened control strings that span lines", () => {
  // A sixel image is a DCS payload with one row per line; kitty graphics use APC.
  const sixel = "a\u001bPq#0;2;0;0;0\n#0!10~\u001b\\b\nnext\n";
  expect(notebookStreamText(sixel)).toBe("ab\nnext\n");
  expect(notebookPlainText(sixel)).toBe("ab\nnext\n");
  expect(notebookStreamText("a\u001b_Ga=T;foo\r\nbar\u001b\\b\u001b[K\n")).toBe("ab\n");
  // The string cancels an unfinished CSI before it, so the text after it stays.
  expect(notebookStreamText("a\u001b[12;34\u001bPpay\nload\u001b\\PASS\n")).toBe("aPASS\n");
  expect(notebookPlainText("a\u001b[12;34\u001bPpay\nload\u001b\\PASS\n")).toBe("aPASS\n");
  // Output cut off inside the payload hides the rest of it.
  expect(notebookStreamText("a\u001bPfirst\nsecond")).toBe("a");
  expect(notebookPlainText("a\u001bPfirst\nsecond")).toBe("a");
  // An unfinished 8-bit CSI before an ESC-opened control string is dropped as in plain text.
  for (const opener of ["P", "X", "^", "_"]) {
    const input = `a\u009b12;34\u001b${opener}pay\nload\u001b\\PASS\n`;
    expect(notebookStreamText(input)).toBe("aPASS\n");
    expect(notebookPlainText(input)).toBe("aPASS\n");
  }
  expect(notebookStreamText("a\u009b12;34\u001b]0;pay\nload\u0007PASS\n")).toBe("aPASS\n");
  expect(notebookPlainText("a\u009b12;34\u001b]0;pay\nload\u0007PASS\n")).toBe("aPASS\n");
  expect(notebookStreamText("a\u009b12;34\u001bPfirst\nsecond")).toBe("a");
  expect(notebookPlainText("a\u009b12;34\u001bPfirst\nsecond")).toBe("a");
  // A CSI that interrupts the string and is itself canceled still goes through replay.
  expect(notebookStreamText("a\u001bPpay\nload\u001b[12;3\u001b[32mDone")).toBe("aDone");
});

it("drops unfinished CSI sequences canceled by ESC E in a notebook stream", () => {
  expect(notebookStreamText("a\u001b[12;34\u001bEb\n")).toBe("a\nb\n");
  expect(notebookStreamText("a\u009b12;34\u001bEb\n")).toBe("a\nb\n");
  expect(notebookStreamText("a\u001b[12;34\u001b\0Eb\n")).toBe("a\nb\n");
  expect(notebookStreamText("a\u001b[K\u009b12;34\u001bEb\n")).toBe("a\nb\n");
  expect(notebookStreamText("a\u001b[12;34\u001bPpay\u001bEb\n")).toBe("a\nb\n");
  expect(notebookStreamText("a\u001b[32m\u001bEb\n")).toBe("a\nb\n");
  expect(notebookStreamText("a\u001b[12;34\u001bEb\u001b[K\n")).toBe("a\nb\n");
  expect(notebookStreamText("a\u009b12;34\u001bEb\u001b[K\n")).toBe("a\nb\n");
  // Completed ST-terminated control strings before ESC E must stay intact so replay hides ST too.
  expect(notebookStreamText("a\u001bPpay\u001b\\\u001bEb\n")).toBe("a\nb\n");
  expect(notebookStreamText("a\u001b_Gf=100;AAAA\u001b\\\u001bEb\n")).toBe("a\nb\n");
  expect(notebookStreamText("a\u001bPpay\nload\u001b\\\u001bEb\n")).toBe("a\nb\n");
  expect(notebookStreamText("a\u001b_Ga=T;foo\nbar\u001b\\\u001bEb\n")).toBe("a\nb\n");
  expect(notebookStreamText("a\u001bPpay\u001b\\\u001b[32m\u001bEb\n")).toBe("a\nb\n");
  expect(notebookStreamText("a\u001bPpay\u001b\0\\\u001bEb\n")).toBe("a\nb\n");
});

it("keeps rows between 8-bit control string bytes, which are letters in latin-1 text", () => {
  const series = "0 Bo\u009eena\n1 Anna\n2 c\u009cur\n3 x";
  expect(notebookPlainText(series)).toBe(series);
  expect(notebookStreamText(series)).toBe("0 Bo\n1 Anna\n2 c\u009cur\n3 x");
});
