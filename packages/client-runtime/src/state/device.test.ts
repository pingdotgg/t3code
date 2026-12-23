import { expect, it } from "vite-plus/test";

import { mayBeOwnDevice } from "./device.ts";

const phone = { platform: "android", id: "192.168.1.20:5555", physical: true } as const;
const emulator = {
  platform: "android",
  id: "emulator-5554",
  name: "Pixel_9",
  physical: false,
} as const;

it.each([
  ["the phone itself", "Pixel 7", { ...phone, name: "Google Pixel 7" }, true],
  ["a phone the host names by model alone", "Pixel 7", { ...phone, name: "Pixel 7" }, true],
  ["another phone", "Pixel 7", { ...phone, name: "Google Pixel 7 Pro" }, false],
  ["a phone the host stopped listing", "Pixel 7", { platform: "android", id: phone.id }, true],
  ["an emulator seen from a phone", "Pixel 7", emulator, false],
  [
    "an unlisted emulator seen from a phone",
    "Pixel 7",
    { platform: "android", id: emulator.id },
    false,
  ],
  ["an emulator seen from an emulator", "sdk_gphone64_x86_64", emulator, true],
  [
    "a phone seen from an emulator",
    "sdk_gphone64_x86_64",
    { ...phone, name: "Google Pixel 7" },
    false,
  ],
  ["a phone when Android withholds the model", "", { ...phone, name: "Google Pixel 7" }, true],
  ["an emulator when Android withholds the model", "", emulator, false],
  ["an iOS device when Android withholds the model", "", { platform: "ios", id: "sim" }, false],
  [
    "a phone seen from a client that is not on Android",
    null,
    { ...phone, name: "Google Pixel 7" },
    false,
  ],
] as const)(
  "tells whether a stream may mirror its own device: %s",
  (_, model, device, expected) => {
    expect(mayBeOwnDevice(() => model, device)).toBe(expected);
  },
);
