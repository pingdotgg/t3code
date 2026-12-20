import { describe, expect, it } from "vite-plus/test";

import {
  appendTerminalOutput,
  EMPTY_TERMINAL_OUTPUT,
  normalizeTerminalOutput,
  TERMINAL_OUTPUT_TAIL_CHARS,
  TERMINAL_PALETTES,
  terminalOutputCollapseRedraws,
  terminalOutputPlainText,
  terminalOutputReplayLineEdits,
  terminalOutputResumeText,
  terminalOutputSpans,
  terminalOutputTail,
  type TerminalOutputState,
} from "./terminalOutput.ts";

function feed(chunks: ReadonlyArray<string>, maxChars?: number): TerminalOutputState {
  return chunks.reduce(
    (state, chunk) => appendTerminalOutput(state, chunk, maxChars),
    EMPTY_TERMINAL_OUTPUT,
  );
}

describe("terminalOutputCollapseRedraws", () => {
  it.each([
    ["12345\r进度", "进度5"],
    ["a界b\rXY", "XY b"],
    ["e\u0301a\rZ", "Za"],
    ["a\r\nxy\rz\rw\nkeep\nb\rc\r", "a\nwy\nkeep\nc"],
  ])("uses terminal columns for a saved redraw: %j", (input, expected) => {
    expect(terminalOutputCollapseRedraws(input)).toBe(expected);
    expect(terminalOutputPlainText(feed([input]).text)).toBe(expected);
  });
});

describe("appendTerminalOutput", () => {
  it.each([
    ["lint:   FAIL\r\tPASS", "lint:   PASS"],
    // Fields of one redraw cut wide glyphs: a cut glyph's cells turn blank and its mark goes.
    ["0123456进\u0301 9abcde进\u0301x\r01234567\tZ", "01234567  9abcdeZ x"],
  ])("keeps the cells a tab skips in a redraw: %j", (input, expected) => {
    expect(terminalOutputPlainText(feed([input]).text)).toBe(expected);
  });

  const red = "\u001b[0;31mX\u001b[0m";
  it.each([
    ["abc\u001b[\r31mX", red + "bc"],
    ["abc\u001b\r[31mX", red + "bc"],
    ["abc\u001b[\u0007\r31mX", red + "bc"],
    ["abc\u001b\n[31mX", "abc\n" + red],
    ["abcde\u001b\b\b[31mX", "abc" + red + "e"],
    ["abc\u001b\r\u001b[31mX", red + "bc"],
    ["abc\u001b\rXhidden\u001b\\Z", "Zbc"],
  ])("applies line controls inside an escape across every split: %j", (input, expected) => {
    for (let cut = 0; cut <= input.length; cut += 1) {
      const state = appendTerminalOutput(EMPTY_TERMINAL_OUTPUT, input.slice(0, cut));
      const resumed = feed([terminalOutputResumeText(state)]);
      expect(appendTerminalOutput(state, input.slice(cut)).text).toBe(expected);
      expect(appendTerminalOutput(resumed, input.slice(cut)).text).toBe(expected);
    }
  });

  it("applies C1 next line to live and resumed output", () => {
    const first = feed(["web: FAIL\u0085"]);
    const expected = "web: FAIL\napi: PASS";
    expect(appendTerminalOutput(first, "api: PASS").text).toBe(expected);
    expect(feed([terminalOutputResumeText(first), "api: PASS"]).text).toBe(expected);
  });

  it("keeps only the latest frame of a carriage-return progress bar", () => {
    expect(feed(["[1/3]", "\r[2/3]", "\r[3/3] done\nnext"]).text).toBe("[3/3] done\nnext");
  });

  it.each([
    ["😀\u001b[1Gx", "x "],
    ["界a\u001b[3GZ", "界Z"],
    ["e\u0301a\u001b[2GZ", "e\u0301Z"],
    ["𐐀a\u001b[2GZ", "𐐀Z"],
    ["界a\bZ", "界Z"],
    ["界a\u001b[2GZ", " Za"],
    ["a界b\rXY", "XY b"],
    ["e\u0301a\rZ", "Za"],
    ["界a\u001b[2G\u001b[K", " "],
    ["界a\u001b[1G\u001b[1K", "  a"],
    ["\u001b[31m界\u001b[32ma\u001b[3GZ", "界Z"],
    ["e\u001b[31m\u0301a\u001b[1GZ", "Za"],
  ])("overwrites Unicode at terminal columns: %j", (input, expected) => {
    expect(terminalOutputPlainText(feed([input]).text)).toBe(expected);
    for (let cut = 1; cut < input.length; cut += 1) {
      const source = feed([input.slice(0, cut)]);
      const chunk = input.slice(cut);
      expect(terminalOutputPlainText(appendTerminalOutput(source, chunk).text)).toBe(expected);
      expect(terminalOutputPlainText(feed([terminalOutputResumeText(source), chunk]).text)).toBe(
        expected,
      );
    }
  });

  it("deletes lines at the cursor row and moves the rest up", () => {
    expect(feed(["a\nb\nc\u001b[A\u001b[M\n"]).text).toBe("a\nc\n");
    expect(feed(["a\nb\nc\u001b[A\u001b[M\u001b[BZ"]).text).toBe("a\nc\nZ");
  });

  it("redraws several lines in place when the cursor moves up", () => {
    const frames = [
      "layer a: 10%\nlayer b: 10%\n",
      "\u001b[2A\u001b[2Klayer a: 60%\n\u001b[2Klayer b: 40%\n",
      "\u001b[2A\u001b[2Klayer a: done\n\u001b[2Klayer b: done\n",
    ];
    expect(feed(frames).text).toBe("layer a: done\nlayer b: done\n");
  });

  it("inserts blank lines at the cursor row and moves the rest down", () => {
    expect(feed(["a\nb\u001b[A\r\u001b[Lx\n"]).text).toBe("x\na\nb");
  });

  it("inserts cells without overwriting the rest of command output", () => {
    expect(feed(["task: ready\r\u001b[6C\u001b[2@✓ "]).text).toBe("task: ✓ ready");
    expect(feed(["abcd\r\u001b[2C\u001b[@X"]).text).toBe("abXcd");
  });

  it("repeats the previous character a bounded number of times", () => {
    expect(feed(["=\u001b[9b|进\u001b[2b"]).text).toBe("==========|进进进");
    expect(feed(["e\u0301\u001b[2b|ab\u001b[C\u001b[2b"]).text).toBe("e\u0301e\u0301e\u0301|ab");
    expect(feed(["a\u001b[999999999b"], 8).text).toBe("aaaaaaaa");
    const marks = feed([`a${"\u0301".repeat(8_200)}\u001b[999999999b`]).text;
    expect(marks.length).toBeLessThanOrEqual(65_536);
  });

  it("erases only the requested columns without moving the cursor", () => {
    expect(feed(["22 errors | done\rOK\u001b[7", "X!"]).text).toBe("OK!       | done");
  });

  it("moves to an absolute row without changing the column", () => {
    expect(feed(["first\nabcd\nXY\u001b[2d!"]).text).toBe("first\nab!d\nXY");
  });

  it("starts over on a terminal reset", () => {
    expect(feed(["old output\nmore\u001b[31m\u001bcfresh\n"]).text).toBe("fresh\n");
  });

  it("keeps earlier output when cursor positioning reaches a blank row", () => {
    const source = feed(["web: FAIL\u001b[2;1H"]);
    const resumed = feed([terminalOutputResumeText(source), "api: PASS"]);
    expect(appendTerminalOutput(source, "api: PASS").text).toBe("web: FAIL\napi: PASS");
    expect(resumed.text).toBe("web: FAIL\napi: PASS");
  });

  it("bounds cursor positioning while keeping earlier rows", () => {
    const source = feed(["first\u001b[999999;1H"]);
    expect(source.screen.lines).toHaveLength(64);
    expect(appendTerminalOutput(source, "last").text).toBe("first" + "\n".repeat(63) + "last");
  });

  it("treats CRLF as one newline even when the pair is split across chunks", () => {
    const state = feed(["one\r", "\ntwo\r\n"]);
    expect(state.text).toBe("one\ntwo\n");
    expect(state.pending).toBe("");
  });

  it("places the cursor by display width after Unicode and CRLF output", () => {
    const state = feed(["进度\r\n完成", "\u001b[2Dx"]);
    expect(state.text).toBe("进度\n完x ");
    expect(state.text).toBe(feed([..."进度\r\n完成", "\u001b[2Dx"]).text);
  });

  it("moves the cursor for the ECMA-48 aliases of CHA, CUF and CUD", () => {
    expect(feed(["abcdef\r\u001b[4`X"]).text).toBe("abcXef");
    expect(feed(["abcdef\r\u001b[2aX"]).text).toBe("abXdef");
    expect(feed(["a\nb\nc\u001b[2A\u001b[1eX"]).text).toBe("a\nbX\nc");
  });

  it("moves to the next line on vertical tab and form feed, also inside a CSI", () => {
    expect(feed(["one\u000btwo\u000cthree"]).text).toBe("one\ntwo\nthree");
    expect(feed(["a\u001b[3\u000c1mb"]).text).toBe("a\n\u001b[0;31mb\u001b[0m");
  });

  it("scrolls command output without moving the cursor on a redraw", () => {
    const rows = "compile: FAIL\nunit: PASS\nlint: PASS\u001b[2;1H";
    const down = feed([rows, "\u001b[", "T"]);
    expect(feed([rows, "\u001b[0S"]).text).toBe("unit: PASS\nlint: PASS");
    expect(feed([terminalOutputResumeText(down), "all: PASS\u001b[K"]).text).toBe(
      "\nall: PASS\nunit: PASS\nlint: PASS",
    );
  });

  it("reverse-index at the top scrolls output down without moving the cursor column", () => {
    const lines = "first line\r\nsecond line";
    const start = `${lines}\u001b[1;3H`;
    expect(feed([start + "\u001bMX"]).text).toBe("  X\nfirst line\nsecond line");

    const scrolled = feed([start + "\u001bM"]);
    const resumed = feed([terminalOutputResumeText(scrolled), "X"]);
    expect(resumed.text).toBe("  X\nfirst line\nsecond line");
    expect(feed([lines + "\u001b[2;3H\u001bMX"]).text).toBe("fiXst line\nsecond line");
  });

  it("keeps reverse-index bounded to the live window and leaves a blank screen blank", () => {
    const rows = Array.from({ length: 64 }, (_, index) => `row ${index}`);
    const scrolled = feed([rows.join("\n"), "\u001b[H\u001bMX"]);
    expect(scrolled.screen.lines).toHaveLength(64);
    expect(scrolled.text).toBe(["X", ...rows.slice(0, -1)].join("\n"));
    expect(feed(["\u001bM"]).text).toBe("");
  });

  it("moves to the next line on ESC E, keeping the column on ESC D", () => {
    expect(feed(["one\u001bEtwo\u001bDthree"]).text).toBe("one\ntwo\n   three");
  });

  it("holds an escape sequence split across chunks until it finishes", () => {
    const first = appendTerminalOutput(EMPTY_TERMINAL_OUTPUT, "red: \u001b[3");
    expect(first.text).toBe("red: ");
    expect(feed(["red: \u001b[3", "1mR\u001b[0m"]).text).toBe("red: \u001b[0;31mR\u001b[0m");
    expect(
      terminalOutputSpans(feed(["\u001b[38:2::12:", "34:56mR"]).text, TERMINAL_PALETTES.dark),
    ).toEqual([{ text: "R", style: { color: "rgb(12,34,56)" } }]);
  });

  it.each(["\u001b[3", "\u001b]0;title"])(
    "keeps output after CAN or SUB cancels %j, wherever the chunk splits",
    (sequence) => {
      for (const cancel of ["\u0018", "\u001a"]) {
        const input = `before${sequence}${cancel}Ready`;
        for (let cut = 0; cut <= input.length; cut += 1) {
          expect(feed([input.slice(0, cut), input.slice(cut)]).text).toBe("beforeReady");
        }
      }
    },
  );

  it.each([
    ["构建失败\nError", "before建失败\nError"],
    ["😀 ok", "before ok"],
    ["\ud83dX", "beforeX"],
  ])("keeps output after non-ASCII %j aborts an unfinished CSI", (tail, expected) => {
    const input = `before\u001b[3${tail}`;
    for (let cut = 0; cut <= input.length; cut += 1) {
      expect(feed([input.slice(0, cut), input.slice(cut)]).text).toBe(expected);
    }
  });

  it("keeps a bounded tail that starts on a fresh line", () => {
    const lines = Array.from({ length: 2_000 }, (_, index) => `line ${index}`).join("\n");
    const state = feed([lines], 1_000);
    expect(state.truncated).toBe(true);
    expect(state.text.length).toBeLessThanOrEqual(1_000);
    expect(state.text.startsWith("line ")).toBe(true);
    expect(state.text.endsWith("line 1999")).toBe(true);
    // A newline a quarter of the budget past the cut is too far to start on.
    expect(feed(["abcdefgh\nij\nklmnop"], 8).text).toBe("klmnop");
    expect(feed(["abcdefgh\nijk\nlmnop"], 8).text).toBe("jk\nlmnop");
  });

  it("keeps the first complete line when output exactly fills the tail", () => {
    const exactDefault = `ok\n${"x".repeat(TERMINAL_OUTPUT_TAIL_CHARS - 3)}`;
    expect(normalizeTerminalOutput(`junk\n${exactDefault}`)).toEqual({
      text: exactDefault,
      truncated: true,
    });

    // Cut landing right between a settled part ending in "\n", an empty settledTail, and the window.
    const seeded = feed([`${"old\n".repeat(70)}`], 20);
    const nextWindow =
      seeded.screen.lines.map((line) => line.map((run) => run.text).join("")).join("\n") + "z";
    const exactWindow = appendTerminalOutput(seeded, "z", nextWindow.length);
    expect(seeded.screen.settled[0].endsWith("\n")).toBe(true);
    expect(seeded.screen.settled[1]).toBe("");
    expect(exactWindow.text).toBe(nextWindow);
    expect(exactWindow.truncated).toBe(true);
  });

  it("keeps Unicode tails bounded without shifting saved cursor columns", () => {
    const source = feed(["界界e\u0301\u001b7ab"], 4);
    expect(source.text).toBe("e\u0301ab");
    expect(source.screen.col).toBe(3);
    expect(source.screen.saved?.col).toBe(1);
    expect(appendTerminalOutput(source, "\u001b8Z", 4).text).toBe("e\u0301Zb");
    expect(feed([terminalOutputResumeText(source), "\u001b8Z"], 4).text).toBe("e\u0301Zb");
    expect(feed(["𐐀a"], 2).text).toBe("a");
    expect(feed(["e\u0301ab"], 3).text).toBe("ab");
    const wide = feed(["界".repeat(40_000), "\u001b7"]);
    expect(feed([terminalOutputResumeText(wide)]).screen.col).toBe(wide.screen.col);
  });

  it.each([".", "界", "😀", "\u001b[31m界\u001b[0m"])(
    "stays bounded across many appends of huge output, including one endless line of %s",
    (character) => {
      let state = EMPTY_TERMINAL_OUTPUT;
      for (let index = 0; index < 5_000; index += 1) {
        state = appendTerminalOutput(state, "y\n".repeat(200), 4_096);
      }
      expect(state.text.length).toBeLessThanOrEqual(4_096);
      expect(state.truncated).toBe(true);
      for (let index = 0; index < 1_000; index += 1) {
        state = appendTerminalOutput(state, character.repeat(100), 4_096);
      }
      expect(terminalOutputPlainText(state.text).length).toBeLessThanOrEqual(4_096);
      expect(terminalOutputPlainText(state.text).endsWith(terminalOutputPlainText(character))).toBe(
        true,
      );
    },
  );

  it("hides a long string sequence's payload however it is split into chunks", () => {
    const input = `a\u001b]0;${"t".repeat(100)}\u0007b`;
    expect(feed([input]).text).toBe("ab");
    expect(feed(["a\u001b]0;", "t".repeat(100), "\u0007b"]).text).toBe("ab");
    expect(feed([`a\u001b]0;${"t".repeat(80)}`, "\u001b", "\\b"]).text).toBe("ab");
  });

  it("keeps a DCS payload hidden past a BEL until ST, wherever the chunk splits", () => {
    const dcs = "\u001bPqA\u0007BBB\u001b\\OK";
    for (let cut = 0; cut <= dcs.length; cut += 1) {
      const state = feed([dcs.slice(0, cut)]);
      expect(appendTerminalOutput(state, dcs.slice(cut)).text).toBe("OK");
      expect(feed([terminalOutputResumeText(state), dcs.slice(cut)]).text).toBe("OK");
    }
  });

  it("drops an escape sequence that never terminates and resumes after it", () => {
    expect(feed(["ok\u001b]", "x".repeat(200), "\nafter"]).text).toBe("ok\nafter");
    expect(feed(["ok\u001b]0;title\u001b", "\u001b[31mred"]).text).toBe(
      "ok\u001b[0;31mred\u001b[0m",
    );
    for (const input of ["a\u001b[1;\u001b[32mb\u001b[0m", "a\u001b[\u001b[32mb"]) {
      expect(normalizeTerminalOutput(input).text).toBe("a\u001b[0;32mb\u001b[0m");
      for (let cut = 1; cut < input.length; cut += 1) {
        expect(feed([input.slice(0, cut), input.slice(cut)]).text).toBe("a\u001b[0;32mb\u001b[0m");
      }
    }
  });
});

describe("appendTerminalOutput edge cases from review", () => {
  const boldRed = { color: TERMINAL_PALETTES.dark[1], fontWeight: "600" } as const;
  it.each([
    [
      "a curly underline",
      "\u001b[1;31m\u001b[4:3mX",
      { ...boldRed, textDecorationLine: "underline" },
    ],
    ["underline off in colon form", "\u001b[1;31m\u001b[4:0mX", boldRed],
    ["a true-colour underline colour", "\u001b[1;31m\u001b[58;2;255;0;0mX", boldRed],
    ["a 256-colour underline colour", "\u001b[58;5;31mX", null],
    [
      "a colon-form underline colour",
      "\u001b[4m\u001b[58:2::255:0:0mX",
      { textDecorationLine: "underline" },
    ],
    ["extra fields in a colon-form indexed underline colour", "\u001b[58:5:0:32mX", null],
    [
      "extra fields in a colon-form indexed colour",
      "\u001b[38:5:1:4mX",
      { color: TERMINAL_PALETTES.dark[1] },
    ],
    [
      "a true colour with its fields after colons",
      "\u001b[38;2:255:0:0;1mX",
      { color: "rgb(255,0,0)", fontWeight: "600" },
    ],
    [
      "an indexed colour with its index after a colon",
      "\u001b[38;5:1;4mX",
      { color: TERMINAL_PALETTES.dark[1], textDecorationLine: "underline" },
    ],
    [
      "a semicolon-form colour value that looks like a colour code",
      "\u001b[38;5;38;2:1:2:3mX",
      { color: "rgb(0,175,215)", opacity: 0.65 },
    ],
  ])("reads %s without disturbing the other attributes", (_, input, style) => {
    const text = normalizeTerminalOutput(input).text;
    expect(terminalOutputSpans(text, TERMINAL_PALETTES.dark)).toEqual([{ text: "X", style }]);
    for (let cut = 1; cut < input.length; cut += 1) {
      expect(feed([input.slice(0, cut), input.slice(cut)]).text).toBe(text);
    }
  });

  it("leaves the screen and cursor alone for unsupported erase modes", () => {
    for (const sequence of ["3K", "4J", "99K", "99J"]) {
      const input = `a\nb\nc\u001b[${sequence}X`;
      expect(feed([input]).text).toBe("a\nb\ncX");
      for (let cut = 1; cut < input.length; cut += 1) {
        expect(feed([input.slice(0, cut), input.slice(cut)]).text).toBe("a\nb\ncX");
      }
    }
  });

  it("clears only scrollback on ESC[3J", () => {
    const lines = Array.from({ length: 70 }, (_, index) => `line ${index}`).join("\n");
    const state = feed([lines, "\u001b[3J"]);
    expect(state.text.startsWith("line 6\n")).toBe(true);
    expect(state.text.endsWith("line 69")).toBe(true);
    expect(state.truncated).toBe(true);
  });

  it("keeps the whole window within the tail when every line is long", () => {
    const long = `${"x".repeat(900)}\n`;
    const state = feed([long.repeat(64)], 4_096);
    const windowChars = state.screen.lines.reduce(
      (total, line) => total + line.reduce((sum, run) => sum + run.text.length, 0),
      0,
    );
    expect(windowChars).toBeLessThanOrEqual(4_096);
    expect(state.text.length).toBeLessThanOrEqual(4_096);
    for (const prefix of ["😀", "e\u0301"]) {
      expect(feed([`a\n${prefix}bx\nZ\u001b[2A`], 4).text).toBe("bx\nZ");
    }
  });
});

describe("appendTerminalOutput under adversarial output", () => {
  it("ignores unsupported cursor-control parameters without corrupting the screen", () => {
    for (const sequence of ["1.5A", "1.5G", "1$K", "1$J", ">1A", "?25l", "1:2A", "1:2K", "1:2J"]) {
      const input = `a\nb\nc\u001b[${sequence}X`;
      expect(feed([input]).text).toBe("a\nb\ncX");
      for (let cut = 1; cut < input.length; cut += 1) {
        expect(feed([input.slice(0, cut), input.slice(cut)]).text).toBe("a\nb\ncX");
      }
    }
  });

  it("drops escape sequences with intermediate bytes without printing their final byte", () => {
    for (const sequence of ["#8", "#6", "%G", " F", "-A", ".A", "(%5", "(B"]) {
      const input = `a\u001b${sequence}b`;
      expect(feed([input]).text).toBe("ab");
      for (let cut = 1; cut < input.length; cut += 1) {
        expect(feed([input.slice(0, cut), input.slice(cut)]).text).toBe("ab");
      }
    }
    for (const [interrupted, expected] of [
      ["a\u001b#\u001b[31mb", feed(["a\u001b[31mb"]).text],
      ["a\u001b#\n8b", "a\n8b"],
    ] as const) {
      for (let cut = 0; cut < interrupted.length; cut += 1) {
        expect(feed([interrupted.slice(0, cut), interrupted.slice(cut)]).text).toBe(expected);
      }
    }
  });

  it("consumes an escape followed by an emoji whole, however it is split", () => {
    for (const [input, expected] of [
      ["a\u001b😀b", "ab"],
      ["a\u001b\ud83dX", "aX"],
    ] as const) {
      expect(normalizeTerminalOutput(input).text).toBe(expected);
      for (let cut = 1; cut < input.length; cut += 1) {
        expect(feed([input.slice(0, cut), input.slice(cut)]).text).toBe(expected);
      }
    }
  });

  it("gives the same result however the output is split into chunks", () => {
    const input =
      "abcdef\rX\u001b[31mred\u001b[0m\nnext line\r\u001b[2Kdone\n" +
      "\u001b[1;31mbold red\u001b[mplain\u001b[38:2::12:34:56mrgb\u001b[0m\n" +
      "\u001b[1;31mbold red again\u001b[mplain again\u001b[38:2::12:34:56mrgb again\u001b[0m";
    // Plain lines with tabs take the fast path whole and the parser when a cut lands inside them.
    const tabbed = "name\tsize\t\n\tindented 进\tx\nlint:   FAIL\r\tPASS\ttail\t";
    expect(feed([tabbed]).text).toBe(
      "name    size\n        indented 进     x\nlint:   PASS    tail",
    );
    // Each field of this redraw takes the row past a budget of 17, so each one trims its start.
    const trimmed = "0123456进\u0301 9abcdef\rA\u0301\tB\u0301\tC\u0301\tD";
    for (const text of [input, tabbed, trimmed]) {
      for (const maxChars of [3, 17, 1_024]) {
        const whole = feed([text, "|"], maxChars).text;
        for (let cut = 1; cut < text.length; cut += 1) {
          expect(feed([text.slice(0, cut), text.slice(cut), "|"], maxChars).text).toBe(whole);
        }
      }
    }
    expect(feed(["abcdef", "\rX"], 3).text).toBe(feed(["abcdef\rX"], 3).text);
    expect(feed(["a\r\u0301", "a"]).text).toBe("\u0301a");
  });

  it("keeps a combining mark that ends exactly where an overwrite starts", () => {
    expect(feed(["ab\u0301cd\u001b[3GX"]).text).toBe("ab\u0301Xd");
  });

  it("moves back one tab stop per backtab count, as saved output does", () => {
    const line = "0123456789abcdefghij\u001b[ZX\u001b[2ZY\u001b[9ZZ";
    expect(feed([line]).text).toBe("Z1234567Y9abcdefXhij");
    expect(feed([line]).text).toBe(terminalOutputReplayLineEdits(line));
  });

  it("moves forward one tab stop per forward tab count, as saved output does", () => {
    // `tput -T ansi ht` writes CSI I instead of a literal tab.
    expect(feed(["lint:   FAIL\r\u001b[", "IPASS"]).text).toBe("lint:   PASS");
    for (const [line, expected] of [
      ["0123456789abcdefghij\r\u001b[2IX", "0123456789abcdefXhij"],
      ["12345678\u001b[IX", "12345678        X"],
    ] as const) {
      expect(feed([line]).text).toBe(expected);
      expect(terminalOutputReplayLineEdits(line)).toBe(expected);
    }
    expect(terminalOutputReplayLineEdits("12345678\u009bIX")).toBe("12345678        X");
  });

  it("coalesces consecutive CSI P deletes so repeated single deletes keep later erases", () => {
    const line = "FAILED: uploading build artifacts to the staging environment\r";
    const expected = "uploading build artifacts to the staging environment";
    expect(terminalOutputReplayLineEdits(`${line}\u001b[8P`)).toBe(expected);
    expect(terminalOutputReplayLineEdits(`${line}${"\u001b[P".repeat(8)}`)).toBe(expected);
    expect(terminalOutputReplayLineEdits(`${line}${"\u001b[P".repeat(8)}\u001b[KOK`)).toBe("OK");
    expect(terminalOutputReplayLineEdits(`${line}${"\r\u001b[P".repeat(8)}\u001b[KOK`)).toBe("OK");
  });
});

describe("terminalOutputResumeText", () => {
  it("lets a viewer that starts from it apply later chunks exactly as the source does", () => {
    const chunks = [
      "a: 1%\nb: 1%\n",
      "\u001b[2A\u001b[2K\u001b[33ma: 5",
      "0%\u001b[0",
      "m\n\u001b[2Kb: 50%\n",
    ];
    const source = feed(chunks.slice(0, 3));
    const viewer = appendTerminalOutput(
      appendTerminalOutput(EMPTY_TERMINAL_OUTPUT, terminalOutputResumeText(source)),
      chunks[3]!,
    );
    expect(viewer.text).toBe(feed(chunks).text);
    expect(terminalOutputPlainText(viewer.text)).toBe("a: 50%\nb: 50%\n");
  });
});

describe("terminalOutputResumeText with a saved cursor or trimmed output", () => {
  it("restores a cursor saved before the resync", () => {
    const source = feed(["界e\u0301\u001b7def"]);
    const viewer = appendTerminalOutput(
      appendTerminalOutput(EMPTY_TERMINAL_OUTPUT, terminalOutputResumeText(source)),
      "\u001b8X",
    );
    expect(viewer.text).toBe("界e\u0301Xef");
  });

  it("restores the saved text color with the DEC cursor, including after resync", () => {
    const red = { color: TERMINAL_PALETTES.dark[1] };
    const green = { color: TERMINAL_PALETTES.dark[2] };

    const direct = feed(["\u001b[31mR\u001b7\u001b[32mG\u001b8X"]);
    expect(terminalOutputSpans(direct.text, TERMINAL_PALETTES.dark)).toEqual([
      { text: "RX", style: red },
    ]);

    const source = feed(["\u001b[31mR\u001b7\u001b[32mG"]);
    const resumed = feed([terminalOutputResumeText(source), "\u001b8X"]);
    expect(terminalOutputSpans(resumed.text, TERMINAL_PALETTES.dark)).toEqual([
      { text: "RX", style: red },
    ]);

    const resetActive = feed(["\u001b[31mR\u001b7\u001b[0m"]);
    expect(
      terminalOutputSpans(
        feed([terminalOutputResumeText(resetActive), "P"]).text,
        TERMINAL_PALETTES.dark,
      ),
    ).toEqual([
      { text: "R", style: red },
      { text: "P", style: null },
    ]);

    const savedDefault = feed(["\u001b7\u001b[32mG\u001b8X"]);
    expect(terminalOutputSpans(savedDefault.text, TERMINAL_PALETTES.dark)).toEqual([
      { text: "X", style: null },
    ]);

    const sco = feed(["\u001b[31mR\u001b[s\u001b[32mG"]);
    expect(
      terminalOutputSpans(
        feed([terminalOutputResumeText(sco), "\u001b[uX"]).text,
        TERMINAL_PALETTES.dark,
      ),
    ).toEqual([
      { text: "R", style: red },
      { text: "X", style: green },
    ]);
  });

  it("restores a cursor saved on a row erased before the resync", () => {
    for (const [prefix, next, expected] of [
      ["\n\u001b7\u001b[A\u001b[J", "A\nB\u001b8Z", "A\nZ"],
      [
        "hello\n\n  \u001b7\u001b[2A\u001b[6G\u001b[J\u001b[2G",
        "X\n\n1234\u001b8Z",
        "hXllo\n\n12Z4",
      ],
      ["\u0301\n\u001b7\u001b[A\u001b[2G\u001b[J", "\nB\u001b8Z", "\u0301\nZ"],
      [
        `Build started\n${"working\n".repeat(63)}\u001b7\u001b[63A\u001b[J`,
        `A${"\n".repeat(63)}B\u001b8Z`,
        `Build started\nA${"\n".repeat(63)}Z`,
      ],
    ] as const) {
      const source = feed([prefix]);
      const viewer = feed([terminalOutputResumeText(source)]);
      expect(viewer.text).toBe(source.text);
      expect(appendTerminalOutput(viewer, next).text).toBe(appendTerminalOutput(source, next).text);
      expect(appendTerminalOutput(viewer, next).text).toBe(expected);
    }
  });

  it("stays on the right line when early output was trimmed away", () => {
    const lines = Array.from({ length: 40 }, (_, index) => `line ${index}`).join("\n");
    const source = feed([lines, "\u001b[1A\rLINE"], 120);
    const viewer = appendTerminalOutput(
      appendTerminalOutput(EMPTY_TERMINAL_OUTPUT, terminalOutputResumeText(source), 120),
      " edited",
      120,
    );
    expect(viewer.text).toBe(appendTerminalOutput(source, " edited", 120).text);
  });

  it("keeps scrollback when a redraw after a cleared screen moves above the live window", () => {
    const history = "Build started\n";
    const source = feed([history + "working\n".repeat(63), "\u001b[2J", "Progress: 10%"]);
    const redraw = "\u001b[1A\r\u001b[2KProgress: 20%";
    expect(feed([terminalOutputResumeText(source), redraw]).text).toBe(history + "Progress: 20%");
  });

  it("recovers scrollback hidden by a full output tail once a redraw shortens it", () => {
    const history = "Build started\n";
    const progress = "x".repeat(TERMINAL_OUTPUT_TAIL_CHARS);
    const source = feed([history + "working\n".repeat(63) + "\u001b[2J" + progress]);
    const viewer = feed([terminalOutputResumeText(source)]);
    expect(viewer.text).toBe(progress);
    const redraw = "\r\u001b[2KProgress: done";
    expect(appendTerminalOutput(viewer, redraw).text).toBe(history + "Progress: done");
  });
});

describe("terminalOutputTail", () => {
  it("drops a detached emoji skin tone at the start of a command tail", () => {
    const output = normalizeTerminalOutput("before👍🏽done", 6);
    expect(terminalOutputPlainText(output.text)).toBe("done");
  });

  it("drops a detached skin tone from serialized output and keeps its active style", () => {
    const tail = terminalOutputTail("before👍\u001b[0;31m🏽done\u001b[0m", 10);
    expect(tail).toEqual({ text: "\u001b[0;31mdone\u001b[0m", truncated: true });
  });

  it.each([
    ["tone: 🏽", 2, 2, "🏽"],
    ["\u001b[31m🖐️\u001b[0m🏽X", 3, 3, "X"],
    ["✌️🏽X", 4, 4, "X"],
    ["✌️🏽X", 3, 3, "X"],
    ["✌\u001b[0;31m️\u001b[0m🏽X", 3, 8, "X"],
    ["xx\u001b[0;31m🇺\u001b[0m🇸🇫🇷", 6, 6, "🇫🇷"],
    ["xx🇺🇸🇫🇷", 4, 4, "🇫🇷"],
  ] as const)("keeps complete glyphs in %j", (text, live, saved, expected) => {
    expect(terminalOutputPlainText(normalizeTerminalOutput(text, live).text)).toBe(expected);
    expect(terminalOutputPlainText(terminalOutputTail(text, saved).text)).toBe(expected);
  });

  it("never begins on a lone low surrogate", () => {
    const text = `${"a".repeat(10)}😀${"b".repeat(4)}`;
    const tail = terminalOutputTail(text, 5);
    expect(tail.text).toBe("bbbb");
  });

  it("never begins a styled tail on a detached combining mark", () => {
    const red = { color: TERMINAL_PALETTES.dark[1] };
    const output = normalizeTerminalOutput(`\u001b[31m${"e\u0301".repeat(8)}A`, 16);
    expect(terminalOutputSpans(output.text, TERMINAL_PALETTES.dark)).toEqual([
      { text: `${"e\u0301".repeat(5)}A`, style: red },
    ]);

    const crossStyle = terminalOutputTail("\u001b[0;32me\u001b[0;31m\u0301A\u001b[0m", 13);
    expect(terminalOutputSpans(crossStyle.text, TERMINAL_PALETTES.dark)).toEqual([
      { text: "A", style: red },
    ]);
  });

  it("keeps the first complete line when the cut falls immediately after a newline", () => {
    const expected = `abc\n${"x".repeat(30)}`;
    expect(terminalOutputTail(`junk\n${expected}`, 34)).toEqual({
      text: expected,
      truncated: true,
    });
  });
});

describe("terminalOutputSpans", () => {
  it("collapses the rest into plain text past the span limit", () => {
    const text = normalizeTerminalOutput("\u001b[31mx\u001b[32my".repeat(50)).text;
    const spans = terminalOutputSpans(text, TERMINAL_PALETTES.light, 10);
    expect(spans.length).toBe(11);
    expect(spans.at(-1)?.style).toBeNull();
    expect(spans.map((span) => span.text).join("")).toBe("xy".repeat(50));
  });

  it("gives badge text at least 3:1 on the dark palette's coloured backgrounds", () => {
    const text = normalizeTerminalOutput("\u001b[42m PASS \u001b[1;37;41m FAIL ").text;
    const spans = terminalOutputSpans(text, TERMINAL_PALETTES.dark);
    expect(spans.map((span) => span.style?.color)).toEqual(["#1f2328", "#1f2328"]);
  });
});
