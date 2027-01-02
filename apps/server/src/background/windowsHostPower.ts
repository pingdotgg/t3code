import * as NodeModule from "node:module";

import type { BackgroundBooleanState } from "@t3tools/contracts/background";
import * as Context from "effect/Context";

const KERNEL32 = "t3-host-power-kernel32";
const WTSAPI32 = "t3-host-power-wtsapi32";
const WTS_CURRENT_SESSION = 0xffffffff;
const WTS_SESSION_INFO_EX = 25;
const SESSION_LOCKED = 0;
const SESSION_UNLOCKED = 1;

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

/** Lazily loads `ffi-rs` and opens the libraries on first use; returns null if unavailable. */
export const NativeBinding = Context.Reference<typeof import("ffi-rs") | null>(
  "t3/background/windowsHostPower/NativeBinding",
  {
    defaultValue: () => {
      try {
        const loaded = requireForFfi("ffi-rs") as typeof import("ffi-rs");
        loaded.open({ library: KERNEL32, path: "kernel32.dll" });
        loaded.open({ library: WTSAPI32, path: "wtsapi32.dll" });
        return loaded;
      } catch {
        return null;
      }
    },
  },
);

type Binding = typeof import("ffi-rs") | null;

/** One byte of SYSTEM_POWER_STATUS, or undefined when the call fails. */
const readPowerByte = (binding: Binding, offset: number): number | undefined => {
  if (binding === null) return undefined;
  try {
    const status = Buffer.alloc(12);
    const ok = binding.load({
      library: KERNEL32,
      funcName: "GetSystemPowerStatus",
      retType: binding.DataType.I32,
      paramsType: [binding.DataType.U8Array],
      paramsValue: [status],
    });
    return ok === 0 ? undefined : status[offset];
  } catch {
    return undefined;
  }
};

export const readOnBattery = (binding: Binding): BackgroundBooleanState => {
  const acLineStatus = readPowerByte(binding, 0);
  return acLineStatus === 0 ? "true" : acLineStatus === 1 ? "false" : "unknown";
};

export const readBatterySaver = (binding: Binding): BackgroundBooleanState => {
  const systemStatusFlag = readPowerByte(binding, 3);
  return systemStatusFlag === 1 ? "true" : systemStatusFlag === 0 ? "false" : "unknown";
};

export const readLocked = (binding: Binding): BackgroundBooleanState => {
  if (binding === null) return "unknown";
  const { DataType, load } = binding;
  try {
    const pointer = Buffer.alloc(8);
    const ok = load({
      library: WTSAPI32,
      funcName: "WTSQuerySessionInformationW",
      retType: DataType.I32,
      paramsType: [DataType.I64, DataType.U32, DataType.I32, DataType.U8Array, DataType.U8Array],
      paramsValue: [0, WTS_CURRENT_SESSION, WTS_SESSION_INFO_EX, pointer, Buffer.alloc(4)],
    });
    if (ok === 0) return "unknown";
    // User-space addresses stay below 2^47, so a number holds them exactly.
    const address = Number(pointer.readBigUInt64LE());
    // WTSINFOEXW: Level, padding, SessionId, SessionState, SessionFlags.
    const info = Buffer.alloc(20);
    load({
      library: KERNEL32,
      funcName: "RtlMoveMemory",
      retType: DataType.Void,
      paramsType: [DataType.U8Array, DataType.I64, DataType.I64],
      paramsValue: [info, address, info.length],
    });
    load({
      library: WTSAPI32,
      funcName: "WTSFreeMemory",
      retType: DataType.Void,
      paramsType: [DataType.I64],
      paramsValue: [address],
    });
    const flags = info.readInt32LE(16);
    return flags === SESSION_LOCKED ? "true" : flags === SESSION_UNLOCKED ? "false" : "unknown";
  } catch {
    return "unknown";
  }
};
