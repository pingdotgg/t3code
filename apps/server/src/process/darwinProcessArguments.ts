import * as NodeModule from "node:module";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

const LIBSYSTEM = "t3-process-arguments-libsystem";
const CTL_KERN = 1;
const KERN_PROCARGS2 = 49;
// `kern.argmax`. The kernel fills a shorter buffer from the end of the arguments, losing their start.
const PROCESS_ARGUMENTS_MAX_BYTES = 1024 * 1024;

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

/** Lazily loads `ffi-rs` and opens libSystem on first use; null if unavailable or not macOS. */
export const NativeBinding = Context.Reference<typeof import("ffi-rs") | null>(
  "t3/process/darwinProcessArguments/NativeBinding",
  {
    defaultValue: () => {
      try {
        const loaded = requireForFfi("ffi-rs") as typeof import("ffi-rs");
        loaded.open({ library: LIBSYSTEM, path: "/usr/lib/libSystem.B.dylib" });
        return loaded;
      } catch {
        return null;
      }
    },
  },
);

const readNativeProcessArguments = (
  loaded: typeof import("ffi-rs"),
  pids: ReadonlyArray<number>,
): ReadonlyMap<number, string> => {
  const read = new Map<number, string>();
  try {
    const { DataType, load } = loaded;
    const name = Buffer.alloc(12);
    name.writeInt32LE(CTL_KERN, 0);
    name.writeInt32LE(KERN_PROCARGS2, 4);
    const argumentsBuf = Buffer.allocUnsafe(PROCESS_ARGUMENTS_MAX_BYTES);
    const sizeBuf = Buffer.alloc(8);
    for (const pid of pids) {
      name.writeInt32LE(pid, 8);
      sizeBuf.writeBigUInt64LE(BigInt(PROCESS_ARGUMENTS_MAX_BYTES), 0);
      const failed = load({
        library: LIBSYSTEM,
        funcName: "sysctl",
        retType: DataType.I32,
        paramsType: [
          DataType.U8Array,
          DataType.U32,
          DataType.U8Array,
          DataType.U8Array,
          DataType.I64,
          DataType.I64,
        ],
        paramsValue: [name, 3, argumentsBuf, sizeBuf, 0, 0],
      }) as number;
      const length = Number(sizeBuf.readBigUInt64LE(0));
      // The leading four bytes are argc, which a rewritten title no longer describes.
      if (failed !== 0 || length <= 4 || length > PROCESS_ARGUMENTS_MAX_BYTES) continue;
      read.set(pid, argumentsBuf.toString("utf8", 4, length));
    }
  } catch {
    // Processes read before the failure are kept; the rest stay as `ps` reported them.
  }
  return read;
};

/**
 * What macOS keeps of each process's launch: executable path, arguments, then environment,
 * NUL-separated. `ps -E` prints no environment once a title rewrite pads the arguments, though it
 * survives unless the title outgrew them. PIDs that cannot be read are omitted.
 */
export const readDarwinProcessArguments = Effect.fn("process.readDarwinProcessArguments")(
  function* (pids: ReadonlyArray<number>): Effect.fn.Return<ReadonlyMap<number, string>> {
    if (pids.length === 0) return new Map();
    const binding = yield* NativeBinding;
    if (binding === null) return new Map();
    return yield* Effect.sync(() => readNativeProcessArguments(binding, pids));
  },
);
