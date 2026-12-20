import { expect, it } from "vite-plus/test";

import { notebookStreamText } from "./notebookOutput.ts";

it.each([
  ["Processing…\r\u001b[2KDone", "Done"],
  ["NOT READY\r\u001b[4P", "READY"],
  ["12 failed | done\rOK\u001b[7X!", "OK!       | done"],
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
