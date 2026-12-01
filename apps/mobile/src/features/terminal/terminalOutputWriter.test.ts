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
  const writer = createTerminalOutputWriter((next) => write(next.data, next.reset));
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

  const remountedWrite = vi.fn(async (_data: string, _reset: boolean) => {});
  await createTerminalOutputWriter((next) => remountedWrite(next.data, next.reset)).write(
    state.output,
  );
  expect(remountedWrite.mock.calls).toEqual([[retained, true]]);
});

it("recovers the newer snapshot queued during a rejected append without a third write", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const write = vi.fn(async (_data: string, _reset: boolean) => {});
  const writer = createTerminalOutputWriter((next) => write(next.data, next.reset));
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
    ["initial", true],
    ["-first", false],
    ["initial-first-latest", true],
  ]);
  await writer.write(append(latest, "-next").output);
  expect(write).toHaveBeenLastCalledWith("-next", false);
});

it("sends each PTY resize in order with the output, and keeps prompts only when asked", async () => {
  const mark = "\u001b]133;A;redraw=1\u0007";
  const resize = (state: typeof EMPTY_TERMINAL_BUFFER_STATE, cols: number) =>
    applyTerminalAttachStreamEvent(state, {
      type: "activity",
      threadId: "thread",
      terminalId: "term-1",
      hasRunningSubprocess: false,
      label: "Terminal",
      cols,
      rows: 6,
    });
  const write = vi.fn(async (_write: { readonly data: string }) => {});
  let keepPrompts = false;
  const writer = createTerminalOutputWriter(write, () => keepPrompts);
  let state = append(resize(EMPTY_TERMINAL_BUFFER_STATE, 44), `${mark}old>`);
  state = append(resize(state, 23), `${mark}new>`);
  await writer.write(state.output);
  // A resize the shell has not answered yet still reaches the view.
  state = resize(state, 30);
  await writer.write(state.output);
  keepPrompts = true;
  await writer.write(append(state, mark).output);

  expect(write.mock.calls.map(([call]) => call)).toEqual([
    { data: `${mark}old>`, reset: true, grid: { cols: 44, rows: 6 }, history: true },
    { data: `${mark}new>`, reset: false, grid: { cols: 23, rows: 6 }, history: false },
    { data: "", reset: false, grid: { cols: 30, rows: 6 }, history: false },
    {
      data: "\u001b]133;A;redraw=0\u0007",
      reset: false,
      grid: { cols: 30, rows: 6 },
      history: false,
    },
  ]);
});
