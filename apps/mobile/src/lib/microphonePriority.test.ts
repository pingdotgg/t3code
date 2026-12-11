import { describe, expect, it } from "vite-plus/test";

import {
  type MicrophoneEntry,
  microphoneOrder,
  preferredMicrophoneInput,
} from "./microphonePriority";

const iPhone = { uid: "Built-In Microphone", name: "iPhone Microphone", type: "MicrophoneBuiltIn" };
const airPods = { uid: "airpods", name: "Julius’s AirPods Pro", type: "BluetoothHFP" };
const bose = { uid: "bose", name: "Julius’s Bose QC", type: "BluetoothHFP" };
const civic = { uid: "civic", name: "Honda Civic", type: "BluetoothHFP" };
const carPlay = { uid: "carplay", name: "CarPlay", type: "CarAudio" };
const usb = { uid: "usb", name: "Shure MV7", type: "USBAudio" };

describe("preferredMicrophoneInput", () => {
  const order: MicrophoneEntry[] = [
    { kind: "builtIn" },
    { kind: "bluetooth", uid: "bose", name: bose.name },
    { kind: "wired" },
    { kind: "bluetooth" },
    { kind: "bluetooth", uid: "airpods", name: airPods.name },
    { kind: "carPlay" },
  ];

  it("ranks unlisted devices of a kind at that kind, ahead of a device listed below it", () => {
    expect(preferredMicrophoneInput([airPods, civic], order)).toBe(civic);
    expect(preferredMicrophoneInput([airPods, bose], order)).toBe(bose);
    expect(preferredMicrophoneInput([airPods, usb], order)).toBe(usb);
    expect(preferredMicrophoneInput([airPods, carPlay], order)).toBe(airPods);
    expect(preferredMicrophoneInput([airPods, iPhone], order)).toBe(iPhone);
    const headset = { uid: "android:7:headset", name: "Headset", type: "BluetoothSCO" };
    expect(preferredMicrophoneInput([headset, iPhone], microphoneOrder([], "android"))).toBe(
      headset,
    );
  });
});
