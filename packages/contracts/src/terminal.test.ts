import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  chunkTerminalWrite,
  retainTerminalSnapshotHistory,
  retainedTerminalHistory,
  skipTerminalSnapshotContinuation,
  terminalModeSequence,
  terminalSnapshotState,
  TERMINAL_WRITE_MAX_LENGTH,
  TerminalAttachInput,
  TerminalOpenInput,
  terminalSequenceStateAfter,
} from "./terminal.ts";

const decodeTerminalOpenInput = Schema.decodeSync(TerminalOpenInput);
const decodeTerminalAttachInput = Schema.decodeSync(TerminalAttachInput);

describe("terminal snapshot replay after a clipped CSI", () => {
  it("preserves line breaks and bracketed paste mode across a history cut", () => {
    const state = terminalSequenceStateAfter(0, "\u001b[3");
    expect(retainTerminalSnapshotHistory("mREADY", 6, state)).toEqual({ history: "READY" });
    expect(skipTerminalSnapshotContinuation(state, "\r\n1mREADY")).toEqual({
      state: 0,
      data: "\r\nREADY",
    });
    expect(skipTerminalSnapshotContinuation(state, "\r\n1\u001b[mREADY")).toEqual({
      state: 0,
      data: "\r\n\u001b[mREADY",
    });
    expect(retainTerminalSnapshotHistory("\u001b[3\r\n1mREADY", 9)).toEqual({
      history: "\r\nREADY",
    });
    expect(retainTerminalSnapshotHistory("\u001b[3\r\n1234567", 9)).toEqual({
      history: "\r\n",
      historySequenceState: state,
    });
    expect(retainTerminalSnapshotHistory("\u001b[3\r\n\u001b[31", 6)).toEqual({
      history: "\r\n\u001b[31",
    });
    expect(retainTerminalSnapshotHistory("\u001b[3\r\n\u001b[3\r\n1", 8)).toEqual({
      history: "\r\n\u001b[3\r\n1",
    });

    expect(retainTerminalSnapshotHistory("\u001b[?2004hREADY", 5)).toEqual({
      history: "READY",
      historyModes: [2004],
    });
    const clipped = retainTerminalSnapshotHistory("\u001b[?20", 1);
    expect(clipped).toEqual({
      history: "",
      historySequenceState: state,
      historyModePrefix: "?20",
    });
    expect(
      skipTerminalSnapshotContinuation(
        clipped.historySequenceState ?? 0,
        "04hREADY",
        clipped.historyModePrefix,
      ),
    ).toEqual({
      state: 0,
      data: "\u001b[?2004hREADY",
    });

    const paste = "\u001b[?2004";
    expect(retainTerminalSnapshotHistory(`${paste}s${paste}h${paste}rREADY`, 5)).toEqual({
      history: "READY",
    });
    const saved = retainTerminalSnapshotHistory(`${paste}h${paste}s${paste}l`, 0);
    expect(saved).toEqual({ history: "", historySavedModes: [2004] });
    const replay = terminalModeSequence(terminalSnapshotState(saved));
    expect(retainTerminalSnapshotHistory(`${replay}${paste}rREADY`, 5)).toEqual({
      history: "READY",
      historyModes: [2004],
      historySavedModes: [2004],
    });
  });
});

describe("retainedTerminalHistory", () => {
  it("keeps a new escape sequence after a clipped sequence and still consumes ST", () => {
    expect(retainedTerminalHistory("\u001b]0;title\u001b[?2004hREADY", 15)).toBe(
      "\u001b[?2004hREADY",
    );
    expect(retainedTerminalHistory("\u001b[3\r\n1\u001b[mREADY", 11)).toBe("\r\n\u001b[mREADY");
    expect(retainedTerminalHistory("\u001b[3\r\n1\u001b", 4)).toBe("\r\n\u001b");
    expect(retainedTerminalHistory("\u001b]0;title\u001b\\READY", 10)).toBe("READY");
  });
});

describe("chunkTerminalWrite", () => {
  it("splits oversized writes so every chunk fits the contract", () => {
    const chunks = chunkTerminalWrite("y".repeat(TERMINAL_WRITE_MAX_LENGTH * 2 + 5));
    expect(chunks.map((chunk) => chunk.length)).toEqual([
      TERMINAL_WRITE_MAX_LENGTH,
      TERMINAL_WRITE_MAX_LENGTH,
      5,
    ]);
    expect(chunks.join("")).toHaveLength(TERMINAL_WRITE_MAX_LENGTH * 2 + 5);
  });
});

describe("terminal path edge whitespace", () => {
  it("keeps edge spaces in open and attach cwd and worktreePath", () => {
    const input = {
      threadId: "thread-1",
      terminalId: "term-1",
      cwd: "/tmp/wt ",
      worktreePath: "/tmp/wt ",
    };
    for (const decoded of [decodeTerminalOpenInput(input), decodeTerminalAttachInput(input)]) {
      expect(decoded.cwd).toBe("/tmp/wt ");
      expect(decoded.worktreePath).toBe("/tmp/wt ");
    }
  });
});
