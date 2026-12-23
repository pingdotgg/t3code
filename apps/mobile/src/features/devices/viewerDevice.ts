import type { ViewerDevice } from "@t3tools/client-runtime/device/own-device";
import * as Device from "expo-device";
import { Platform } from "react-native";

// expo-device read these at startup, so describing the app's own device costs no call.
export const viewerDevice: ViewerDevice = {
  platform: Platform.OS,
  identity: () => ({ physical: Device.isDevice, names: [Device.modelName, Device.deviceName] }),
};
