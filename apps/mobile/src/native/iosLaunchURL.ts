import { requireOptionalNativeModule } from "expo";

interface IosLaunchURLControls {
  consumeLaunchURL?(url: string): Promise<boolean>;
}

/**
 * Marks the URL iOS launched the app with as handled for the rest of the process. False when an
 * earlier JS instance already handled it; true on binaries without `consumeLaunchURL`.
 */
export async function consumeIosLaunchURL(url: string): Promise<boolean> {
  const native = requireOptionalNativeModule<IosLaunchURLControls>("T3NativeControls");
  return (await native?.consumeLaunchURL?.(url)) ?? true;
}
