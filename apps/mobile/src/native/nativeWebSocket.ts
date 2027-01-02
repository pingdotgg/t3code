import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";
import { requireOptionalNativeModule } from "expo";

import { holdSocketForLaunch } from "../lib/launchPaintGate";
import { layerFromModule, type NativeModule } from "./nativeWebSocketClient";

/** Android builds before the full module: it only cancels a socket of React Native's that is still connecting. */
interface LegacyAndroidModule {
  readonly connect?: undefined;
  cancelConnecting(socketId: number): void;
}

type ReactNativeWebSocket = Socket.WebSocketLike & {
  readonly _socketId: number;
  dispatchEvent(event: { readonly type: string }): boolean;
};
type ReactNativeWebSocketCtor = new (
  url: string,
  protocols?: string | ReadonlyArray<string> | null,
  options?: { readonly headers?: Readonly<Record<string, string>> },
) => ReactNativeWebSocket;

function layerFromLegacyAndroidModule(native: LegacyAndroidModule) {
  return Layer.succeed(Socket.WebSocketConstructor, (url, options) => {
    const Ctor = globalThis.WebSocket as unknown as ReactNativeWebSocketCtor;
    const { protocols, headers } =
      options === undefined || typeof options === "string" || Array.isArray(options)
        ? { protocols: options, headers: undefined }
        : options;
    const socket = new Ctor(url, protocols, headers === undefined ? undefined : { headers });
    const close = socket.close.bind(socket);
    // React Native ignores a close before the socket opens, and still opens it.
    socket.close = (code, reason) => {
      if (socket.readyState === 0) native.cancelConnecting(socket._socketId);
      close(code, reason);
    };
    holdSocketForLaunch(socket);
    return socket;
  });
}

const native = requireOptionalNativeModule<NativeModule | LegacyAndroidModule>("T3WebSocket");

export const supportsHeaders =
  native !== null && (native.connect === undefined || native.connectWithHeaders !== undefined);

// A dev client built before this module shipped still has React Native's own socket.
export const layer: Layer.Layer<Socket.WebSocketConstructor> =
  native === null
    ? Socket.layerWebSocketConstructorGlobal
    : native.connect === undefined
      ? layerFromLegacyAndroidModule(native)
      : layerFromModule(native);
