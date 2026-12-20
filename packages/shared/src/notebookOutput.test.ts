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

it("strips multi-line terminal control strings in a notebook stream", () => {
  expect(notebookStreamText("a\u001bPq#0;2;0;0;0\n#0!10~\u001b\\b\n")).toBe("ab\n");
  expect(notebookStreamText("a\u001b_Ga=T;foo\nbar\u001b\\b\n")).toBe("ab\n");
  expect(notebookStreamText("a\u0098sos\nline2\u009cb\u009epm\nline2\u009cc\n")).toBe("abc\n");
  expect(notebookStreamText("a\u0090dcs\nline2\u009cb\u009fapc\nline2\u009cc\n")).toBe("abc\n");
  expect(notebookStreamText("a\u001bXsos\nline2\u0018b\u001b^pm\nline2\u001ac\n")).toBe("abc\n");
  expect(notebookStreamText("a\u001b\0Ppay\nload\u001b\0\\b\n")).toBe("ab\n");
  expect(notebookStreamText("a\u001bPpay\nlo\u0085ad\u001b\\b\n")).toBe("ab\n");
  // Bare ESC ends an open control string, so ESC E starts a new line as in single-line input.
  expect(notebookStreamText("a\u001bPpay\nlo\u001bEad\u001b\\b\n")).toBe("a\nad\u001b\\b\n");
  expect(notebookStreamText("a\u001bPpay\u001bEad\u001b\\b\n")).toBe("a\nad\u001b\\b\n");
  // Removing a control string must not let following text finish an ESC sequence it canceled.
  expect(notebookStreamText("a\u001b[\u001bPpay\nload\u001b\\PASS\n")).toBe("aPASS\n");
  expect(notebookStreamText("a\u001b[\u001b[\u001bPpayload\u001b\\PASS\n")).toBe("aPASS\n");
  expect(notebookStreamText("a\u001b[12;34\u001bPpayload\u001b\\PASS\n")).toBe("aPASS\n");
});

it("strips single-line and multi-line terminal control strings in notebook plain text", () => {
  expect(notebookPlainText("a\u001bPpayload\u001b\\b\n")).toBe("ab\n");
  expect(notebookPlainText("a\u001bPq#0;2;0;0;0\n#0!10~\u001b\\b\n")).toBe("ab\n");
  expect(notebookPlainText("a\u001b_Ga=T;foo\nbar\u001b\\b\n")).toBe("ab\n");
  expect(
    notebookPlainText("a\u0090dcs\u009cb\u0098sos\n2\u009c\u009epm\n2\u009c\u009fapc\u009cc\n"),
  ).toBe("abc\n");
  expect(notebookPlainText("a\u001b[\u001bPpayload\u001b\\PASS\n")).toBe("aPASS\n");
  expect(notebookPlainText("\u001b[31mred\u001b[0m\u001b]0;title\u0007 plain\n")).toBe(
    "red plain\n",
  );
  expect(notebookPlainText("a\u001b(B\u001bPpayload\u001b\\b\n")).toBe("ab\n");
  expect(notebookPlainText("a\u001b[31m\u001bPpayload\u001b\\b\n")).toBe("ab\n");
});

it("strips unclosed control strings at EOF in linear time", () => {
  expect(notebookStreamText("a\u001bPline1\nline2")).toBe("a");
  expect(notebookStreamText("a\u001bPline1\nline2\u001b")).toBe("a");
  expect(notebookPlainText("a\u001bPline1\nline2")).toBe("a");
  expect(notebookPlainText("a\u0098sos\nline2")).toBe("a");
  expect(notebookPlainText("a\u001bP" + "x".repeat(50_000))).toBe("a");
  expect(notebookStreamText("a" + "\u001b[0".repeat(20_000) + "\u001bPpay\nload\u001b\\b")).toBe(
    "ab",
  );
  expect(notebookStreamText("ok\u001b]0;title\u0007\r\u001b[2Kdone\b!\n")).toBe("don!\n");
});
