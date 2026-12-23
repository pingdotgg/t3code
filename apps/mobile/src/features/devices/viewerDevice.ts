import type { ViewerDevice } from "@t3tools/client-runtime/device/own-device";
import * as Device from "expo-device";
import { Platform } from "react-native";

// expo-device read these at startup. A real iPhone and an Android emulator are never listed as
// themselves, and a real iPhone's model is also the name of a simulator.
export const viewerDevice: ViewerDevice = {
  platform: Platform.OS,
  names: () =>
    Device.isDevice === (Platform.OS === "android") ? [Device.modelName, Device.deviceName] : [],
};
