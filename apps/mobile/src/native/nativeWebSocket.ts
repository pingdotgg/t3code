import * as Socket from "effect/socket/Socket";
import { Platform } from "react-native";

import * as ReactNativeWebSocket from "./reactNativeWebSocket";

export const supportsHeaders: boolean = Platform.OS === "android" || Platform.OS === "ios";

export const layer = supportsHeaders
  ? ReactNativeWebSocket.layer
  : Socket.layerWebSocketConstructorGlobal;
