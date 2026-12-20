import * as Socket from "effect/socket/Socket";
import { Platform } from "react-native";

import * as ReactNativeWebSocket from "./reactNativeWebSocket";

// React Native's Android WebSocket sends the headers of its third argument on the upgrade.
export const supportsHeaders = Platform.OS === "android";

export const layer = supportsHeaders
  ? ReactNativeWebSocket.layer
  : Socket.layerWebSocketConstructorGlobal;
