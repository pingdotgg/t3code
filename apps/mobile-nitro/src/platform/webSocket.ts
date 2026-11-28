import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";
import { WebSocket as NitroWebSocket } from "react-nitro-networking";

import { makeConstructor } from "./webSocketConnection.ts";

export const layer: Layer.Layer<Socket.WebSocketConstructor> = Layer.succeed(
  Socket.WebSocketConstructor,
  makeConstructor((url) => new NitroWebSocket(url)),
);
