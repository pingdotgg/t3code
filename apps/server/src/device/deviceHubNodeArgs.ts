import { rawAsset } from "../rawAsset.ts";

// expo-device-hub detaches emulators without hiding their Windows console. Closing that
// console terminates the emulator; keep the workaround scoped to the hub process.
const WINDOWS_EMULATOR_PRELOAD = rawAsset("device/windowsEmulator.raw.mjs");

export const deviceHubNodeArgs = (entryPath: string, platform: NodeJS.Platform): string[] =>
  platform === "win32"
    ? [
        "--import",
        `data:text/javascript,${encodeURIComponent(WINDOWS_EMULATOR_PRELOAD)}`,
        entryPath,
      ]
    : [entryPath];
