import { windowsPowerShellPath } from "@t3tools/shared/windowsSystem";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import type * as ProcessRunner from "../processRunner.ts";

const QUERY_TIMEOUT = Duration.seconds(10);
const QUERY_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

export interface WindowsProcessEnvironment {
  readonly parentPid: number;
  /** The variable's value, or null when the process does not have it. */
  readonly value: string | null;
  readonly commandLine: string;
}

// Windows exposes no other process's environment through WMI or a CLI, so this reads it from the
// process's PEB, which is what Process Explorer does. x64 offsets; WOW64 processes still carry an
// x64 PEB. A process this user cannot open (another user's, protected) is left out.
const script = (variable: string) => `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class T3ProcessEnvironment {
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
  public static string Describe(int pid, string name) {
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
      string value = null;
      foreach (var entry in Encoding.Unicode.GetString(environment).Split('\\0')) {
        if (entry.StartsWith(name + "=", StringComparison.OrdinalIgnoreCase)) { value = entry.Substring(name.Length + 1); break; }
      }
      return pid + "\\t" + info[5].ToInt64() + "\\t" + (value == null ? "0\\t" : "1\\t" + Field(value)) + "\\t" + Field(Encoding.Unicode.GetString(commandLine));
    } finally {
      CloseHandle(handle);
    }
  }
}
'@
foreach ($id in ([Console]::In.ReadToEnd() -split ',')) {
  $row = [T3ProcessEnvironment]::Describe([int]$id, '${variable}')
  if ($row) { Write-Output $row }
}
`;

const encodePowerShell = (source: string) => Buffer.from(source, "utf16le").toString("base64");

/** Reads `pid\tparent\thas\tvalue\tcommand line` rows. */
const parseWindowsProcessEnvironments = (
  raw: string,
): ReadonlyMap<number, WindowsProcessEnvironment> => {
  const processes = new Map<number, WindowsProcessEnvironment>();
  for (const line of raw.split(/\r?\n/g)) {
    const [pid, parentPid, has, value, ...commandLine] = line.split("\t");
    if (!/^\d+$/.test(pid ?? "") || !/^\d+$/.test(parentPid ?? "")) continue;
    processes.set(Number(pid), {
      parentPid: Number(parentPid),
      value: has === "1" ? (value ?? "") : null,
      commandLine: commandLine.join("\t"),
    });
  }
  return processes;
};

/** Each readable process's parent, command line and value of `variable`; null when PowerShell exits nonzero. */
export const queryWindowsProcessEnvironments = Effect.fn("windowsProcessEnvironment.query")(
  function* (
    processRunner: ProcessRunner.ProcessRunner["Service"],
    environment: NodeJS.ProcessEnv,
    pids: ReadonlyArray<number>,
    variable: string,
  ) {
    const result = yield* processRunner.run({
      command: windowsPowerShellPath(environment),
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        encodePowerShell(script(variable)),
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
