// @effect-diagnostics nodeBuiltinImport:off -- Win32 job objects are reached through ffi-rs.
import * as NodeModule from "node:module";

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

const KERNEL32 = "t3-kernel32";
// AssignProcessToJobObject needs both rights on the process handle.
const PROCESS_SET_QUOTA = 0x0100;
const PROCESS_TERMINATE = 0x0001;

let ffi: typeof import("ffi-rs") | undefined;

const loadFfi = () => {
  if (ffi === undefined) {
    const loaded = requireForFfi("ffi-rs") as typeof import("ffi-rs");
    loaded.open({ library: KERNEL32, path: "kernel32.dll" });
    ffi = loaded;
  }
  return ffi;
};

/** Calls a kernel32 function that returns a HANDLE; 0n is failure. */
const handleCall = (
  funcName: string,
  paramsType: Array<"handle" | "u32">,
  paramsValue: unknown[],
) => {
  const { DataType, load } = loadFfi();
  return load({
    library: KERNEL32,
    funcName,
    retType: DataType.BigInt,
    paramsType: paramsType.map((type) => (type === "handle" ? DataType.BigInt : DataType.U32)),
    paramsValue,
  }) as bigint;
};

/** Calls a kernel32 function that returns a BOOL. */
const boolCall = (
  funcName: string,
  paramsType: Array<"handle" | "u32">,
  paramsValue: unknown[],
) => {
  const { DataType, load } = loadFfi();
  return (
    load({
      library: KERNEL32,
      funcName,
      retType: DataType.I32,
      paramsType: paramsType.map((type) => (type === "handle" ? DataType.BigInt : DataType.U32)),
      paramsValue,
    }) !== 0
  );
};

/**
 * Puts a running process in a new job object. What it starts joins the job and stays in it after
 * its parent exits, so ending the job also ends a `nohup … &` job that no tree kill reaches.
 * Returns that ending, or undefined when the process could not be put in a job.
 */
export function windowsKillJob(pid: number): (() => void) | undefined {
  try {
    const job = handleCall("CreateJobObjectW", ["handle", "handle"], [0n, 0n]);
    if (job === 0n) return undefined;
    const target = handleCall(
      "OpenProcess",
      ["u32", "u32", "u32"],
      [PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid],
    );
    const assigned =
      target !== 0n && boolCall("AssignProcessToJobObject", ["handle", "handle"], [job, target]);
    if (target !== 0n) boolCall("CloseHandle", ["handle"], [target]);
    if (!assigned) {
      boolCall("CloseHandle", ["handle"], [job]);
      return undefined;
    }
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      try {
        boolCall("TerminateJobObject", ["handle", "u32"], [job, 1]);
        boolCall("CloseHandle", ["handle"], [job]);
      } catch {}
    };
  } catch {
    return undefined;
  }
}
