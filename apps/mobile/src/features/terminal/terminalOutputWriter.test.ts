import {
  applyTerminalAttachStreamEvent,
  DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
  EMPTY_TERMINAL_BUFFER_STATE,
  terminalOutputText,
} from "@t3tools/client-runtime/state/terminal";
import { expect, it, vi } from "vite-plus/test";

import { createTerminalOutputWriter } from "./terminalOutputWriter";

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
  const writer = createTerminalOutputWriter(write, () => false);
  let state = EMPTY_TERMINAL_BUFFER_STATE;
  const chunks: string[] = [];
  await writer.write(state.output);
  for (let index = 0; index < 128; index += 1) {
    const chunk = `${index}\r\n`.padEnd(16 * 1024, "x");
    chunks.push(chunk);
    state = append(state, chunk);
    await writer.write(state.output);
    expect(write).toHaveBeenLastCalledWith(chunk, false, null);
  }
  expect(state.output.retainedBytes).toBe(DEFAULT_MAX_TERMINAL_BUFFER_BYTES);
  const retained = chunks.slice(-32).join("");
  expect(terminalOutputText(state.output)).toBe(retained);
  expect(write.mock.calls.filter(([, reset]) => reset)).toEqual([["", true, null]]);
  expect(write.mock.calls.reduce((total, [data]) => total + data.length, 0)).toBe(2 * 1024 * 1024);

  const remountedWrite = vi.fn(async () => {});
  await createTerminalOutputWriter(remountedWrite, () => false).write(state.output);
  expect(remountedWrite.mock.calls).toEqual([[retained, true, null]]);
});

it("recovers the newer snapshot queued during a rejected append without a third write", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const write = vi.fn(async () => {});
  const writer = createTerminalOutputWriter(write, () => false);
  const initial = append(EMPTY_TERMINAL_BUFFER_STATE, "initial");
  await writer.write(initial.output);
  write.mockImplementationOnce(async () => {
    started.resolve();
    await release.promise;
    throw new Error("partially applied append");
  });
  const first = append(initial, "-first");
  const draining = writer.write(first.output);
  await started.promise;
  const latest = append(first, "-latest");
  void writer.write(latest.output);
  release.resolve();
  await draining;
  expect(write.mock.calls).toEqual([
    ["initial", true, null],
    ["-first", false, null],
    ["initial-first-latest", true, null],
  ]);
  await writer.write(append(latest, "-next").output);
  expect(write).toHaveBeenLastCalledWith("-next", false, null);
});

it("keeps a read-only viewer's prompt when the shell's redraw mark spans two outputs", async () => {
  const write = vi.fn(async (_data: string, _reset: boolean) => {});
  let readOnly = true;
  const writer = createTerminalOutputWriter(write, () => readOnly);
  const first = append(EMPTY_TERMINAL_BUFFER_STATE, "done\r\n\x1b]133;A;re");
  await writer.write(first.output);
  const second = append(first, "draw=1\x07$ ");
  await writer.write(second.output);
  readOnly = false;
  await writer.write(append(second, "\x1b]133;A;redraw=1\x07$ ").output);
  expect(write.mock.calls.map(([data]) => data).join("")).toBe(
    "done\r\n\x1b]133;A;redraw=0\x07$ \x1b]133;A;redraw=1\x07$ ",
  );
});
