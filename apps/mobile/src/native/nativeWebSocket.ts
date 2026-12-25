import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";

const NativeSocket = globalThis.WebSocket as unknown as new (...args: Array<unknown>) => WebSocket;

export const layer = Layer.succeed(Socket.WebSocketConstructor, (url, options) =>
  typeof options === "object" && "headers" in options
    ? new NativeSocket(url, undefined, { headers: options.headers })
    : new NativeSocket(url, options),
);
