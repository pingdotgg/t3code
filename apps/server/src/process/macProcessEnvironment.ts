import * as NodeModule from "node:module";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

const LIB_SYSTEM = "t3-macos-process-environment";
// sys/sysctl.h
const CTL_KERN = 1;
const KERN_PROCARGS2 = 49;
/** macOS `ARG_MAX`, the most a process's arguments and environment can take. */
const ARG_MAX_BYTES = 1024 * 1024;

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

/** Lazily loads `ffi-rs` and opens libSystem on first use; returns null if unavailable. */
export const NativeBinding = Context.Reference<Pick<
  typeof import("ffi-rs"),
  "DataType" | "load"
> | null>("t3/process/macProcessEnvironment/NativeBinding", {
  defaultValue: () => {
    try {
      const loaded = requireForFfi("ffi-rs") as typeof import("ffi-rs");
      loaded.open({ library: LIB_SYSTEM, path: "/usr/lib/libSystem.B.dylib" });
      return loaded;
    } catch {
      return null;
    }
  },
});

type Binding = NonNullable<(typeof NativeBinding)["Service"]>;

/** Reads each process's `KERN_PROCARGS2` buffer; processes that cannot be read are left out. */
function readProcessArguments<A>(
  { DataType, load }: Binding,
  pids: ReadonlyArray<number>,
  decode: (output: Buffer, length: number) => A,
) {
  const processes = new Map<number, A>();
  try {
    const output = Buffer.allocUnsafe(ARG_MAX_BYTES);
    const size = Buffer.alloc(8);
    const mib = Buffer.alloc(12);
    mib.writeInt32LE(CTL_KERN, 0);
    mib.writeInt32LE(KERN_PROCARGS2, 4);
    for (const pid of pids) {
      mib.writeInt32LE(pid, 8);
      size.writeBigUInt64LE(BigInt(output.byteLength));
      const result = load({
        library: LIB_SYSTEM,
        funcName: "sysctl",
        retType: DataType.I32,
        paramsType: [
          DataType.U8Array,
          DataType.U32,
          DataType.U8Array,
          DataType.U8Array,
          DataType.BigInt,
          DataType.BigInt,
        ],
        paramsValue: [mib, 3, output, size, 0n, 0n],
      });
      if (result === 0) processes.set(pid, decode(output, Number(size.readBigUInt64LE())));
    }
  } catch {
    // Processes read before the failure are kept.
  }
  return processes;
}

/** Reads each process's session with `getsid`; processes that cannot be read are left out. */
function readSessions({ DataType, load }: Binding, pids: ReadonlyArray<number>) {
  const sessions = new Map<number, number>();
  try {
    for (const pid of pids) {
      const session = load({
        library: LIB_SYSTEM,
        funcName: "getsid",
        retType: DataType.I32,
        paramsType: [DataType.I32],
        paramsValue: [pid],
      });
      if (session > 0) sessions.set(pid, session);
    }
  } catch {
    // Sessions read before the failure are kept.
  }
  return sessions;
}

/** The session each process is in, which macOS `ps` prints as 0. */
export const readMacProcessSessions = Effect.fn("process.readMacProcessSessions")(function* (
  pids: ReadonlyArray<number>,
) {
  const binding = pids.length === 0 ? null : yield* NativeBinding;
  return binding === null ? new Map<number, number>() : readSessions(binding, pids);
});

/**
 * Each process's NUL-separated arguments and launch environment, as `ps -E` reads them. Setting
 * Node's `process.title` pads the arguments with NULs, where `ps` stops before the environment.
 * Processes that cannot be read are left out.
 */
export const readMacProcessArguments = Effect.fn("process.readMacProcessArguments")(function* (
  pids: ReadonlyArray<number>,
) {
  const binding = yield* NativeBinding;
  if (binding === null || pids.length === 0) return new Map<number, string>();
  // The buffer starts with the 32-bit argument count.
  return readProcessArguments(binding, pids, (output, length) =>
    output.toString("utf8", 4, length),
  );
});

/**
 * The executable path and one launch-environment variable of a `KERN_PROCARGS2` buffer. The
 * argument count separates the arguments from the environment, so an argument spelled like the
 * variable is not taken for it.
 */
export function parseMacProcessLaunch(output: Buffer, length: number, variable: string) {
  const argumentCount = output.readInt32LE(0);
  const fields = output.toString("utf8", 4, length).split("\0");
  // NULs pad the executable path up to the first argument.
  let firstArgument = 1;
  while (fields[firstArgument] === "") firstArgument++;
  const prefix = `${variable}=`;
  const entry =
    argumentCount < 0
      ? undefined
      : fields.slice(firstArgument + argumentCount).find((field) => field.startsWith(prefix));
  return { executable: fields[0] ?? "", value: entry?.slice(prefix.length) };
}

/** What each process was launched as; SIP hides the environment of Apple's own executables. */
export const readMacProcessLaunches = Effect.fn("process.readMacProcessLaunches")(function* (
  pids: ReadonlyArray<number>,
  variable: string,
) {
  const binding = yield* NativeBinding;
  if (binding === null || pids.length === 0) {
    return new Map<number, ReturnType<typeof parseMacProcessLaunch>>();
  }
  return readProcessArguments(binding, pids, (output, length) =>
    parseMacProcessLaunch(output, length, variable),
  );
});
