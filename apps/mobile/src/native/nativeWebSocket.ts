import * as Socket from "effect/socket/Socket";

export const layer = Socket.layerWebSocketConstructorGlobal;

// Platform-specific modules (`nativeWebSocket.ios.ts`, `nativeWebSocket.android.ts`) enable this
// only where the socket sends upgrade headers and exposes refused-upgrade HTTP status codes.
export const supportsUpgradeHeaders = false;
