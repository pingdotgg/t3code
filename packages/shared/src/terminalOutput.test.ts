import { describe, expect, it } from "vite-plus/test";

import {
  appendTerminalOutput,
  EMPTY_TERMINAL_OUTPUT,
  normalizeTerminalOutput,
  TERMINAL_PALETTES,
  terminalOutputPlainText,
  terminalOutputRawTail,
  terminalOutputSpans,
  type TerminalOutputState,
} from "./terminalOutput.ts";

function feed(chunks: ReadonlyArray<string>, maxChars?: number): TerminalOutputState {
  return chunks.reduce(
    (state, chunk) => appendTerminalOutput(state, chunk, maxChars),
    EMPTY_TERMINAL_OUTPUT,
  );
}

const spans = (text: string) => terminalOutputSpans(text, TERMINAL_PALETTES.dark);

describe("appendTerminalOutput", () => {
  it.each([
    ["progress bar", "[1/3]\r[2/3]\r[3/3] done\nnext", "[3/3] done\nnext"],
    ["bar that ends each frame with a return", "10%\r20%\r", "20%"],
    [
      "erased line",
      "installing\r\u001b[Kadded 3 packages\nold\u001b[2K\u001b[1Gnew",
      "added 3 packages\nnew",
    ],
    ["stray return", "file.cpp\r|\nnext", "|ile.cpp\nnext"],
    ["trailing backspace", "[....]\b\nnext", "[....]\nnext"],
    ["bar that moves within its line", "[   ] 1/2\u001b[8D=\u001b[4C2\u001b[2G==", "[== ] 2/2"],
    ["right-aligned status", "test\u001b[8Gok\u001b[2Cend", "test   ok  end"],
    ["spinner cleared at the end", "⠋ working\r\u001b[K", ""],
    ["spinner that backs up", "10%\b\b\b20%\b\b\b30%", "30%"],
    ["CRLF", "one\r\ntwo\r\n", "one\ntwo\n"],
    [
      "title, link and mode sequences",
      "a\u001b]0;title\u0007b\u001b]8;;http://x\u001b\\c\u001b[?25l\u001b(Bd",
      "abcd",
    ],
    ["title with a return inside", "a\u001b]0;x\ry\u0007b", "ab"],
    ["unterminated title", "ok\u001b]0;title\nafter", "ok\nafter"],
    ["interrupted escape", "a\u001b[1;\u001b[32mb\u001b[0m", "a\u001b[32mb\u001b[0m"],
    ["redraw inside a cut-off escape", "50%\u001b[1\r\u001b]0;zsh\u0007\u001b[K100%\n", "100%\n"],
    ["cursor movement between rows", "a: 10%\n\u001b[1A\u001b[2Ka: 90%\n", "a: 10%\na: 90%\n"],
  ])("shows a %s the same however it is split into chunks", (_name, input, expected) => {
    expect(feed([input]).text).toBe(expected);
    expect(feed([...input]).text).toBe(expected);
    for (let cut = 1; cut < input.length; cut += 1) {
      expect(feed([input.slice(0, cut), input.slice(cut)]).text).toBe(expected);
    }
  });

  it("keeps the active style, once, when the text that set it is redrawn", () => {
    expect(feed(["\u001b[31mred\nstill\u001b[0m\rplain"]).text).toBe(
      "\u001b[31mred\n\u001b[0mplain",
    );
    expect(feed(Array.from({ length: 50 }, (_, i) => `\r\u001b[32m${i}%`)).text).toBe(
      "\u001b[0;32m49%",
    );
    expect(feed(Array.from({ length: 50 }, () => "\u001b[32m|\u001b[0m\b")).text).toBe(
      "\u001b[0;32m|\u001b[0m",
    );
  });

  it("blanks concealed text until it is revealed or reset, however it is split into chunks", () => {
    const input =
      "a\u001b[8mSECRET\u001b[28m b\u001b[38;5;8mgray\u001b[0m\n\u001b[1;8mnext\nline\u001b[0m shown\u001b[8m10%\r20%";
    const expected = "a       bgray\n    \n     shown   ";
    const shown = (chunks: ReadonlyArray<string>) => terminalOutputPlainText(feed(chunks).text);
    expect(shown([input])).toBe(expected);
    expect(shown([...input])).toBe(expected);
    for (let cut = 1; cut < input.length; cut += 1) {
      expect(shown([input.slice(0, cut), input.slice(cut)])).toBe(expected);
    }
    expect(terminalOutputPlainText(input)).toBe(expected);
  });

  it("keeps text concealed when the escape that hid it falls out of the tail", () => {
    const state = feed([`\u001b[8m${"x\n".repeat(100)}`, "SECRET\u001b[0m ok"], 20);
    expect(state.truncated).toBe(true);
    expect(terminalOutputPlainText(state.text)).toMatch(/^[ \n]+ ok$/u);
  });

  it("keeps a line shown when the tail cuts off the concealed start of the style it began in", () => {
    const state = feed(["\u001b[8mhid\n\u001b[0m" + "x".repeat(100), "more", "\nDONE\n"], 40);
    expect(terminalOutputPlainText(state.text)).toMatch(/x+more\nDONE\n$/u);
  });

  it("does not hold a long unfinished escape", () => {
    const state = feed(["a\u001b]1337;File=", "x".repeat(200_000)]);
    expect(state.pending.length).toBeLessThan(10);
    expect(appendTerminalOutput(state, "\u0007b").text).toBe("ab");
    expect(feed([`a\u001b[${"1".repeat(200_000)}`])).toMatchObject({ text: "a", pending: "" });
  });

  it("keeps a bounded tail that starts on a fresh line and never inside an escape", () => {
    const lines = Array.from({ length: 2_000 }, (_, index) => `line ${index}\n`);
    const state = feed(lines, 1_000);
    expect(state.truncated).toBe(true);
    expect(state.text.length).toBeLessThanOrEqual(1_000);
    expect(state.text).toMatch(/^line \d+\n/u);
    expect(state.text.endsWith("line 1999\n")).toBe(true);
    expect(feed(["abcdefgh\nij\nklmnop"], 8).text).toBe("klmnop");
    expect(feed(["\u001b[31mred\n", "still red\n", "and here"], 10).text).toBe(
      "\u001b[0;31mand here",
    );
    for (let max = 1; max < 20; max += 1) {
      expect(
        spans(feed(["aaaa\u001b[31mbbbb\u001b[0mcccc"], max).text)
          .map((s) => s.text)
          .join(""),
      ).toMatch(/^a*b*c+$/u);
    }
  });
});

describe("terminalOutputRawTail", () => {
  const shown = (text: string) => terminalOutputPlainText(text);

  it.each([
    ["drops the escape that conceals", `\u001b[8m${"x".repeat(50)}SECRET\u001b[28mOK`],
    ["lands inside the escape that conceals", `${"a".repeat(41)}\u001b[8mxxxxxSECRET\u001b[28mOK`],
    ["lands inside a colour's own 8", `\u001b[8m${"x".repeat(33)}\u001b[38;5;8mSECRET\u001b[28mOK`],
  ])("keeps text hidden when the cut %s", (_name, raw) => {
    const tail = terminalOutputRawTail(raw, 20);
    expect(tail.length).toBeLessThanOrEqual(20);
    expect(shown(tail)).toMatch(/^ + OK$/u);
    // Buffers are trimmed again and again.
    expect(shown(terminalOutputRawTail(`${tail}\nmore`, 12))).toMatch(/OK\nmore$/u);
  });

  it("returns shown text as it was, whole escapes and characters only", () => {
    expect(terminalOutputRawTail("abc", 3)).toBe("abc");
    expect(terminalOutputRawTail(`\u001b[8mhid\u001b[0m${"y".repeat(30)}`, 20)).toBe(
      "y".repeat(20),
    );
    expect(terminalOutputRawTail(`aaaa\u001b[31mred`, 6)).toBe("red");
    expect(terminalOutputRawTail("aaaa😀b", 2)).toBe("b");
  });
});

describe("terminalOutputPlainText", () => {
  it("leaves latin-1 letters in the 8-bit control range alone", () => {
    const series = "0 Bo\u009eena\n1 Anna\n2 c\u009cur\n3 x";
    expect(terminalOutputPlainText(series)).toBe(series);
  });
});

describe("terminalOutputSpans", () => {
  it("reads basic, palette and true colours in both separator forms", () => {
    const styles = (text: string) => spans(text).map((span) => span.style);
    expect(styles("\u001b[1;31ma\u001b[39mb\u001b[mc")).toEqual([
      { color: TERMINAL_PALETTES.dark[1], fontWeight: "600" },
      { fontWeight: "600" },
      null,
    ]);
    expect(styles("\u001b[38;5;196ma\u001b[38;2;1;2;3mb\u001b[38:2::12:34:56mc")).toEqual([
      { color: "rgb(255,0,0)" },
      { color: "rgb(1,2,3)" },
      { color: "rgb(12,34,56)" },
    ]);
  });

  it("collapses the rest into plain text past the span limit", () => {
    const text = normalizeTerminalOutput("\u001b[31mx\u001b[32my".repeat(50)).text;
    const limited = terminalOutputSpans(text, TERMINAL_PALETTES.light, 10);
    expect(limited.length).toBe(11);
    expect(limited.at(-1)?.style).toBeNull();
    expect(limited.map((span) => span.text).join("")).toBe("xy".repeat(50));
  });
});
