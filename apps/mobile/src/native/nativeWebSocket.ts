import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";
import { requireOptionalNativeModule } from "expo";

import { rememberEarlySocket } from "./nativeBootstrap";
import { Connection, type NativeModule, Sockets } from "./nativeWebSocket.ios";

// Android uses React Native's own WebSocket, which ignores a close before the socket opens and still
// opens it. Only this module can cancel one, so an app built without it sends no headers.
const native = requireOptionalNativeModule<
  NativeModule & {
    cancelConnecting(socketId: number): void;
    adoptEarlySocket?(url: string, authorization: string): number | null;
  }
>("T3WebSocket");

export const supportsHeaders = native !== null;

type ReactNativeWebSocket = Socket.WebSocketLike & { readonly _socketId: number };
type ReactNativeWebSocketCtor = new (
  url: string,
  protocols?: string | ReadonlyArray<string> | null,
  options?: { readonly headers?: Readonly<Record<string, string>> },
) => ReactNativeWebSocket;

function layerFromModule(module: NonNullable<typeof native>) {
  const makeConstructor =
    (sockets: Sockets): Socket.WebSocketConstructor["Service"] =>
    (url, options) => {
      const Ctor = globalThis.WebSocket as unknown as ReactNativeWebSocketCtor;
      const { protocols, headers } =
        options === undefined || typeof options === "string" || Array.isArray(options)
          ? { protocols: options, headers: undefined }
          : options;
      const authorization = headers?.authorization;
      if (authorization !== undefined && protocols === undefined) {
        const id = module.adoptEarlySocket?.(url, authorization) ?? undefined;
        if (id !== undefined) {
          return new Connection(sockets, url, undefined, undefined, id);
        }
      }
      const socket = new Ctor(url, protocols, headers === undefined ? undefined : { headers });
      const close = socket.close.bind(socket);
      socket.close = (code, reason) => {
        if (socket.readyState === 0) module.cancelConnecting(socket._socketId);
        close(code, reason);
      };
      rememberEarlySocket(module, socket, url, headers);
      return socket;
    };
  return Layer.effect(
    Socket.WebSocketConstructor,
    Effect.map(
      Effect.acquireRelease(
        Effect.sync(() => new Sockets(module)),
        (sockets) => Effect.sync(() => sockets.dispose()),
      ),
      makeConstructor,
    ),
  );
}

export const layer: Layer.Layer<Socket.WebSocketConstructor> =
  native === null ? Socket.layerWebSocketConstructorGlobal : layerFromModule(native);
