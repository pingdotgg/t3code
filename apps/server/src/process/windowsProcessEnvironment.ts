import * as NodeModule from "node:module";

import * as HostProcess from "@dume/shared/HostProcess";
import { windowsPowerShellPath } from "@dume/shared/windowsSystem";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import type * as ProcessRunner from "../processRunner.ts";

const QUERY_TIMEOUT = Duration.seconds(10);
const QUERY_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const KERNEL32 = "dume-peb-kernel32";
const NTDLL = "dume-peb-ntdll";
const PROCESS_QUERY_INFORMATION_VM_READ = 0x0410;
const PROCESS_BASIC_INFORMATION_BYTES = 48;
const PROCESS_PARAMETERS_BYTES = 0x3f8;
const MAX_ENV_BYTES = 0x400000;

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

export interface WindowsProcessEnvironment {
  readonly parentPid: number;
  /** The variable's value, or null when the process does not have it. */
  readonly value: string | null;
  /** The same for the second variable, when one was asked for. */
  readonly secondValue: string | null;
  readonly commandLine: string;
}

/** Lazily loads `ffi-rs` and opens kernel32/ntdll on first use; returns null if unavailable. */
export const NativeBinding = Context.Reference<typeof import("ffi-rs") | null>(
  "dume/process/windowsProcessEnvironment/NativeBinding",
  {
    defaultValue: () => {
      try {
        const loaded = requireForFfi("ffi-rs") as typeof import("ffi-rs");
        loaded.open({ library: KERNEL32, path: "kernel32.dll" });
        loaded.open({ library: NTDLL, path: "ntdll.dll" });
        return loaded;
      } catch {
        return null;
      }
    },
  },
);

/** Reads `pids` directly from each 64-bit process PEB via FFI; returns null if FFI cannot run. */
export const readNativeWindowsProcessEnvironments = (
  loaded: typeof import("ffi-rs"),
  pids: ReadonlyArray<number>,
  variable: string,
  secondVariable?: string,
): ReadonlyMap<number, WindowsProcessEnvironment> | null => {
  try {
    const { DataType, load } = loaded;
    const infoBuf = Buffer.alloc(PROCESS_BASIC_INFORMATION_BYTES);
    const retBuf = Buffer.alloc(4);
    const pebBuf = Buffer.alloc(8);
    const paramsBuf = Buffer.alloc(PROCESS_PARAMETERS_BYTES);
    const readOut = Buffer.alloc(8);
    const readValue = (entries: ReadonlyArray<string>, name: string): string | null => {
      const prefix = `${name.toLowerCase()}=`;
      for (const entry of entries) {
        if (entry.length === 0) break;
        if (
          entry.length >= prefix.length &&
          entry.slice(0, prefix.length).toLowerCase() === prefix
        ) {
          return entry.slice(prefix.length);
        }
      }
      return null;
    };

    const readInto = (handle: bigint, address: bigint, target: Buffer): boolean => {
      if (address === 0n || target.length === 0) return false;
      readOut.fill(0);
      const ok = load({
        library: KERNEL32,
        funcName: "ReadProcessMemory",
        retType: DataType.I32,
        paramsType: [
          DataType.BigInt,
          DataType.BigInt,
          DataType.U8Array,
          DataType.BigInt,
          DataType.U8Array,
        ],
        paramsValue: [handle, address, target, BigInt(target.length), readOut],
      }) as number;
      return ok !== 0 && readOut.readBigUInt64LE(0) === BigInt(target.length);
    };

    const processes = new Map<number, WindowsProcessEnvironment>();
    for (const pid of pids) {
      if (!Number.isInteger(pid) || pid <= 0 || processes.has(pid)) continue;
      const handle = load({
        library: KERNEL32,
        funcName: "OpenProcess",
        retType: DataType.BigInt,
        paramsType: [DataType.U32, DataType.I32, DataType.U32],
        paramsValue: [PROCESS_QUERY_INFORMATION_VM_READ, 0, pid],
      }) as bigint;
      if (handle === 0n || handle === -1n || handle === 0xffffffffffffffffn) continue;
      try {
        const status = load({
          library: NTDLL,
          funcName: "NtQueryInformationProcess",
          retType: DataType.I32,
          paramsType: [
            DataType.BigInt,
            DataType.I32,
            DataType.U8Array,
            DataType.U32,
            DataType.U8Array,
          ],
          paramsValue: [handle, 0, infoBuf, PROCESS_BASIC_INFORMATION_BYTES, retBuf],
        }) as number;
        if (status !== 0) continue;
        const pebAddress = infoBuf.readBigUInt64LE(8);
        const parentPid = Number(infoBuf.readBigUInt64LE(40));
        if (!Number.isSafeInteger(parentPid) || parentPid < 0) continue;
        if (pebAddress === 0n || !readInto(handle, pebAddress + 0x20n, pebBuf)) continue;
        const paramsAddress = pebBuf.readBigUInt64LE(0);
        if (paramsAddress === 0n || !readInto(handle, paramsAddress, paramsBuf)) continue;
        const cmdLength = paramsBuf.readUInt16LE(0x70);
        const cmdAddress = paramsBuf.readBigUInt64LE(0x78);
        const envAddress = paramsBuf.readBigUInt64LE(0x80);
        const envSizeBig = paramsBuf.readBigInt64LE(0x3f0);
        if (envSizeBig <= 0n || envSizeBig > BigInt(MAX_ENV_BYTES)) continue;
        const cmdBuf = cmdLength === 0 ? Buffer.alloc(0) : Buffer.allocUnsafe(cmdLength);
        if (cmdLength > 0 && !readInto(handle, cmdAddress, cmdBuf)) continue;
        const envBuf = Buffer.allocUnsafe(Number(envSizeBig));
        if (!readInto(handle, envAddress, envBuf)) continue;
        const entries = envBuf.toString("utf16le").split("\0");
        const value = readValue(entries, variable);
        processes.set(pid, {
          parentPid,
          value,
          secondValue:
            value === null || secondVariable === undefined
              ? null
              : readValue(entries, secondVariable),
          commandLine: cmdBuf.toString("utf16le"),
        });
      } finally {
        load({
          library: KERNEL32,
          funcName: "CloseHandle",
          retType: DataType.I32,
          paramsType: [DataType.BigInt],
          paramsValue: [handle],
        });
      }
    }
    return processes;
  } catch {
    return null;
  }
};

// Windows exposes no other process's environment through WMI or a CLI, so this reads it from the
// process's PEB, which is what Process Explorer does. x64 offsets; WOW64 processes still carry an
// x64 PEB. A process this user cannot open (another user's, protected) is left out.
const script = (variable: string, secondVariable = "") => `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class DumeProcessEnvironment {
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(int access, bool inherit, int pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")] static extern bool ReadProcessMemory(IntPtr handle, IntPtr address, byte[] buffer, IntPtr size, out IntPtr read);
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr handle, int infoClass, IntPtr[] info, int length, out int returned);
  static byte[] Read(IntPtr handle, IntPtr address, long size) {
    var buffer = new byte[size];
    IntPtr read;
    return ReadProcessMemory(handle, address, buffer, new IntPtr(size), out read) && read.ToInt64() == size ? buffer : null;
  }
  static string Field(string text) { return text.Replace('\\t', ' ').Replace('\\r', ' ').Replace('\\n', ' '); }
  static string Value(string[] entries, string name) {
    if (name == "") return null;
    foreach (var entry in entries) {
      if (entry.StartsWith(name + "=", StringComparison.OrdinalIgnoreCase)) return entry.Substring(name.Length + 1);
    }
    return null;
  }
  public static string Describe(int pid, string name, string secondName) {
    if (IntPtr.Size != 8) return null;
    var handle = OpenProcess(0x0410, false, pid);
    if (handle == IntPtr.Zero) return null;
    try {
      var info = new IntPtr[6];
      int returned;
      if (NtQueryInformationProcess(handle, 0, info, 48, out returned) != 0) return null;
      var peb = Read(handle, info[1] + 0x20, 8);
      if (peb == null) return null;
      var parameters = Read(handle, new IntPtr(BitConverter.ToInt64(peb, 0)), 0x3F8);
      if (parameters == null) return null;
      var commandLine = Read(handle, new IntPtr(BitConverter.ToInt64(parameters, 0x78)), BitConverter.ToUInt16(parameters, 0x70));
      var environmentSize = BitConverter.ToInt64(parameters, 0x3F0);
      if (commandLine == null || environmentSize <= 0 || environmentSize > 0x400000) return null;
      var environment = Read(handle, new IntPtr(BitConverter.ToInt64(parameters, 0x80)), environmentSize);
      if (environment == null) return null;
      var entries = Encoding.Unicode.GetString(environment).Split('\\0');
      var value = Value(entries, name);
      var second = value == null ? null : Value(entries, secondName);
      return pid + "\\t" + info[5].ToInt64() + "\\t" + (value == null ? "0\\t" : "1\\t" + Field(value)) + "\\t" + Field(Encoding.Unicode.GetString(commandLine)) + (second == null ? "" : "\\t" + Field(second));
    } finally {
      CloseHandle(handle);
    }
  }
}
'@
foreach ($id in ([Console]::In.ReadToEnd() -split ',')) {
  $row = [DumeProcessEnvironment]::Describe([int]$id, '${variable}', '${secondVariable}')
  if ($row) { Write-Output $row }
}
`;

const encodePowerShell = (source: string) => Buffer.from(source, "utf16le").toString("base64");

/** Reads `pid\tparent\thas\tvalue\tcommand line` rows, with the second value last when set. */
const parseWindowsProcessEnvironments = (
  raw: string,
): ReadonlyMap<number, WindowsProcessEnvironment> => {
  const processes = new Map<number, WindowsProcessEnvironment>();
  for (const line of raw.split(/\r?\n/g)) {
    const [pid, parentPid, has, value, commandLine, secondValue] = line.split("\t");
    if (!/^\d+$/.test(pid ?? "") || !/^\d+$/.test(parentPid ?? "")) continue;
    processes.set(Number(pid), {
      parentPid: Number(parentPid),
      value: has === "1" ? (value ?? "") : null,
      secondValue: secondValue ?? null,
      commandLine: commandLine ?? "",
    });
  }
  return processes;
};

/** Each readable process's parent, command line and variables, all from one read; null when PowerShell exits nonzero. */
export const queryWindowsProcessEnvironments = Effect.fn("windowsProcessEnvironment.query")(
  function* (
    processRunner: ProcessRunner.ProcessRunner["Service"],
    environment: NodeJS.ProcessEnv,
    pids: ReadonlyArray<number>,
    variable: string,
    secondVariable?: string,
  ) {
    if (pids.length === 0) return new Map<number, WindowsProcessEnvironment>();
    const platform = yield* HostProcess.Platform;
    const arch = yield* HostProcess.Architecture;
    if (platform === "win32" && (arch === "x64" || arch === "arm64")) {
      const binding = yield* NativeBinding;
      if (binding !== null) {
        const native = yield* Effect.sync(() =>
          readNativeWindowsProcessEnvironments(binding, pids, variable, secondVariable),
        );
        if (native !== null) return native;
      }
    }
    const result = yield* processRunner.run({
      command: windowsPowerShellPath(environment),
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        encodePowerShell(script(variable, secondVariable)),
      ],
      stdin: pids.join(","),
      timeout: QUERY_TIMEOUT,
      maxOutputBytes: QUERY_MAX_OUTPUT_BYTES,
    });
    return result.code !== null && result.code !== 0
      ? null
      : parseWindowsProcessEnvironments(result.stdout);
  },
);
