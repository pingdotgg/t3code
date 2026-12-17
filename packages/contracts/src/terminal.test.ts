import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  chunkTerminalWrite,
  retainTerminalSnapshotHistory,
  retainedTerminalHistory,
  skipTerminalSnapshotContinuation,
  TERMINAL_WRITE_MAX_LENGTH,
  TerminalAttachInput,
  TerminalOpenInput,
  TerminalSessionSnapshot,
  TerminalSummary,
  terminalSequenceStateAfter,
} from "./terminal.ts";

describe("terminal snapshot replay after a clipped CSI", () => {
  it("keeps line breaks the terminal executed inside the CSI", () => {
    const state = terminalSequenceStateAfter(0, "\u001b[3");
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
  const spacedWorktree = "/tmp/wt ";
  const decodeOpen = Schema.decodeUnknownSync(TerminalOpenInput);
  const decodeAttach = Schema.decodeUnknownSync(TerminalAttachInput);
  const decodeSnapshot = Schema.decodeUnknownSync(TerminalSessionSnapshot);
  const decodeSummary = Schema.decodeUnknownSync(TerminalSummary);

  const baseSnapshot = {
    threadId: "thread-1",
    terminalId: "term-1",
    cwd: spacedWorktree,
    worktreePath: null,
    status: "running" as const,
    pid: 1234,
    history: "",
    exitCode: null,
    exitSignal: null,
    label: "Terminal",
    updatedAt: "2026-04-20T00:00:00.000Z",
  };
  const baseSummary = {
    threadId: "thread-1",
    terminalId: "term-1",
    cwd: spacedWorktree,
    worktreePath: null,
    status: "running" as const,
    pid: 1234,
    exitCode: null,
    exitSignal: null,
    hasRunningSubprocess: false,
    label: "Terminal",
    updatedAt: "2026-04-20T00:00:00.000Z",
  };

  it("keeps trailing whitespace in snapshot and summary cwd", () => {
    expect(decodeSnapshot(baseSnapshot).cwd).toBe(spacedWorktree);
    expect(decodeSummary(baseSummary).cwd).toBe(spacedWorktree);
  });

  it("keeps trailing whitespace in open, attach, snapshot, and summary cwd and worktreePath", () => {
    const opened = decodeOpen({
      threadId: "thread-1",
      terminalId: "term-1",
      cwd: spacedWorktree,
      worktreePath: spacedWorktree,
    });
    const attached = decodeAttach({
      threadId: "thread-1",
      terminalId: "term-1",
      cwd: spacedWorktree,
      worktreePath: spacedWorktree,
    });
    const snapshot = decodeSnapshot({ ...baseSnapshot, worktreePath: spacedWorktree });
    const summary = decodeSummary({ ...baseSummary, worktreePath: spacedWorktree });

    expect(opened.cwd).toBe(spacedWorktree);
    expect(opened.worktreePath).toBe(spacedWorktree);
    expect(attached.cwd).toBe(spacedWorktree);
    expect(attached.worktreePath).toBe(spacedWorktree);
    expect(snapshot.worktreePath).toBe(spacedWorktree);
    expect(summary.worktreePath).toBe(spacedWorktree);
  });
});
