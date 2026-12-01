const REALTIME_URL = "wss://api.x.ai/v1/realtime";
const pcm = { format: { type: "audio/pcm", rate: 24_000 }, transport: "binary" };

export type VoiceSessionState = "connecting" | "listening" | "closed" | "error";

type VoiceSocket = Pick<
  WebSocket,
  "binaryType" | "readyState" | "bufferedAmount" | "send" | "close"
> & {
  addEventListener<K extends keyof WebSocketEventMap>(
    type: K,
    listener: (event: WebSocketEventMap[K]) => void,
  ): void;
};

export function connectVoiceSession(
  token: string,
  callbacks: {
    state: (state: VoiceSessionState) => void;
    audio: (pcm: ArrayBuffer) => void;
    interrupt: () => void;
  },
  openSocket: (url: string, protocol: string) => VoiceSocket = (url, protocol) =>
    new WebSocket(url, protocol),
) {
  if (!/^[A-Za-z0-9._~-]{1,2048}$/.test(token)) throw new Error("Invalid ephemeral token");
  const socket = openSocket(REALTIME_URL, `xai-client-secret.${token}`);
  socket.binaryType = "arraybuffer";
  let ready = false;
  let closed = false;
  const timeout = setTimeout(() => finish("error"), 10_000);

  function finish(state: "closed" | "error") {
    if (closed) return;
    closed = true;
    clearTimeout(timeout);
    socket.close();
    callbacks.state(state);
  }

  socket.addEventListener("open", () => {
    if (closed) return;
    socket.send(
      JSON.stringify({
        type: "session.update",
        session: {
          voice: "eve",
          turn_detection: { type: "server_vad" },
          audio: { input: pcm, output: pcm },
        },
      }),
    );
  });
  socket.addEventListener("message", (event) => {
    if (closed) return;
    if (event.data instanceof ArrayBuffer) {
      if (
        ready &&
        event.data.byteLength > 0 &&
        event.data.byteLength <= 256 * 1024 &&
        event.data.byteLength % 2 === 0
      )
        callbacks.audio(event.data);
      return;
    }
    if (typeof event.data !== "string" || event.data.length > 256 * 1024) return;
    try {
      const message: unknown = JSON.parse(event.data);
      if (typeof message !== "object" || message === null || !("type" in message)) return;
      switch (message.type) {
        case "session.updated":
          clearTimeout(timeout);
          ready = true;
          callbacks.state("listening");
          break;
        case "input_audio_buffer.speech_started":
          callbacks.interrupt();
          break;
        case "error":
          finish("error");
          break;
      }
    } catch {
      finish("error");
    }
  });
  socket.addEventListener("error", () => finish("error"));
  socket.addEventListener("close", () => finish(ready ? "closed" : "error"));

  return {
    sendAudio(buffer: ArrayBuffer) {
      if (ready && !closed && socket.readyState === 1 && socket.bufferedAmount < 64 * 1024) {
        socket.send(buffer);
      }
    },
    close: () => finish("closed"),
  };
}
