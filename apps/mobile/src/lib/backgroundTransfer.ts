import { requireNativeModule } from "expo";
import { Platform } from "react-native";

/**
 * Android cuts the app's network seconds after it leaves the screen. From Android 14 a
 * user-initiated job keeps it, with a notification, until the returned function ends it.
 * Call this before the first network wait: Android only accepts the job while the app is on screen.
 * iOS needs no such hold: its video saves download in a background session instead.
 */
export async function beginBackgroundTransfer(title: string): Promise<() => void> {
  if (Platform.OS !== "android") return () => {};
  try {
    const transfers = requireNativeModule<{
      begin(title: string): Promise<number>;
      end(id: number): Promise<void>;
    }>("T3BackgroundTransfer");
    const id = await transfers.begin(title);
    return id === 0 ? () => {} : () => void transfers.end(id).catch(() => {});
  } catch (error) {
    // The transfer still works while the app stays on screen.
    console.warn("[background-transfer] could not keep the network for a transfer", error);
    return () => {};
  }
}
