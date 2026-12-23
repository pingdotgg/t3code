import { describe, expect, it } from "vite-plus/test";

import {
  appendTerminalOutput,
  appendTerminalOutputScreen,
  EMPTY_TERMINAL_OUTPUT,
  EMPTY_TERMINAL_OUTPUT_SCREEN,
  formatTerminalOutput,
  normalizeTerminalOutput,
  TERMINAL_PALETTES,
  terminalOutputCollapseRedraws,
  terminalOutputPlainText,
  terminalOutputReplayLineEdits,
  terminalOutputResumeText,
  terminalOutputSpans,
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
    ["a\r\nxy\rz\rw\nkeep\nb\rc\r", "a\nwy\nkeep\nc"],
    ["lint:   FAIL\r\tPASS", "lint:   PASS"],
    // Fields of one redraw cut wide glyphs: a cut glyph's cells turn blank and its mark goes.
    ["0123456进\u0301 9abcde进\u0301x\r01234567\tZ", "01234567  9abcdeZ x"],
  ])("uses terminal columns for a saved redraw: %j", (input, expected) => {
    expect(terminalOutputCollapseRedraws(input)).toBe(expected);
    expect(terminalOutputPlainText(feed([input]).text)).toBe(expected);
  });
});

describe("appendTerminalOutput", () => {
  it("applies C1 next line to live and resumed output", () => {
    const first = feed(["web: FAIL\u0085"]);
    const expected = "web: FAIL\napi: PASS";
    expect(appendTerminalOutput(first, "api: PASS").text).toBe(expected);
    expect(feed([terminalOutputResumeText(first), "api: PASS"]).text).toBe(expected);
  });

  it("applies C1 index and reverse index like ESC D and ESC M", () => {
    const first = feed(["web: FAIL\u0084"]);
    const expected = "web: FAIL\n         api: PASS";
    expect(appendTerminalOutput(first, "api: PASS").text).toBe(expected);
    expect(feed([terminalOutputResumeText(first), "api: PASS"]).text).toBe(expected);
    expect(feed(["build: ..\ntests: PASS\u008d\r\u001b[7Cok"]).text).toBe("build: ok\ntests: PASS");
    expect(feed(["one\u0084two\u008dX"]).text).toBe(feed(["one\u001bDtwo\u001bMX"]).text);
  });

  it("keeps only the latest frame of a carriage-return progress bar", () => {
    expect(feed(["[1/3]", "\r[2/3]", "\r[3/3] done\nnext"]).text).toBe("[3/3] done\nnext");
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

  it("restores the home cursor and default pen when a cursor restore has no save", () => {
    for (const restore of ["\u001b8", "\u001b[u"]) {
      // c overwrites a at home with the default pen; the untouched b keeps its red.
      expect(feed([`\u001b[31mab\n${restore}c`]).text).toBe("c\u001b[0;31mb\u001b[0m\n");
      // Over budget, the restore must not make trimming drop the newest rows.
      const log = "x".repeat(16) + "\nFAIL\n";
      expect(feed([log + restore], 16).text).toBe(feed([log, restore], 16).text);
      expect(feed([log + restore], 16).text).toContain("FAIL");
    }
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

  it.each(["."])(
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

describe("appendTerminalOutput under adversarial output", () => {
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
      ["12345678\u009bIX", "12345678        X"],
    ] as const) {
      expect(feed([line]).text).toBe(expected);
      expect(terminalOutputReplayLineEdits(line)).toBe(expected);
    }
  });

  it("coalesces consecutive CSI P deletes so repeated single deletes keep later erases", () => {
    const line = "FAILED: uploading build artifacts to the staging environment\r";
    const expected = "uploading build artifacts to the staging environment";
    expect(feed([line, "\u001b[", "8P"]).text).toBe(expected);
    expect(feed([line, "\u001b[P".repeat(8)]).text).toBe(expected);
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
});

describe("appendTerminalOutputScreen and formatTerminalOutput", () => {
  it("tracks truncation eagerly across color escapes and later clears, matching eager appends", () => {
    const chunks = ["\u001b[31m12345\u001b[0m", "\u001b[2J\u001b[Hok"];
    const eager = feed(chunks, 10);
    const lazy = chunks.reduce(
      (state, chunk) => appendTerminalOutputScreen(state, chunk, 10),
      EMPTY_TERMINAL_OUTPUT_SCREEN,
    );
    expect(lazy.truncated).toBe(true);
    expect(formatTerminalOutput(lazy, 10)).toEqual({
      text: eager.text,
      truncated: eager.truncated,
    });
    expect(terminalOutputResumeText(lazy)).toBe(terminalOutputResumeText(eager));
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
});
