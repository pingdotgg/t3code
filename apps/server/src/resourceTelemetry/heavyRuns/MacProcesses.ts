import * as NodeOS from "node:os";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import * as MacProcessEnvironment from "../../process/macProcessEnvironment.ts";
import type { HostMemory } from "./HeavyRunModel.ts";

const LIBRARY = "t3-macos-process-environment";
// sys/proc_info.h: `proc_pidinfo(PROC_PIDTBSDINFO)` fills a `proc_bsdinfo`.
const PROC_PIDTBSDINFO = 3;
const BSDINFO_BYTES = 136;
const BSDINFO_STATUS = 4;
const BSDINFO_PPID = 16;
const BSDINFO_START_SECONDS = 120;
const BSDINFO_START_MICROS = 128;
// sys/proc.h: a stopped process.
const SSTOP = 4;
// sys/resource.h: `rusage_info_v2`.
const RUSAGE_INFO_V2 = 2;
const RUSAGE_BYTES = 256;
const RUSAGE_FOOTPRINT = 72;
const MAX_PIDS = 16_384;

export interface ProcessInfo {
  readonly ppid: number;
  /** Epoch microseconds: with the pid it names one process, however pids are reused. */
  readonly startedAtMicros: number;
  readonly stopped: boolean;
}

/** In-process reads of this user's macOS processes; none of them starts a process. */
export interface MacProcessesShape {
  /** Undefined when the process list cannot be read. */
  readonly pids: () => ReadonlyArray<number> | undefined;
  /** Undefined for a process that ended or belongs to another user. */
  readonly info: (pid: number) => ProcessInfo | undefined;
  readonly launch: (
    pid: number,
    variable: string,
  ) => { readonly args: ReadonlyArray<string>; readonly value: string | undefined } | undefined;
  readonly footprintBytes: (pid: number) => number;
  readonly memory: () => HostMemory | undefined;
  /** False when the process is gone. */
  readonly signal: (pid: number, signal: "SIGSTOP" | "SIGCONT") => boolean;
}

const make = Effect.fn("makeMacProcesses")(function* () {
  const binding = yield* MacProcessEnvironment.NativeBinding;
  if (binding === null) return undefined;
  const { DataType, load } = binding;
  const pidBuffer = Buffer.alloc(4 * MAX_PIDS);
  const infoBuffer = Buffer.alloc(BSDINFO_BYTES);
  const usageBuffer = Buffer.alloc(RUSAGE_BYTES);
  const valueBuffer = Buffer.alloc(8);
  const sizeBuffer = Buffer.alloc(8);

  const readSysctl = (name: string) => {
    sizeBuffer.writeBigUInt64LE(4n);
    const result = load({
      library: LIBRARY,
      funcName: "sysctlbyname",
      retType: DataType.I32,
      paramsType: [
        DataType.String,
        DataType.U8Array,
        DataType.U8Array,
        DataType.BigInt,
        DataType.BigInt,
      ],
      paramsValue: [name, valueBuffer, sizeBuffer, 0n, 0n],
    });
    return result === 0 ? valueBuffer.readInt32LE(0) : undefined;
  };

  const shape: MacProcessesShape = {
    pids: () => {
      const count = load({
        library: LIBRARY,
        funcName: "proc_listallpids",
        retType: DataType.I32,
        paramsType: [DataType.U8Array, DataType.I32],
        paramsValue: [pidBuffer, pidBuffer.length],
      });
      if (count <= 0) return undefined;
      return Array.from({ length: Math.min(count, MAX_PIDS) }, (_, index) =>
        pidBuffer.readInt32LE(index * 4),
      );
    },
    info: (pid) => {
      const read = load({
        library: LIBRARY,
        funcName: "proc_pidinfo",
        retType: DataType.I32,
        paramsType: [DataType.I32, DataType.I32, DataType.U64, DataType.U8Array, DataType.I32],
        paramsValue: [pid, PROC_PIDTBSDINFO, 0, infoBuffer, BSDINFO_BYTES],
      });
      if (read !== BSDINFO_BYTES) return undefined;
      return {
        stopped: infoBuffer.readUInt32LE(BSDINFO_STATUS) === SSTOP,
        ppid: infoBuffer.readUInt32LE(BSDINFO_PPID),
        startedAtMicros:
          Number(infoBuffer.readBigUInt64LE(BSDINFO_START_SECONDS)) * 1_000_000 +
          Number(infoBuffer.readBigUInt64LE(BSDINFO_START_MICROS)),
      };
    },
    launch: MacProcessEnvironment.macProcessLaunchReader(binding),
    footprintBytes: (pid) => {
      const result = load({
        library: LIBRARY,
        funcName: "proc_pid_rusage",
        retType: DataType.I32,
        paramsType: [DataType.I32, DataType.I32, DataType.U8Array],
        paramsValue: [pid, RUSAGE_INFO_V2, usageBuffer],
      });
      return result === 0 ? Number(usageBuffer.readBigUInt64LE(RUSAGE_FOOTPRINT)) : 0;
    },
    memory: () => {
      // The kernel's own percentage of memory it can still hand out.
      const availablePercent = readSysctl("kern.memorystatus_level");
      const pressure = readSysctl("kern.memorystatus_vm_pressure_level");
      if (availablePercent === undefined || pressure === undefined) return undefined;
      const totalBytes = NodeOS.totalmem();
      return {
        totalBytes,
        availableBytes: (totalBytes * availablePercent) / 100,
        pressured: pressure > 1,
      };
    },
    signal: (pid, signal) => {
      try {
        process.kill(pid, signal);
        return true;
      } catch {
        return false;
      }
    },
  };
  return shape;
});

export const MacProcesses = Context.Reference<Effect.Effect<MacProcessesShape | undefined>>(
  "t3/resourceTelemetry/heavyRuns/MacProcesses",
  { defaultValue: make },
);
