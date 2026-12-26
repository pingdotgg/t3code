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

/**
 * An executable in an app bundle, whose processes belong to the user once launchd is their parent.
 * A bundle inside a framework is a command-line runtime, such as Homebrew's `Python.app`.
 */
export const MAC_APP_EXECUTABLE =
  /^\/(?:(?!\.framework\/).)*[^/]\.app\/(?:.+\/)?Contents\/MacOS\/.+/i;

/** The topmost ancestor of `row` below launchd that the table lists. */
export function findMacProcessRoot<Row extends { readonly pid: number; readonly ppid: number }>(
  row: Row,
  byPid: ReadonlyMap<number, Row>,
): Row {
  let current = row;
  const seen = new Set<number>([current.pid]);
  while (current.ppid !== 1) {
    const parent = byPid.get(current.ppid);
    if (parent === undefined || seen.has(parent.pid)) break;
    seen.add(parent.pid);
    current = parent;
  }
  return current;
}

/**
 * Each process's NUL-separated arguments and launch environment, as `ps -E` reads them. Setting
 * Node's `process.title` pads the arguments with NULs, where `ps` stops before the environment.
 * Processes that cannot be read are left out, as are those whose launch environment lacks
 * a variable starting with `marker` (`NAME=value`) when it is given. System binaries such as `/bin/sh` hide theirs.
 */
export const readMacProcessArguments = Effect.fn("process.readMacProcessArguments")(function* (
  pids: ReadonlyArray<number>,
  marker?: string,
) {
  const processes = new Map<number, string>();
  if (pids.length === 0) return processes;
  const binding = yield* NativeBinding;
  if (binding === null) return processes;
  yield* Effect.sync(() => {
    try {
      const { DataType, load } = binding;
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
        // The buffer starts with the 32-bit argument count.
        if (result === 0) {
          const raw = output.toString("utf8", 4, Number(size.readBigUInt64LE()));
          if (marker !== undefined) {
            // The executable path and its NUL padding precede the arguments.
            const strings = raw.replace(/^[^\0]*\0+/, "").split("\0");
            const environment = strings.slice(output.readInt32LE());
            if (!environment.some((variable) => variable.startsWith(marker))) continue;
          }
          processes.set(pid, raw);
        }
      }
    } catch {
      // Processes read before the failure are kept.
    }
  });
  return processes;
});
