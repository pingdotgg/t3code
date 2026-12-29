import { DEFAULT_MAX_TERMINAL_BUFFER_BYTES } from "@t3tools/contracts/terminal";
import { expect, it, vi } from "vite-plus/test";

import { terminalOutputText } from "./terminalOutput.ts";
import { createTerminalOutputWriter } from "./terminalOutputWriter.ts";
import { applyTerminalAttachStreamEvent, EMPTY_TERMINAL_BUFFER_STATE } from "./terminalSession.ts";

function append(
  state: typeof EMPTY_TERMINAL_BUFFER_STATE,
  data: string,
  limit = DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
) {
  return applyTerminalAttachStreamEvent(
    state,
    { type: "output", data, threadId: "thread", terminalId: "term-1" },
    limit,
  );
}

it("appends across rollover without replay and seeds fresh writers with only bounded history", async () => {
  const write = vi.fn(async (_data: string, _reset: boolean) => {});
  const writer = createTerminalOutputWriter(write);
  let state = EMPTY_TERMINAL_BUFFER_STATE;
  const chunks: string[] = [];
  await writer.write(state.output);
  for (let index = 0; index < 128; index += 1) {
    const chunk = `${index}\r\n`.padEnd(16 * 1024, "x");
    chunks.push(chunk);
    state = append(state, chunk);
    await writer.write(state.output);
    expect(write).toHaveBeenLastCalledWith(chunk, false);
  }
  expect(state.output.retainedBytes).toBe(DEFAULT_MAX_TERMINAL_BUFFER_BYTES);
  const retained = chunks.slice(-32).join("");
  expect(terminalOutputText(state.output)).toBe(retained);
  expect(write.mock.calls.filter(([, reset]) => reset)).toEqual([["", true]]);
  expect(write.mock.calls.reduce((total, [data]) => total + data.length, 0)).toBe(2 * 1024 * 1024);

  const remountedWrite = vi.fn(async () => {});
  await createTerminalOutputWriter(remountedWrite).write(state.output);
  expect(remountedWrite.mock.calls).toEqual([[retained, true]]);
});

it("restores evicted input modes for a remounted view and a rebuilt native terminal", async () => {
  const setModes = "\u001b[?1049h\u001b[?1002h\u001b[?1006h\u001b[?2004h";
  const writer = createTerminalOutputWriter(async () => {});
  let state = append(EMPTY_TERMINAL_BUFFER_STATE, setModes);
  for (let index = 0; index < 33; index += 1) {
    state = append(state, `${index}\r\n`.padEnd(16 * 1024, "x"));
    await writer.write(state.output);
  }
  expect(terminalOutputText(state.output)).not.toContain("\u001b");

  const remountedWrite = vi.fn(async (_data: string, _reset: boolean) => {});
  await createTerminalOutputWriter(remountedWrite).write(state.output);
  const [data, reset] = remountedWrite.mock.calls[0]!;
  expect(reset).toBe(true);
  expect(data.startsWith("\u001b[?1049;1002;1006;2004h")).toBe(true);
  // Native buffers keep this many bytes, so a longer reset would lose its leading modes again.
  expect(data.length).toBeLessThanOrEqual(DEFAULT_MAX_TERMINAL_BUFFER_BYTES);
  expect(writer.replay()).toBe(data);
});

it("replays the first retained row after a cut through a color sequence", async () => {
  const chunk = 16 * 1024;
  const row = "JOB1234";
  const bytes = DEFAULT_MAX_TERMINAL_BUFFER_BYTES;
  for (const setModes of ["", "\u001b[?1049h\u001b[?1002h\u001b[?2004h"]) {
    // The cut leaves the color's final byte, then resets the restored modes can displace.
    const resets = setModes === "" ? "" : "\u001b[0m".repeat(16);
    const retained = `m${resets}${row}`.padEnd(bytes, "x");
    const output = `${setModes}\u001b[31${retained}`;
    let state = EMPTY_TERMINAL_BUFFER_STATE;
    for (let start = 0; start < output.length; start += chunk) {
      state = append(state, output.slice(start, start + chunk));
    }
    expect(state.output.retainedBytes).toBe(bytes);

    const write = vi.fn(async (_data: string, _reset: boolean) => {});
    await createTerminalOutputWriter(write).write(state.output);
    const [data] = write.mock.calls[0]!;
    expect(data.length).toBeLessThanOrEqual(bytes);
    expect(data.endsWith(retained.slice(retained.indexOf(row)))).toBe(true);
    if (setModes === "") expect(data).toBe(retained.slice(1));
  }
});
