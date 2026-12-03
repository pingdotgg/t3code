import * as Socket from "effect/socket/Socket";

export const supportsNativeBinaryWebSocket = false;

export const layer = Socket.layerWebSocketConstructorGlobal;
