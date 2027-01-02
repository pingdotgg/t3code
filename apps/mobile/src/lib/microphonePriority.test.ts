import { describe, expect, it } from "vite-plus/test";

import {
  allowsBluetoothMicrophone,
  isBluetoothMicrophoneInput,
  type MicrophoneEntry,
  microphoneOrder,
  preferBuiltInOverBluetooth,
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
      iPhone,
    );
  });

  it("defaults to built-in ahead of Bluetooth on both platforms and preserves saved orders", () => {
    expect(microphoneOrder([], "ios")).toEqual([
      { kind: "wired" },
      { kind: "builtIn" },
      { kind: "bluetooth" },
      { kind: "carPlay" },
    ]);
    expect(microphoneOrder([], "android")).toEqual([
      { kind: "wired" },
      { kind: "builtIn" },
      { kind: "bluetooth" },
    ]);
    const saved = microphoneOrder([{ kind: "bluetooth" }, { kind: "builtIn" }], "android");
    expect(saved).toEqual([{ kind: "wired" }, { kind: "bluetooth" }, { kind: "builtIn" }]);
  });

  it("detects Bluetooth inputs, Bluetooth priority, and switches built-in ahead of Bluetooth", () => {
    expect(isBluetoothMicrophoneInput(airPods)).toBe(true);
    expect(isBluetoothMicrophoneInput({ type: "BluetoothSCO" })).toBe(true);
    expect(isBluetoothMicrophoneInput(iPhone)).toBe(false);
    expect(isBluetoothMicrophoneInput(usb)).toBe(false);

    expect(allowsBluetoothMicrophone(microphoneOrder([], "ios"))).toBe(false);
    const customBtFirst: MicrophoneEntry[] = [
      { kind: "wired" },
      { kind: "bluetooth", uid: "c30", name: "C30" },
      { kind: "bluetooth" },
      { kind: "builtIn" },
    ];
    expect(allowsBluetoothMicrophone(customBtFirst)).toBe(true);
    expect(preferBuiltInOverBluetooth(customBtFirst)).toEqual([
      { kind: "wired" },
      { kind: "builtIn" },
      { kind: "bluetooth", uid: "c30", name: "C30" },
      { kind: "bluetooth" },
    ]);
    const alreadyBuiltIn = microphoneOrder([], "android");
    expect(preferBuiltInOverBluetooth(alreadyBuiltIn)).toBe(alreadyBuiltIn);
  });
});
