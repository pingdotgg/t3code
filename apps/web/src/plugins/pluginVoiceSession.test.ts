import { expect, it, vi } from "vite-plus/test";

import { connectVoiceSession } from "./pluginVoiceSession";

class MockSocket {
  readonly events = new EventTarget();
  binaryType: BinaryType = "blob";
  readonly readyState = 1;
  bufferedAmount = 0;
  send = vi.fn();
  close = vi.fn();

  addEventListener<K extends keyof WebSocketEventMap>(
    type: K,
    listener: (event: WebSocketEventMap[K]) => void,
  ) {
    this.events.addEventListener(type, listener as EventListener);
  }

  message(data: string | ArrayBuffer) {
    this.events.dispatchEvent(new MessageEvent("message", { data }));
  }
}

const callbacks = () => ({ state: vi.fn(), audio: vi.fn(), interrupt: vi.fn() });

it("authenticates the mock stream and exchanges audio after session setup", () => {
  const socket = new MockSocket();
  const open = vi.fn(() => socket);
  const handlers = callbacks();
  const session = connectVoiceSession("ephemeral_mock", handlers, open);
  const pcm = new ArrayBuffer(4);
  expect(open).toHaveBeenCalledWith(
    "wss://api.x.ai/v1/realtime",
    "xai-client-secret.ephemeral_mock",
  );
  expect(socket.binaryType).toBe("arraybuffer");
  session.sendAudio(pcm);
  socket.message(pcm);
  expect(socket.send).not.toHaveBeenCalled();
  expect(handlers.audio).not.toHaveBeenCalled();

  socket.events.dispatchEvent(new Event("open"));
  expect(JSON.parse(socket.send.mock.calls[0]?.[0])).toMatchObject({
    type: "session.update",
    session: {
      audio: { input: { transport: "binary" }, output: { transport: "binary" } },
      turn_detection: { type: "server_vad" },
    },
  });
  socket.message('{"type":"session.updated"}');
  expect(handlers.state).toHaveBeenLastCalledWith("listening");
  session.sendAudio(pcm);
  expect(socket.send).toHaveBeenLastCalledWith(pcm);
  socket.message(pcm);
  expect(handlers.audio).toHaveBeenCalledWith(pcm);
  socket.message('{"type":"input_audio_buffer.speech_started"}');
  expect(handlers.interrupt).toHaveBeenCalledOnce();

  session.close();
  session.close();
  session.sendAudio(pcm);
  socket.message(pcm);
  expect(socket.close).toHaveBeenCalledOnce();
  expect(socket.send).toHaveBeenCalledTimes(2);
  expect(handlers.audio).toHaveBeenCalledOnce();
  expect(handlers.state).toHaveBeenLastCalledWith("closed");
});

it("closes failed mock streams without forwarding service errors", () => {
  const socket = new MockSocket();
  const handlers = callbacks();
  connectVoiceSession("ephemeral_mock", handlers, () => socket);
  socket.message('{"type":"error","message":"private service error"}');
  expect(handlers.state).toHaveBeenCalledExactlyOnceWith("error");
  expect(socket.close).toHaveBeenCalledOnce();
});
