import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";
import { requireOptionalNativeModule } from "expo";

import { holdSocketForLaunch } from "../lib/launchPaintGate";

// Android uses React Native's own WebSocket, which ignores a close before the socket opens and still
// opens it. Only this module can cancel one, so an app built without it sends no headers.
const native = requireOptionalNativeModule<{ cancelConnecting(socketId: number): void }>(
  "T3WebSocket",
);

export const supportsHeaders = native !== null;

type ReactNativeWebSocket = Socket.WebSocketLike & {
  readonly _socketId: number;
  dispatchEvent(event: { readonly type: string }): boolean;
};
type ReactNativeWebSocketCtor = new (
  url: string,
  protocols?: string | ReadonlyArray<string> | null,
  options?: { readonly headers?: Readonly<Record<string, string>> },
) => ReactNativeWebSocket;

function layerFromModule(module: NonNullable<typeof native>) {
  return Layer.succeed(Socket.WebSocketConstructor, (url, options) => {
    const Ctor = globalThis.WebSocket as unknown as ReactNativeWebSocketCtor;
    const { protocols, headers } =
      options === undefined || typeof options === "string" || Array.isArray(options)
        ? { protocols: options, headers: undefined }
        : options;
    const socket = new Ctor(url, protocols, headers === undefined ? undefined : { headers });
    const close = socket.close.bind(socket);
    socket.close = (code, reason) => {
      if (socket.readyState === 0) module.cancelConnecting(socket._socketId);
      close(code, reason);
    };
    holdSocketForLaunch(socket);
    return socket;
  });
}

export const layer: Layer.Layer<Socket.WebSocketConstructor> =
  native === null ? Socket.layerWebSocketConstructorGlobal : layerFromModule(native);
