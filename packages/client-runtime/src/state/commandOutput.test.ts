import { describe, expect, it } from "vite-plus/test";

import { applyCommandOutputFrame, EMPTY_COMMAND_OUTPUT } from "./commandOutput.ts";

describe("applyCommandOutputFrame", () => {
  it("uses the original columns when resuming a cropped running command", () => {
    const initial = applyCommandOutputFrame(EMPTY_COMMAND_OUTPUT, {
      kind: "replace",
      text: "abcdef",
      lineOffset: 2,
      truncated: true,
      running: true,
    });
    const result = applyCommandOutputFrame(initial, {
      kind: "append",
      text: "\u001b[2GXY",
      truncated: true,
      running: true,
    });
    expect(result.output.text).toBe("Ybcdef");
  });

  it("handles line erases and split trailing-CR redraws on a cropped stream and after resume", () => {
    const line = "..Status: streaming | ".padEnd(65_538, ".");
    const head = line.match(/.{1,16384}/gu)!;
    const applyAll = (chunks: ReadonlyArray<string>) =>
      chunks.reduce(
        (view, text, index) =>
          applyCommandOutputFrame(view, {
            kind: "append",
            text,
            truncated: index >= head.length - 1,
            running: true,
          }),
        EMPTY_COMMAND_OUTPUT,
      );

    for (const [tail, expected] of [
      [["\u001b[2K\rX"], "X"],
      [["\u001b[2K", "\rX"], "X"],
      [["\rOK\r\u001b[2C\u001b[K"], "OK"],
      [["\rOK\r", "\u001b[2C\u001b[K"], "OK"],
      [["\r\u001b[31mOK\u001b[0m\r", "\u001b[2C\u001b[K"], "\u001b[0;31mOK\u001b[0m"],
    ] as const) {
      expect(applyAll([...head, ...tail]).output.text).toBe(expected);
      const beforeLast = applyAll([...head, ...tail.slice(0, -1)]).output;
      const resumed = applyCommandOutputFrame(EMPTY_COMMAND_OUTPUT, {
        kind: "replace",
        text: beforeLast.text + beforeLast.pending,
        ...(beforeLast.lineOffset ? { lineOffset: beforeLast.lineOffset } : {}),
        truncated: beforeLast.truncated,
        running: true,
      });
      const afterResume = applyCommandOutputFrame(resumed, {
        kind: "append",
        text: tail.at(-1)!,
        truncated: true,
        running: true,
      });
      expect(afterResume.output.text).toBe(expected);
    }
  });

  it("continues an escape and a redraw split across appends", () => {
    let view = applyCommandOutputFrame(EMPTY_COMMAND_OUTPUT, {
      kind: "replace",
      text: "install\n12%\u001b[3",
      truncated: false,
      running: true,
    });
    expect(view.output.text).toBe("install\n12%");
    view = applyCommandOutputFrame(view, {
      kind: "append",
      text: "2m\r100%\u001b[0m\n",
      truncated: false,
      running: true,
    });
    // The colour opened before the redraw survives it.
    expect(view.output.text).toBe("install\n\u001b[0;32m100%\u001b[0m\n");
    expect(view.running).toBe(true);
  });

  it("removes the old server's scroll padding only from a running replacement", () => {
    const padding = "\n".repeat(63);
    const text = `before\n${padding}\u001b[2Jafter`;
    const frame = { kind: "replace", text, truncated: false, running: true } as const;
    expect(applyCommandOutputFrame(EMPTY_COMMAND_OUTPUT, frame).output.text).toBe("before\nafter");
    const plain = `before\n${padding}after`;
    for (const other of [
      { ...frame, kind: "append" as const },
      { ...frame, running: false },
    ]) {
      expect(applyCommandOutputFrame(EMPTY_COMMAND_OUTPUT, other).output.text).toBe(plain);
    }
  });
});
