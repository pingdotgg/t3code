import { describe, expect, it } from "@effect/vitest";

import {
  allowsBluetoothMicrophone,
  isBluetoothMicrophoneInput,
  microphoneOrder,
  preferBuiltInOverBluetooth,
  preferredMicrophoneInput,
  rememberMicrophones,
} from "./microphonePriority.ts";

describe("microphonePriority", () => {
  it("builds default orders for iOS (with CarPlay) and Android (without CarPlay)", () => {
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
  });

  it("remembers wired and Bluetooth microphones above their generic fallback row", () => {
    const initial = microphoneOrder([], "ios");
    const updated = rememberMicrophones(initial, [
      { uid: "bt-1", name: "AirPods Pro", type: "BluetoothHFP" },
      { uid: "builtin", name: "iPhone Microphone", type: "MicrophoneBuiltIn" },
    ]);
    expect(updated).toEqual([
      { kind: "wired" },
      { kind: "builtIn" },
      { kind: "bluetooth", uid: "bt-1", name: "AirPods Pro" },
      { kind: "bluetooth" },
      { kind: "carPlay" },
    ]);
  });

  it("picks the highest priority connected microphone", () => {
    const order = microphoneOrder(
      [{ kind: "builtIn" }, { kind: "bluetooth", uid: "bt-1", name: "AirPods Pro" }],
      "ios",
    );
    const chosen = preferredMicrophoneInput(
      [
        { uid: "bt-1", name: "AirPods Pro", type: "BluetoothHFP" },
        { uid: "builtin", name: "iPhone Microphone", type: "MicrophoneBuiltIn" },
      ],
      order,
    );
    expect(chosen?.uid).toBe("builtin");
  });

  it("detects Bluetooth inputs, Bluetooth priority, and moves built-in ahead of Bluetooth", () => {
    expect(isBluetoothMicrophoneInput({ type: "BluetoothHFP" })).toBe(true);
    expect(isBluetoothMicrophoneInput({ type: "MicrophoneBuiltIn" })).toBe(false);

    expect(allowsBluetoothMicrophone(microphoneOrder([], "ios"))).toBe(false);
    const customBtFirst = [
      { kind: "wired" as const },
      { kind: "bluetooth" as const, uid: "bt-1", name: "C30" },
      { kind: "bluetooth" as const },
      { kind: "builtIn" as const },
    ];
    expect(allowsBluetoothMicrophone(customBtFirst)).toBe(true);
    expect(preferBuiltInOverBluetooth(customBtFirst)).toEqual([
      { kind: "wired" },
      { kind: "builtIn" },
      { kind: "bluetooth", uid: "bt-1", name: "C30" },
      { kind: "bluetooth" },
    ]);
  });
});
