import { describe, expect, it } from "vite-plus/test";

import {
  appendTerminalOutput,
  EMPTY_TERMINAL_OUTPUT,
  normalizeTerminalOutput,
  TERMINAL_PALETTES,
  TerminalOutputBuffer,
  terminalOutputPlainText,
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
    ["zero-padded erase to the cursor", "FAIL 34 passed\u001b[4G\u001b[01K", "     34 passed"],
    ["stray return", "file.cpp\r|\nnext", "|ile.cpp\nnext"],
    ["trailing backspace", "[....]\b\nnext", "[....]\nnext"],
    ["bar that moves within its line", "[   ] 1/2\u001b[8D=\u001b[4C2\u001b[2G==", "[== ] 2/2"],
    ["right-aligned status", "test\u001b[8Gok\u001b[2Cend", "test   ok  end"],
    ["tabbed status redraw", "lint:   FAIL\r\tPASS\tok", "lint:   PASS    ok"],
    ["spinner cleared at the end", "⠋ working\r\u001b[K", ""],
    ["spinner that backs up", "10%\b\b\b20%\b\b\b30%", "30%"],
    ["CRLF", "one\tfield\r\ntwo\tfield\r\r\n", "one\tfield\ntwo\tfield\n"],
    [
      "title, link and mode sequences",
      "a\u001b]0;title\u0007b\u001b]8;;http://x\u001b\\c\u001b[?25l\u001b(Bd",
      "abcd",
    ],
    ["title with a return inside", "a\u001b]0;x\ry\u0007b", "ab"],
    ["unterminated title", "ok\u001b]0;title\nafter", "ok\nafter"],
    ["single-line non-Sixel DCS", "A\n\u001bP$qm\u001b\\B\n", "A\nB\n"],
    ["multiline non-Sixel DCS", "A\n\u001bP$q\ndata\u001b\\B\n", "A\n\ndataB\n"],
    ["unterminated non-Sixel DCS", "A\n\u001bP$q\nnormal log\n", "A\n\nnormal log\n"],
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

  it("strips complete multiline Sixel images in one write or split before the first newline", () => {
    const sixel = "A\n\u001bP0;0;0q#0;2;0;0;0\n#0!5~-\u001b\\B\n";
    expect(normalizeTerminalOutput(sixel).text).toBe("A\nB\n");
    const firstSixelNewline = sixel.indexOf("\n", 2);
    for (let cut = 1; cut <= firstSixelNewline; cut += 1) {
      const buffer = new TerminalOutputBuffer();
      buffer.append(sixel.slice(0, cut));
      buffer.append(sixel.slice(cut));
      expect(feed([sixel.slice(0, cut), sixel.slice(cut)]).text).toBe("A\nB\n");
      expect(buffer.read().text).toBe("A\nB\n");
    }
    const splitAfterQ = ["A\n\u001bP0;0;0q", "#0;2;0;0;0\n#0!5~-\n\u001b\\B\n"];
    expect(feed(splitAfterQ).text).toBe("A\nB\n");
    expect(feed(["A\n\u001bP0;0;0q#0;2;0", ";0;0\n#0!5~-\n\u001b\\B\n"]).text).toBe("A\nB\n");
    expect(feed(["A\n\u001bP0;0;0q#0;2;0", ":invalid", "\n#0!5~-\u001b\\B\n"]).text).toBe(
      "A\n\n#0!5~-B\n",
    );
    const spacedSixel = "A\n\u001bP0;0;0q#0; 2; 0; 0; 0 \t\n#0!5~-\u001b\\B\n";
    expect(normalizeTerminalOutput(spacedSixel).text).toBe("A\nB\n");
    expect(feed(["A\n\u001bP0;0;0q#0; 2; 0", "; 0; 0 \t\n#0!5~-\u001b\\B\n"]).text).toBe("A\nB\n");
    expect(feed(["A\n\u001bP0;0;0q", "x".repeat(200_000)]).pending).toBe("\u001bPq");
    expect(normalizeTerminalOutput("A\n\u001bP0;0;0q\nnormal: log line\u001b\\B\n").text).toBe(
      "A\n\nnormal: log lineB\n",
    );
    expect(feed(["A\n\u001bP0;0;0q", "\nnormal: log line\u001b\\B\n"]).text).toBe(
      "A\n\nnormal: log lineB\n",
    );
    expect(normalizeTerminalOutput("A\n\u001bP0;0;0q\nnormal log line\nB\n").text).toBe(
      "A\n\nnormal log line\nB\n",
    );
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
    // Restoring the colour can add more characters than the cut removed.
    const cropped = feed(["\u001b[31m!xxxxxxxx"], 8);
    expect(cropped).toMatchObject({ text: "\u001b[0;31mxxxxxxxx", truncated: true });
    expect(appendTerminalOutput(cropped, "\r\u001b[Kok", 8).truncated).toBe(true);
    expect(feed(["\u001b[31mxxxxxxxx"], 8).truncated).toBe(false);
    for (let max = 1; max < 20; max += 1) {
      expect(
        spans(feed(["aaaa\u001b[31mbbbb\u001b[0mcccc"], max).text)
          .map((s) => s.text)
          .join(""),
      ).toMatch(/^a*b*c+$/u);
    }
  });

  it("redraws in the kept line's own style after the tail drops every newline", () => {
    const line = "a".repeat(20);
    expect(feed([`\u001b[31mred\n${line}`, "\rOK"], 20).text).toBe(
      `\u001b[0;31mOK${"a".repeat(18)}`,
    );
    expect(feed([`\u001b[31mred\n\u001b[0m${line}`, "\u001b[2K\r\tOK"], 20).text).toBe(
      "        OK",
    );
  });
});

describe("TerminalOutputBuffer", () => {
  it.each([
    ["short lines", (i: number) => `line ${i}\n`],
    ["a colour left open across lines", (i: number) => `\u001b[3${i % 8}mline ${i}\n`],
    ["redraws and split escapes", (i: number) => ["10%", "\r\u001b[3", "1m20%", "\r\n"][i % 4]!],
    ["lines longer than the tail", (i: number) => (i % 40 === 0 ? "z".repeat(300) : `${i}\n`)],
    [
      "redraws after the tail drops every newline",
      (i: number) =>
        [
          `\u001b[31mred\n${"a".repeat(220)}`,
          "\rOK",
          `\u001b[0m${"b".repeat(220)}`,
          "\u001b[2K\r\tPLAIN\n",
        ][i % 4]!,
    ],
    ["one oversized write", (i: number) => (i === 100 ? "big\n".repeat(500) : `${i}\n`)],
  ])("keeps what appending each chunk would: %s", (_name, chunk) => {
    const buffer = new TerminalOutputBuffer(200);
    let state = EMPTY_TERMINAL_OUTPUT;
    for (let index = 0; index < 400; index += 1) {
      buffer.append(chunk(index));
      state = appendTerminalOutput(state, chunk(index), 200);
      expect(buffer.truncated).toBe(state.truncated);
      // Reading compacts the buffer, so most writes go unread.
      if (index % 37 === 0) expect(buffer.read()).toEqual(state);
    }
    expect(buffer.read()).toEqual(state);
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
