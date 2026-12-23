import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";

import { holdMessagesDuringLaunch } from "./launchWebSocket";

// React Native's WebSocket takes handshake headers as a third argument. The DOM type does not
// declare it, and Effect's global constructor rejects them.
const ReactNativeWebSocket = WebSocket as unknown as new (
  url: string,
  protocols: string | ReadonlyArray<string> | undefined,
  options: { readonly headers?: Readonly<Record<string, string>> },
) => Socket.WebSocketLike;

export const supportsHeaders = true;

export const layer = Layer.succeed(Socket.WebSocketConstructor, (url, options) =>
  holdMessagesDuringLaunch(
    options === undefined || typeof options === "string" || Array.isArray(options)
      ? new WebSocket(url, options)
      : new ReactNativeWebSocket(url, options.protocols, { headers: options.headers }),
  ),
);
