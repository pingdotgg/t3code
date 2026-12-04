import { describe, expect, it } from "vite-plus/test";

import {
  EnvironmentId,
  retainTerminalSnapshotHistory,
  retainedTerminalHistory,
  terminalSequenceStateAfter,
  TerminalSessionSnapshot,
  ThreadId,
} from "@t3tools/contracts";

import {
  applyTerminalAttachStreamEvent,
  applyTerminalMetadataStreamEvent,
  combineTerminalSessionState,
  EMPTY_TERMINAL_BUFFER_STATE,
  INITIAL_TERMINAL_OUTPUT_CURSOR,
  nextTerminalAttachSeedState,
  readTerminalOutputUpdate,
  terminalOutputText,
} from "./terminalSession.ts";

const TARGET = {
  environmentId: EnvironmentId.make("env-local"),
  threadId: ThreadId.make("thread-1"),
  terminalId: "term-1",
} as const;

const BASE_SNAPSHOT: TerminalSessionSnapshot = {
  threadId: TARGET.threadId,
  terminalId: TARGET.terminalId,
  cwd: "/repo",
  worktreePath: null,
  status: "running",
  pid: 123,
  history: "hello",
  exitCode: null,
  exitSignal: null,
  label: "Terminal 1",
  updatedAt: "2026-04-01T00:00:00.000Z",
};

describe("terminal session reducers", () => {
  it.each([
    {
      title: "zero-byte attach budget",
      history: "\u001b]0;Build ",
      budget: 0,
      chunks: ["progress", "\u0007"],
      attach: true,
    },
    {
      title: "title cut during observe",
      history: "\u001b]0;Build ",
      budget: 2,
      chunks: ["progress", "\u0007"],
      attach: false,
    },
    {
      title: "split surrogate in a cut DCS",
      history: "\u001bP" + "中".repeat(2_000) + "\ud83d",
      budget: 4_096,
      chunks: ["\ude00"],
      attach: true,
    },
    {
      title: "CSI omitted after replayable history",
      history: "before\n",
      budget: 8_192,
      chunks: ["C"],
      attach: false,
      historySequenceState: terminalSequenceStateAfter(0, "\u001b[20"),
    },
    {
      title: "SGR replacing an omitted OSC",
      history: "before\n",
      budget: 8_192,
      chunks: ["progress", "\u001b[31m"],
      attach: false,
      historySequenceState: terminalSequenceStateAfter(0, "\u001b]0;title"),
      escapeReplay: "\u001b[31m",
    },
    {
      title: "split string terminator after an omitted OSC",
      history: "before\n",
      budget: 8_192,
      chunks: ["progress", "\u001b", "\\"],
      attach: false,
      historySequenceState: terminalSequenceStateAfter(0, "\u001b]0;title"),
    },
  ])(
    "skips a continuation after $title",
    ({ history, budget, chunks, attach, historySequenceState, escapeReplay }) => {
      const snapshot = {
        ...BASE_SNAPSHOT,
        ...(attach
          ? retainTerminalSnapshotHistory(history, budget)
          : { history, historySequenceState }),
      };
      const clientBudget = attach ? 8_192 : budget;
      let state = applyTerminalAttachStreamEvent(
        EMPTY_TERMINAL_BUFFER_STATE,
        { type: "snapshot", snapshot },
        clientBudget,
      );
      const initial = readTerminalOutputUpdate(state.output, INITIAL_TERMINAL_OUTPUT_CURSOR);
      const replayed = historySequenceState === undefined ? "" : history;
      expect(initial).toMatchObject({ type: "reset", data: replayed });
      let cursor = initial.cursor;
      for (const data of [...chunks, "ok"]) {
        state = applyTerminalAttachStreamEvent(
          state,
          { type: "output", threadId: TARGET.threadId, terminalId: TARGET.terminalId, data },
          clientBudget,
        );
        const update = readTerminalOutputUpdate(state.output, cursor);
        expect("data" in update ? update.data : "").toBe(
          data === "ok" || data === escapeReplay ? data : "",
        );
        cursor = update.cursor;
      }
      expect(terminalOutputText(state.output)).toBe(replayed + (escapeReplay ?? "") + "ok");
    },
  );

  it("keeps skipping a clipped CSI after replaying the line breaks it ran", () => {
    let state = applyTerminalAttachStreamEvent(
      EMPTY_TERMINAL_BUFFER_STATE,
      {
        type: "snapshot",
        snapshot: { ...BASE_SNAPSHOT, ...retainTerminalSnapshotHistory("\u001b[3\r\n1234", 6) },
      },
      8_192,
    );
    let update = readTerminalOutputUpdate(state.output, INITIAL_TERMINAL_OUTPUT_CURSOR);
    let replayed = "data" in update ? update.data : "";
    for (const data of ["\r\n1", "mREADY"]) {
      state = applyTerminalAttachStreamEvent(
        state,
        { type: "output", threadId: TARGET.threadId, terminalId: TARGET.terminalId, data },
        8_192,
      );
      update = readTerminalOutputUpdate(state.output, update.cursor);
      replayed += "data" in update ? update.data : "";
    }
    expect(replayed).toBe("\r\n\r\nREADY");
  });

  it("prefers live attach status over stale metadata after the attach stream starts", () => {
    const summary = applyTerminalMetadataStreamEvent([], {
      type: "snapshot",
      terminals: [
        {
          threadId: BASE_SNAPSHOT.threadId,
          terminalId: BASE_SNAPSHOT.terminalId,
          cwd: BASE_SNAPSHOT.cwd,
          worktreePath: BASE_SNAPSHOT.worktreePath,
          status: "running",
          pid: BASE_SNAPSHOT.pid,
          exitCode: BASE_SNAPSHOT.exitCode,
          exitSignal: BASE_SNAPSHOT.exitSignal,
          updatedAt: BASE_SNAPSHOT.updatedAt,
          hasRunningSubprocess: false,
          label: BASE_SNAPSHOT.label,
        },
      ],
    })[0]!;
    const attached = applyTerminalAttachStreamEvent(EMPTY_TERMINAL_BUFFER_STATE, {
      type: "error",
      threadId: TARGET.threadId,
      terminalId: TARGET.terminalId,
      message: "Terminal disconnected.",
    });

    expect(combineTerminalSessionState(summary, attached)).toMatchObject({
      status: "error",
      error: "Terminal disconnected.",
      version: 1,
    });
  });

  it("keeps a startup failure carried by an attach snapshot", () => {
    const attached = applyTerminalAttachStreamEvent(nextTerminalAttachSeedState(), {
      type: "snapshot",
      snapshot: { ...BASE_SNAPSHOT, status: "error", pid: null, error: "Failed to spawn PTY." },
    });

    expect(attached).toMatchObject({ status: "error", error: "Failed to spawn PTY." });
  });

  it("follows the shared PTY grid from snapshots and activity without disturbing output", () => {
    const attached = applyTerminalAttachStreamEvent(nextTerminalAttachSeedState(), {
      type: "snapshot",
      snapshot: { ...BASE_SNAPSHOT, cols: 130, rows: 15 },
    });
    const activity = {
      type: "activity",
      threadId: TARGET.threadId,
      terminalId: TARGET.terminalId,
      hasRunningSubprocess: false,
      label: "Terminal 1",
    } as const;
    const narrowed = applyTerminalAttachStreamEvent(attached, { ...activity, cols: 54, rows: 15 });
    // Activity from a server without geometry, or a repeat, must not reset the renderer.
    const unchanged = applyTerminalAttachStreamEvent(
      applyTerminalAttachStreamEvent(narrowed, activity),
      { ...activity, cols: 54, rows: 15 },
    );

    expect(attached.grid).toEqual({ cols: 130, rows: 15 });
    expect(narrowed).toEqual({ ...attached, grid: { cols: 54, rows: 15 } });
    expect(unchanged).toBe(narrowed);
  });

  it("preserves a BOM code point at a new output chunk boundary", () => {
    const initial = applyTerminalAttachStreamEvent(EMPTY_TERMINAL_BUFFER_STATE, {
      type: "snapshot",
      snapshot: { ...BASE_SNAPSHOT, history: "" },
    });
    const cursor = readTerminalOutputUpdate(initial.output, INITIAL_TERMINAL_OUTPUT_CURSOR).cursor;
    const data = `${"x".repeat(16_384)}\uFEFF${"y".repeat(20)}`;
    const state = applyTerminalAttachStreamEvent(initial, {
      type: "output",
      threadId: TARGET.threadId,
      terminalId: TARGET.terminalId,
      data,
    });

    expect(terminalOutputText(state.output)).toBe(data);
    expect(readTerminalOutputUpdate(state.output, cursor)).toMatchObject({ type: "append", data });
    expect(state.output.retainedBytes).toBe(new TextEncoder().encode(data).byteLength);
  });

  it("preserves a leading BOM in the retained snapshot tail", () => {
    const state = applyTerminalAttachStreamEvent(
      EMPTY_TERMINAL_BUFFER_STATE,
      { type: "snapshot", snapshot: { ...BASE_SNAPSHOT, history: "discard\uFEFFtail" } },
      7,
    );

    expect(terminalOutputText(state.output)).toBe("\uFEFFtail");
    expect(state.output.retainedBytes).toBe(7);
    const serverTail = retainedTerminalHistory("discard﻿tail", 7);
    expect(
      applyTerminalAttachStreamEvent(
        EMPTY_TERMINAL_BUFFER_STATE,
        { type: "snapshot", snapshot: { ...BASE_SNAPSHOT, history: serverTail } },
        7,
      ),
    ).toEqual(state);
  });

  it("trims whole Unicode code points from a partially retained chunk", () => {
    let state = applyTerminalAttachStreamEvent(
      EMPTY_TERMINAL_BUFFER_STATE,
      { type: "snapshot", snapshot: { ...BASE_SNAPSHOT, history: "é界🙂end" } },
      12,
    );
    let cursor = readTerminalOutputUpdate(state.output, INITIAL_TERMINAL_OUTPUT_CURSOR).cursor;
    for (const [data, expected, retainedBytes] of [
      ["x", "界🙂endx", 11],
      ["yz", "🙂endxyz", 10],
      ["abc", "endxyzabc", 9],
    ] as const) {
      state = applyTerminalAttachStreamEvent(
        state,
        { type: "output", threadId: TARGET.threadId, terminalId: TARGET.terminalId, data },
        12,
      );
      const update = readTerminalOutputUpdate(state.output, cursor);
      expect(update).toMatchObject({ type: "append", data });
      expect(terminalOutputText(state.output)).toBe(expected);
      expect(state.output.retainedBytes).toBe(retainedBytes);
      cursor = update.cursor;
    }
  });

  it("does not retain the tail of a control sequence whose introducer was trimmed", () => {
    for (const [history, maxBytes, replayable] of [
      ["prefix\u001b[31mOK", 6, /^(?:[a-z]*\u001b\[31mOK|O?K?)$/],
      ["prefix\u001b]0;HIDDEN\u0007OK", 10, /^(?:[a-z]*\u001b\]0;HIDDEN\u0007OK|O?K?)$/],
      ["prefix\u001b]0;HIDDEN\u0007OK", 4, /^(?:[a-z]*\u001b\]0;HIDDEN\u0007OK|O?K?)$/],
    ] as const) {
      const state = applyTerminalAttachStreamEvent(
        EMPTY_TERMINAL_BUFFER_STATE,
        { type: "snapshot", snapshot: { ...BASE_SNAPSHOT, history } },
        maxBytes,
      );
      expect(terminalOutputText(state.output)).toBe("OK");

      // The same text as live output: a mounted terminal still receives every byte, while one
      // that mounts later, even inside the sequence, never prints the rest of it.
      let live = applyTerminalAttachStreamEvent(
        EMPTY_TERMINAL_BUFFER_STATE,
        { type: "snapshot", snapshot: { ...BASE_SNAPSHOT, history: "" } },
        maxBytes,
      );
      const readers = [{ cursor: INITIAL_TERMINAL_OUTPUT_CURSOR, written: "" }];
      for (const data of history) {
        live = applyTerminalAttachStreamEvent(
          live,
          { type: "output", threadId: TARGET.threadId, terminalId: TARGET.terminalId, data },
          maxBytes,
        );
        readers.push({ cursor: INITIAL_TERMINAL_OUTPUT_CURSOR, written: "" });
        for (const reader of readers) {
          const update = readTerminalOutputUpdate(live.output, reader.cursor);
          if (update.type === "reset") reader.written = update.data;
          if (update.type === "append") reader.written += update.data;
          reader.cursor = update.cursor;
        }
      }
      expect(readers[0]!.written).toBe(history);
      for (const reader of readers) expect(reader.written).toMatch(replayable);
      expect(terminalOutputText(live.output)).toBe("OK");
    }
  });

  it("delivers all output when several events arrive before a renderer reads", () => {
    const initial = applyTerminalAttachStreamEvent(EMPTY_TERMINAL_BUFFER_STATE, {
      type: "snapshot",
      snapshot: BASE_SNAPSHOT,
    });
    const cursor = readTerminalOutputUpdate(initial.output, INITIAL_TERMINAL_OUTPUT_CURSOR).cursor;
    let state = initial;
    for (const data of [" one", " two", " three"]) {
      state = applyTerminalAttachStreamEvent(state, {
        type: "output",
        threadId: TARGET.threadId,
        terminalId: TARGET.terminalId,
        data,
      });
    }
    const update = readTerminalOutputUpdate(state.output, cursor);
    expect(update).toMatchObject({ type: "append", data: " one two three" });
    expect(readTerminalOutputUpdate(state.output, update.cursor).type).toBe("none");
  });

  it("bounds historical chunk inspection when reading new tail output", () => {
    let state = applyTerminalAttachStreamEvent(EMPTY_TERMINAL_BUFFER_STATE, {
      type: "snapshot",
      snapshot: { ...BASE_SNAPSHOT, history: "" },
    });
    for (let index = 0; index < 512; index += 1) {
      state = applyTerminalAttachStreamEvent(state, {
        type: "output",
        threadId: TARGET.threadId,
        terminalId: TARGET.terminalId,
        data: "history\r\n",
      });
    }
    const cursor = readTerminalOutputUpdate(state.output, INITIAL_TERMINAL_OUTPUT_CURSOR).cursor;
    const next = applyTerminalAttachStreamEvent(state, {
      type: "output",
      threadId: TARGET.threadId,
      terminalId: TARGET.terminalId,
      data: "latest\r\n",
    });
    let historicalChunkReads = 0;
    const chunks = next.output.chunks.map((chunk, index) =>
      index < state.output.chunks.length
        ? {
            ...chunk,
            get startOffset() {
              historicalChunkReads += 1;
              return chunk.startOffset;
            },
          }
        : chunk,
    );

    expect(readTerminalOutputUpdate({ ...next.output, chunks }, cursor)).toMatchObject({
      type: "append",
      data: "latest\r\n",
    });
    expect(historicalChunkReads).toBeLessThanOrEqual(2);
  });

  it("preserves the byte-limited tail and resets a cursor before a partially trimmed chunk", () => {
    const initial = applyTerminalAttachStreamEvent(EMPTY_TERMINAL_BUFFER_STATE, {
      type: "snapshot",
      snapshot: { ...BASE_SNAPSHOT, history: "" },
    });
    const staleCursor = readTerminalOutputUpdate(
      initial.output,
      INITIAL_TERMINAL_OUTPUT_CURSOR,
    ).cursor;
    const first = applyTerminalAttachStreamEvent(initial, {
      type: "output",
      threadId: TARGET.threadId,
      terminalId: TARGET.terminalId,
      data: "hello",
    });
    const caughtUpCursor = readTerminalOutputUpdate(first.output, staleCursor).cursor;
    const state = applyTerminalAttachStreamEvent(
      first,
      { type: "output", threadId: TARGET.threadId, terminalId: TARGET.terminalId, data: " world" },
      8,
    );

    expect(readTerminalOutputUpdate(state.output, caughtUpCursor)).toMatchObject({
      type: "append",
      data: " world",
    });
    expect(readTerminalOutputUpdate(state.output, staleCursor)).toMatchObject({
      type: "reset",
      data: "lo world",
    });
    expect(state.output.retainedBytes).toBe(8);
  });

  it("skips the rest of an unfinished title when reading text after a clear", () => {
    let state = applyTerminalAttachStreamEvent(EMPTY_TERMINAL_BUFFER_STATE, {
      type: "snapshot",
      snapshot: BASE_SNAPSHOT,
    });
    state = applyTerminalAttachStreamEvent(state, {
      type: "cleared",
      ...TARGET,
      pendingControlSequence: "\u001b]0;Build ",
    });
    for (const data of ["pro", "gress"]) {
      state = applyTerminalAttachStreamEvent(state, { type: "output", ...TARGET, data });
      expect(terminalOutputText(state.output)).toBe("");
    }
    state = applyTerminalAttachStreamEvent(state, {
      type: "output",
      ...TARGET,
      data: "\u0007ready",
    });
    expect(terminalOutputText(state.output)).toBe("ready");
  });

  it("resets for repeated snapshots and restart even when output text repeats, and erases on clear", () => {
    let state = applyTerminalAttachStreamEvent(EMPTY_TERMINAL_BUFFER_STATE, {
      type: "snapshot",
      snapshot: BASE_SNAPSHOT,
    });
    let cursor = readTerminalOutputUpdate(state.output, INITIAL_TERMINAL_OUTPUT_CURSOR).cursor;
    const attachedGeneration = state.output.generation;
    // A socket reconnect resubscribes the same stream, so the server's new snapshot gets no seed.
    state = applyTerminalAttachStreamEvent(state, { type: "snapshot", snapshot: BASE_SNAPSHOT });
    const repeated = readTerminalOutputUpdate(state.output, cursor);
    expect(repeated).toMatchObject({ type: "reset", data: "hello" });
    expect(state.version).toBe(2);
    // Viewers replay their measured grid once per generation; the new attachment holds the old size.
    expect(state.output.generation).not.toBe(attachedGeneration);
    cursor = repeated.cursor;

    state = applyTerminalAttachStreamEvent(state, {
      type: "cleared",
      threadId: TARGET.threadId,
      terminalId: TARGET.terminalId,
    });
    // Clear erases text in place: a full reset would drop the running program's modes.
    const erase = "\u001b[H\u001b[2J\u001b[3J";
    const cleared = readTerminalOutputUpdate(state.output, cursor);
    expect(cleared).toMatchObject({ type: "append", data: erase });
    expect(readTerminalOutputUpdate(state.output, INITIAL_TERMINAL_OUTPUT_CURSOR)).toMatchObject({
      type: "reset",
      data: `hello${erase}`,
    });
    expect(terminalOutputText(state.output)).toBe("");
    const afterClear = applyTerminalAttachStreamEvent(state, {
      type: "output",
      threadId: TARGET.threadId,
      terminalId: TARGET.terminalId,
      data: "next",
    });
    expect(terminalOutputText(afterClear.output)).toBe("next");
    state = applyTerminalAttachStreamEvent(state, {
      type: "restarted",
      threadId: TARGET.threadId,
      terminalId: TARGET.terminalId,
      snapshot: BASE_SNAPSHOT,
    });
    expect(readTerminalOutputUpdate(state.output, cleared.cursor)).toMatchObject({
      type: "reset",
      data: "hello",
    });
    expect(state.lifecycleVersion).toBe(2);
  });

  it("does not reuse a renderer cursor when a fresh attach has matching counters", () => {
    const first = applyTerminalAttachStreamEvent(nextTerminalAttachSeedState(), {
      type: "snapshot",
      snapshot: BASE_SNAPSHOT,
    });
    const cursor = readTerminalOutputUpdate(first.output, INITIAL_TERMINAL_OUTPUT_CURSOR).cursor;
    const next = applyTerminalAttachStreamEvent(nextTerminalAttachSeedState(), {
      type: "snapshot",
      snapshot: { ...BASE_SNAPSHOT, history: "other" },
    });
    expect(next.output.resetVersion).toBe(first.output.resetVersion);
    expect(next.output.nextOffset).toBe(first.output.nextOffset);
    expect(readTerminalOutputUpdate(next.output, cursor)).toMatchObject({
      type: "reset",
      data: "other",
    });
    expect(next.lifecycleVersion).toBe(0);
  });

  it("appends every unread character across a compaction boundary", () => {
    let state = applyTerminalAttachStreamEvent(EMPTY_TERMINAL_BUFFER_STATE, {
      type: "snapshot",
      snapshot: { ...BASE_SNAPSHOT, history: "" },
    });
    let cursor = readTerminalOutputUpdate(state.output, INITIAL_TERMINAL_OUTPUT_CURSOR).cursor;
    const writes = Array.from({ length: 1200 }, (_, index) => ["x", "é", "界", "🙂"][index % 4]!);
    for (const [index, data] of writes.entries()) {
      state = applyTerminalAttachStreamEvent(state, {
        type: "output",
        threadId: TARGET.threadId,
        terminalId: TARGET.terminalId,
        data,
      });
      if (index === 99) cursor = readTerminalOutputUpdate(state.output, cursor).cursor;
    }
    expect(readTerminalOutputUpdate(state.output, cursor)).toMatchObject({
      type: "append",
      data: writes.slice(100).join(""),
    });
  });

  it("appends incremental snapshots without resetting output generation or lifecycleVersion", () => {
    let state = applyTerminalAttachStreamEvent(nextTerminalAttachSeedState(), {
      type: "snapshot",
      snapshot: { ...BASE_SNAPSHOT, sessionGeneration: "gen-1", sequence: 1 },
    });
    const outputGeneration = state.output.generation;
    let cursor = readTerminalOutputUpdate(state.output, INITIAL_TERMINAL_OUTPUT_CURSOR).cursor;
    expect(state.attachGeneration).toBe(1);
    expect(state.sessionGeneration).toBe("gen-1");
    expect(state.lastSequence).toBe(1);

    // Caught-up incremental snapshot keeps output identical while advancing attachGeneration.
    const caughtUp = applyTerminalAttachStreamEvent(state, {
      type: "snapshot",
      snapshot: {
        ...BASE_SNAPSHOT,
        history: "",
        incremental: true,
        sessionGeneration: "gen-1",
        sequence: 1,
      },
    });
    expect(caughtUp.output).toBe(state.output);
    expect(readTerminalOutputUpdate(caughtUp.output, cursor).type).toBe("none");
    expect(caughtUp.attachGeneration).toBe(2);
    expect(caughtUp.lifecycleVersion).toBe(0);

    // Delta incremental snapshot appends without resetting the terminal buffer.
    state = applyTerminalAttachStreamEvent(caughtUp, {
      type: "snapshot",
      snapshot: {
        ...BASE_SNAPSHOT,
        history: " world",
        incremental: true,
        sessionGeneration: "gen-1",
        sequence: 3,
      },
    });
    const appended = readTerminalOutputUpdate(state.output, cursor);
    expect(appended).toMatchObject({ type: "append", data: " world" });
    expect(state.output.generation).toBe(outputGeneration);
    expect(state.attachGeneration).toBe(3);
    expect(state.lifecycleVersion).toBe(0);
    expect(state.lastSequence).toBe(3);
    cursor = appended.cursor;

    // A mismatched sessionGeneration falls back to a full reset even if flagged incremental.
    const reset = applyTerminalAttachStreamEvent(state, {
      type: "snapshot",
      snapshot: {
        ...BASE_SNAPSHOT,
        history: "fresh",
        incremental: true,
        sessionGeneration: "gen-2",
        sequence: 1,
      },
    });
    expect(readTerminalOutputUpdate(reset.output, cursor)).toMatchObject({
      type: "reset",
      data: "fresh",
    });
    expect(reset.output.generation).not.toBe(outputGeneration);
    expect(reset.lifecycleVersion).toBe(1);
    expect(reset.sessionGeneration).toBe("gen-2");
    expect(reset.lastSequence).toBe(1);

    // Clear invalidates the old generation token until the next snapshot.
    const cleared = applyTerminalAttachStreamEvent(reset, {
      type: "cleared",
      threadId: TARGET.threadId,
      terminalId: TARGET.terminalId,
      sequence: 2,
    });
    expect(cleared.sessionGeneration).toBeNull();
    expect(cleared.lastSequence).toBeNull();
  });

  it("does not advance lastSequence on activity, exited, or error events", () => {
    const initial = applyTerminalAttachStreamEvent(nextTerminalAttachSeedState(), {
      type: "snapshot",
      snapshot: { ...BASE_SNAPSHOT, sessionGeneration: "gen-1", sequence: 2, cols: 80, rows: 24 },
    });
    expect(initial.lastSequence).toBe(2);

    // Activity without grid change keeps reference identity and never advances lastSequence.
    const sameGridActivity = applyTerminalAttachStreamEvent(initial, {
      type: "activity",
      threadId: TARGET.threadId,
      terminalId: TARGET.terminalId,
      hasRunningSubprocess: true,
      label: "node",
      sequence: 5,
    });
    expect(sameGridActivity).toBe(initial);
    expect(sameGridActivity.lastSequence).toBe(2);

    // Activity with grid change updates grid only, leaving lastSequence at the last delivered output/snapshot.
    const resizedActivity = applyTerminalAttachStreamEvent(initial, {
      type: "activity",
      threadId: TARGET.threadId,
      terminalId: TARGET.terminalId,
      hasRunningSubprocess: true,
      label: "node",
      cols: 120,
      rows: 30,
      sequence: 6,
    });
    expect(resizedActivity.grid).toEqual({ cols: 120, rows: 30 });
    expect(resizedActivity.lastSequence).toBe(2);

    // Delivered output advances lastSequence even when its sequence precedes an earlier activity event.
    const afterOutput = applyTerminalAttachStreamEvent(resizedActivity, {
      type: "output",
      threadId: TARGET.threadId,
      terminalId: TARGET.terminalId,
      data: " world",
      sequence: 4,
    });
    expect(afterOutput.lastSequence).toBe(4);

    // Exited and error events do not advance lastSequence either.
    const afterExited = applyTerminalAttachStreamEvent(afterOutput, {
      type: "exited",
      threadId: TARGET.threadId,
      terminalId: TARGET.terminalId,
      exitCode: 0,
      exitSignal: null,
      sequence: 7,
    });
    expect(afterExited.lastSequence).toBe(4);

    const afterError = applyTerminalAttachStreamEvent(afterOutput, {
      type: "error",
      threadId: TARGET.threadId,
      terminalId: TARGET.terminalId,
      message: "boom",
      sequence: 8,
    });
    expect(afterError.lastSequence).toBe(4);
  });
});
