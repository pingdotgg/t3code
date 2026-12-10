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

const call = (funcName: string, params: ReadonlyArray<bigint | number>, returnsHandle: boolean) => {
  const { DataType, load } = loadFfi();
  return load({
    library: KERNEL32,
    funcName,
    retType: returnsHandle ? DataType.BigInt : DataType.I32,
    paramsType: params.map((value) => (typeof value === "bigint" ? DataType.BigInt : DataType.U32)),
    paramsValue: [...params],
  }) as bigint | number;
};

/**
 * Puts a running process in a new job object. What it starts joins the job and stays in it
 * after its launching shell exits, so ending the job also ends background work no tree kill
 * reaches. Returns that ending, or undefined when the process could not be put in a job.
 */
export function windowsKillJob(pid: number): (() => void) | undefined {
  try {
    const job = call("CreateJobObjectW", [0n, 0n], true) as bigint;
    if (job === 0n) return undefined;
    const target = call("OpenProcess", [PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid], true);
    const assigned = target !== 0n && call("AssignProcessToJobObject", [job, target], false) !== 0;
    if (target !== 0n) call("CloseHandle", [target], false);
    if (!assigned) {
      call("CloseHandle", [job], false);
      return undefined;
    }
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      try {
        call("TerminateJobObject", [job, 1], false);
        call("CloseHandle", [job], false);
      } catch {}
    };
  } catch {
    return undefined;
  }
}
