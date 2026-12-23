import * as Device from "expo-device";

export function ownAndroidModel(): string | null {
  return Device.modelName ?? "";
}
