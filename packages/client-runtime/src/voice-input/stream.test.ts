import { DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { type SpeechStreamEvent } from "@t3tools/contracts";
import { openSpeechStream } from "./stream.ts";

class TestSocket extends EventTarget {
  sent: (string | Uint8Array)[] = [];
  closed = false;
  send(data: string | Uint8Array) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
    this.dispatchEvent(new Event("close"));
  }
  receive(event: SpeechStreamEvent) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
  }
}

function connect(
  bufferedAudio?: Float32Array,
  canSend = () => true,
  wire: { readonly audioEncoding?: "pcm16"; readonly partialText?: boolean } = {},
  ready = true,
) {
  const socket = new TestSocket();
  const abort = new AbortController();
  const onText = vi.fn();
  const onError = vi.fn();
  const stream = openSpeechStream({
    url: "wss://environment.test/ws/voice",
    options: DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
    ...wire,
    signal: abort.signal,
    canSend,
    onText,
    onError,
    createSocket: () => socket as unknown as WebSocket,
  });
  socket.dispatchEvent(new Event("open"));
  expect(JSON.parse(socket.sent.shift() as string)).toEqual({
    type: "start",
    options: DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
    ...wire,
  });
  if (bufferedAudio) {
    stream.feed(bufferedAudio);
    expect(socket.sent).toHaveLength(0);
  }
  if (ready) socket.receive({ type: "ready" });
  return { socket, abort, onText, onError, stream };
}

it("drains ordered PCM before finishing and replaces tentative hypotheses", async () => {
  const { socket, stream, onText } = connect(new Float32Array([0.1]));
  stream.feed(new Float32Array([0.2]));
  stream.feed(new Float32Array([0.3]));
  const final = stream.finish();
  // Two frames are in flight; the third and finish wait for the window.
  expect(socket.sent).toHaveLength(2);
  socket.receive({ type: "update", revision: 1, text: { committed: "hello ", tentative: "were" } });
  expect(new Float32Array((socket.sent[2] as Uint8Array).slice().buffer)[0]).toBeCloseTo(0.3);
  // Finish follows the last frame at once rather than after its acknowledgement.
  expect(socket.sent[3]).toBe('{"type":"finish"}');
  socket.receive({
    type: "update",
    revision: 2,
    text: { committed: "hello ", tentative: "world" },
  });
  socket.receive({ type: "update", revision: 3, text: null });
  expect(socket.sent).toHaveLength(4);
  expect(onText.mock.calls.map(([text]) => text)).toEqual([
    { committed: "hello ", tentative: "were" },
    { committed: "hello ", tentative: "world" },
  ]);
  socket.receive({ type: "finished", text: "hello world" });
  await expect(final).resolves.toBe("hello world");
  expect(socket.closed).toBe(true);
});

it.each(["cancel", "revoke"])("does not send queued frames after %s", async (action) => {
  let allowed = true;
  const { socket, stream, abort, onText } = connect(undefined, () => allowed);
  stream.feed(new Float32Array([0.1]));
  stream.feed(new Float32Array([0.2]));
  stream.feed(new Float32Array([0.3]));
  if (action === "cancel") abort.abort();
  else allowed = false;
  socket.receive({ type: "update", revision: 1, text: { committed: "late", tentative: "" } });
  expect(socket.sent).toHaveLength(2);
  expect(onText).not.toHaveBeenCalled();
  await expect(stream.finish()).rejects.toThrow(action === "cancel" ? "cancelled" : "revoked");
});

it("fails on disconnect and times out stalled inference", async () => {
  vi.useFakeTimers();
  try {
    const first = connect();
    first.socket.close();
    await expect(first.stream.finish()).rejects.toThrow("connection closed");
    const second = connect();
    second.stream.feed(new Float32Array([0.1]));
    await vi.advanceTimersByTimeAsync(120_000);
    await expect(second.stream.finish()).rejects.toThrow("stopped responding");
    expect(second.socket.closed).toBe(true);
    const third = connect();
    third.stream.feed(new Float32Array([0.1]));
    const final = third.stream.finish();
    third.socket.receive({ type: "update", revision: 1, text: null });
    await vi.advanceTimersByTimeAsync(120_000);
    await expect(final).rejects.toThrow("stopped responding");
  } finally {
    vi.useRealTimers();
  }
});

it("keeps a backlog longer than five minutes instead of failing the recording", () => {
  const { socket, stream, onError } = connect(new Float32Array(16_000 * 6 * 60));
  stream.feed(new Float32Array([0.1]));
  expect(onError).not.toHaveBeenCalled();
  expect(socket.closed).toBe(false);
  expect(socket.sent).toHaveLength(2);
});

it("sends negotiated PCM16 in merged frames and accepts acknowledgements without text", async () => {
  const chunk = new Float32Array(1_600).fill(0.5);
  const { socket, stream, onText } = connect(chunk, undefined, {
    audioEncoding: "pcm16",
    partialText: false,
  });
  stream.feed(chunk);
  stream.feed(chunk.fill(-1));
  expect(socket.sent.map((frame) => (frame as Uint8Array).byteLength)).toEqual([3_200, 3_200]);
  stream.feed(new Float32Array(1_600).fill(1));
  expect(socket.sent).toHaveLength(2);
  socket.receive({ type: "update", revision: 1, text: null });
  const merged = new Int16Array((socket.sent[2] as Uint8Array).slice().buffer);
  expect(merged).toHaveLength(3_200);
  expect([merged[0], merged[1_600]]).toEqual([-32768, 32767]);
  socket.receive({ type: "update", revision: 2, text: null });
  socket.receive({ type: "update", revision: 3, text: null });
  const final = stream.finish();
  expect(socket.sent.at(-1)).toBe('{"type":"finish"}');
  socket.receive({ type: "finished", text: "hello" });
  await expect(final).resolves.toBe("hello");
  expect(onText).not.toHaveBeenCalled();
});

it("waits for a cold load past 120s, completes after ready, and expires at 300s", async () => {
  vi.useFakeTimers();
  try {
    const loaded = connect(new Float32Array([0.1]), undefined, {}, false);
    await vi.advanceTimersByTimeAsync(121_000);
    expect(loaded.onError).not.toHaveBeenCalled();
    expect(loaded.socket.closed).toBe(false);
    loaded.socket.receive({ type: "ready" });
    loaded.socket.receive({ type: "update", revision: 1, text: null });
    const final = loaded.stream.finish();
    loaded.socket.receive({ type: "finished", text: "hello" });
    await expect(final).resolves.toBe("hello");

    const neverReady = connect(undefined, undefined, {}, false);
    await vi.advanceTimersByTimeAsync(299_000);
    expect(neverReady.onError).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(neverReady.stream.finish()).rejects.toThrow("stopped responding");
    expect(neverReady.socket.closed).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});
