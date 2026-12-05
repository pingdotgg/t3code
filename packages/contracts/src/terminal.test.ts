import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  chunkTerminalWrite,
  DEFAULT_TERMINAL_ID,
  retainTerminalSnapshotHistory,
  retainedTerminalHistory,
  skipTerminalSnapshotContinuation,
  TERMINAL_WRITE_MAX_LENGTH,
  TerminalError,
  TerminalOpenInput,
  TerminalProviderEnvironmentError,
  terminalSequenceStateAfter,
} from "./terminal.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

const encodeTerminalError = Schema.encodeUnknownSync(TerminalError);
const decodeTerminalError = Schema.decodeUnknownSync(TerminalError);

describe("terminal snapshot replay after an omitted DCS", () => {
  const pendingDcs = "\u001bPz";
  const state = terminalSequenceStateAfter(0, pendingDcs);

  it.each([
    ["a next-line control", "\u0085ready", "\u001bEready"],
    ["a tab stop before carriage return and tab", "\u0088\r\tready", "\u001bH\r\tready"],
    ["a byte after a string terminator", "\u1700ready", "\ufffdready"],
  ])("preserves %s in a continuation", (_name, data, replay) => {
    expect(skipTerminalSnapshotContinuation(state, data)).toEqual({ state: 0, data: replay });
  });

  it.each([
    [8, "\u0085ready", "\u001bEready"],
    [8, "\u2140ready", "\u001bEready"],
    [10, "\u2140ready", "\u001bE\ufffdready"],
  ])("keeps the line break within a %i-byte history budget", (budget, rest, replay) => {
    const history = pendingDcs + "z".repeat(50) + rest;
    expect(retainTerminalSnapshotHistory(history, budget)).toEqual({ history: replay });
  });
});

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
    expect(retainedTerminalHistory("x\u001b\u001b[32mREADY", 10)).toBe("\u001b[32mREADY");
    expect(retainedTerminalHistory("\u001b[3\r\n1\u001b", 4)).toBe("\r\n\u001b");
    expect(retainedTerminalHistory("\u001b]0;title\u001b\\READY", 10)).toBe("READY");
  });
});

function decodeSync<S extends Schema.Top>(schema: S, input: unknown): Schema.Schema.Type<S> {
  return Schema.decodeUnknownSync(schema as never)(input) as Schema.Schema.Type<S>;
}

describe("TerminalProviderEnvironmentError", () => {
  it("round-trips its required cause without exposing it in the message", () => {
    const cause = { operation: "read-secret", detail: "secret backend unavailable" };
    const error = new TerminalProviderEnvironmentError({
      providerInstanceId: ProviderInstanceId.make("codex_work"),
      cause,
    });
    const encoded = encodeTerminalError(error);
    const decoded = decodeTerminalError(encoded);

    expect(decoded).toMatchObject({
      _tag: "TerminalProviderEnvironmentError",
      providerInstanceId: "codex_work",
      cause,
    });
    expect(decoded.message).toBe(
      "Could not prepare the terminal environment for provider instance: codex_work",
    );
    expect(decoded.message).not.toContain("secret backend unavailable");
  });
});

describe("TerminalOpenInput", () => {
  it("drops invalid env keys while retaining valid overrides", () => {
    const parsed = decodeSync(TerminalOpenInput, {
      threadId: "thread-1",
      terminalId: DEFAULT_TERMINAL_ID,
      cwd: "/tmp/project",
      env: { "bad-key": "1", GOOD_KEY: "2" },
    });
    expect(parsed.env).toEqual({ GOOD_KEY: "2" });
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

  it("does not cut a surrogate pair in half at the boundary", () => {
    const data = `${"z".repeat(TERMINAL_WRITE_MAX_LENGTH - 1)}😀tail`;
    const chunks = chunkTerminalWrite(data);
    expect(chunks[0]).toHaveLength(TERMINAL_WRITE_MAX_LENGTH - 1);
    expect(chunks[1]).toBe("😀tail");
    expect(chunks.join("")).toBe(data);
  });
});
