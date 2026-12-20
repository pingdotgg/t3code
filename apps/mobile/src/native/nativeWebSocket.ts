import * as Socket from "effect/socket/Socket";

export const supportsHeaders = false;

export const layer = Socket.layerWebSocketConstructorGlobal;
