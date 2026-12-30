import type { OpenTandemCallSocket } from "@t3tools/client-runtime/tandem-call-connection";
import { WebSocket } from "ws";

/** Held by the main process, so no page ever has the token. */
export const openTandemCallSocket: OpenTandemCallSocket = ({ endpoint, token }, on) => {
  const socket = new WebSocket(endpoint, {
    headers: { authorization: `Bearer ${token}` },
    handshakeTimeout: 15_000,
    perMessageDeflate: false,
  });
  socket.on("open", on.opened);
  socket.on("message", (data, isBinary) => {
    if (!isBinary) on.text(data.toString());
  });
  socket.on("pong", on.pong);
  // `close` follows, and is all the call needs to know.
  socket.on("error", () => {});
  socket.on("close", on.closed);
  return {
    send: (data) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(data);
    },
    ping: () => {
      if (socket.readyState === WebSocket.OPEN) socket.ping();
    },
    close: () => socket.close(1000),
  };
};
