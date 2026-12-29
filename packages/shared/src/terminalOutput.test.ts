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
    ["\u001b[1GX", "345678"],
    ["\u001b[2GX", "345678"],
    ["\u001b[2GXY", "Y45678"],
    ["\u001b[7DXY", "Y45678"],
    ["\rOK", "345678"],
    ["\rNEW", "W45678"],
    ["\r\t!", "45678!"],
    ["\r\u001b[Kok", "ok"],
    ["\rOK\u001b[K", "OK"],
    ["\u001b[2K\rX", "X"],
    ["\u001b[2K\u001b[2GX", " X"],
    ["\rOK\r\u001b[2C\u001b[K", "OK"],
    ["\r\u001b[31mOK\u001b[0m\u001b[K", "\u001b[0;31mOK\u001b[0m"],
    ["\r\u001b[31mOK\u001b[0m\r\u001b[2C\u001b[K", "\u001b[0;31mOK\u001b[0m"],
    ["\rOK\r\ngo", "678\ngo"],
    ["\rNEW\u001b[K", "NEW"],
    ["\u001b[1GZ\u001b[K", "Z"],
    ["\nnext\u001b[2GX", "nXxt"],
  ])("applies %j in the original columns of a cropped line", (edit, expected) => {
    const line = "12345678";
    const splits = Array.from({ length: edit.length - 1 }, (_, i) => [
      line,
      edit.slice(0, i + 1),
      edit.slice(i + 1),
    ]);
    for (const chunks of [[line + edit], [line, edit], [line, ...edit], ...splits]) {
      const buffer = new TerminalOutputBuffer(6);
      for (const chunk of chunks) buffer.append(chunk);
      expect(buffer.read().text).toBe(expected);
      expect(feed(chunks, 6).text).toBe(expected);
    }
  });

  it("preserves full-line edits without cropping", () => {
    const line = "123456";
    for (const [edit, expected] of [
      ["\u001b[1GX", "X23456"],
      ["\u001b[2GX", "1X3456"],
      ["\rOK", "OK3456"],
      ["\u001b[2K\rX", "X"],
      ["\rOK\r\u001b[2C\u001b[K", "OK"],
    ] as const) {
      for (const chunks of [[line + edit], [line, edit], [line, ...edit]]) {
        const buffer = new TerminalOutputBuffer(6);
        for (const chunk of chunks) buffer.append(chunk);
        expect(buffer.read()).toMatchObject({ text: expected, truncated: false });
        expect(feed(chunks, 6)).toMatchObject({ text: expected, truncated: false });
      }
    }
  });

  it("clears the cropped line offset after an entire-line erase", () => {
    const line = "..Status: streaming | ".padEnd(65_538, ".");
    const head = line.match(/.{1,16384}/gu)!;
    for (const tail of [["\u001b[2K\rX"], ["\u001b[2K", "\rX"]]) {
      const buffer = new TerminalOutputBuffer();
      for (const chunk of [...head, ...tail]) buffer.append(chunk);
      const fromBuffer = buffer.read();
      const fromFeed = feed([...head, ...tail]);
      expect(fromBuffer.text).toBe("X");
      expect(fromBuffer.lineOffset).toBeUndefined();
      expect(fromFeed.text).toBe("X");
      expect(fromFeed.lineOffset).toBeUndefined();
    }
    for (const chunks of [
      ["a".repeat(200_000), "\u001b[2KX"],
      ["a".repeat(200_000), "\u001b[2K", "X"],
    ]) {
      const afterErase = feed(chunks, 128);
      expect(afterErase.text).toBe(`${" ".repeat(127)}X`);
      expect(afterErase.lineOffset).toBe(199_873);
    }
    expect(feed(["a".repeat(300), "\u001b[2K", "X"]).text).toBe(`${" ".repeat(300)}X`);
    expect(feed(["a".repeat(257), "\u001b[2K", "X", "\u001b[257GY"], 6)).toMatchObject({
      text: "    YX",
      lineOffset: 252,
    });
  });

  it("keeps a cropped prefix redraw across a trailing carriage return", () => {
    const line = "..Status: streaming | ".padEnd(65_538, ".");
    const head = line.match(/.{1,16384}/gu)!;
    for (const tail of [["\rOK\r\u001b[2C\u001b[K"], ["\rOK\r", "\u001b[2C\u001b[K"]]) {
      const buffer = new TerminalOutputBuffer();
      for (const chunk of [...head, ...tail]) buffer.append(chunk);
      const fromBuffer = buffer.read();
      const fromFeed = feed([...head, ...tail]);
      expect(fromBuffer.text).toBe("OK");
      expect(fromBuffer.lineOffset).toBeUndefined();
      expect(fromFeed.text).toBe("OK");
      expect(fromFeed.lineOffset).toBeUndefined();
    }
    for (const chunks of [
      ["12345678", "\u001b[2GY\u001b[1GX\u001b[3G\u001b[K"],
      ["12345678", "\u001b[2GY", "\u001b[1GX", "\u001b[3G\u001b[K"],
    ]) {
      const merged = feed(chunks, 6);
      expect(merged.text).toBe("XY");
      expect(merged.lineOffset).toBeUndefined();
    }
    const multi = feed(["123456789", "\u001b[3GZ\u001b[1GXY\u001b[4G\u001b[K"], 6);
    expect(multi.text).toBe("XYZ");
    expect(multi.lineOffset).toBeUndefined();
    for (const chunks of [
      ["1234567\u001b[3GY\u001b[1GX\u001b[2GA\u001b[4G\u001b[K"],
      ["1234567", "\u001b[3GY", "\u001b[1GX", "\u001b[2GA", "\u001b[4G\u001b[K"],
    ]) {
      const filledGap = feed(chunks, 4);
      expect(filledGap.text).toBe("XAY");
      expect(filledGap.lineOffset).toBeUndefined();
    }
    expect(feed(["abcdef", "\u001b[3G\u001b[K", "\rAB", "\n"], 4).text).toBe("AB\n");
    const colored = feed(
      ["a".repeat(20), "\r\u001b[31mAB\u001b[32mC\u001b[31m", "\u001b[4G\u001b[K"],
      16,
    );
    expect(colored.text).toBe("\u001b[0;31mB\u001b[0;32mC\u001b[0;31m");
    const splitEmoji = feed(["12345", "\u001b[1G\ud83d", "\ude00b"], 4);
    expect(splitEmoji.text).toBe(feed(["12345", "\u001b[1G😀b"], 4).text);
    expect(splitEmoji.text).toBe("b345");
    expect(
      feed(["abcdefgh", "\u001b[5G\u001b[K\u001b[2GP\u001b[4GQ", "\u001b[2G\u001b[K"], 4).text,
    ).toBe("");
  });

  it("counts discarded code points without counting colour escapes", () => {
    const state = feed(["\u001b[31mabc😀" + "x".repeat(12), "\u001b[5GX"], 12);
    expect(state.lineOffset).toBe(4);
    expect(state.text).toBe("\u001b[0;31mXxxxxxxxxxxx");
  });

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
});

describe("TerminalOutputBuffer", () => {
  it.each([
    ["short lines", (i: number) => `line ${i}\n`],
    ["a colour left open across lines", (i: number) => `\u001b[3${i % 8}mline ${i}\n`],
    ["redraws and split escapes", (i: number) => ["10%", "\r\u001b[3", "1m20%", "\r\n"][i % 4]!],
    ["lines longer than the tail", (i: number) => (i % 40 === 0 ? "z".repeat(300) : `${i}\n`)],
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
