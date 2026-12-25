import * as NodeModule from "node:module";

// A single-executable server resolves packages on disk only through `require`.
const requireForKoffi = NodeModule.createRequire(import.meta.url);

export interface WindowsCommitMemory {
  readonly limitBytes: number;
  readonly availableBytes: number;
}

// MEMORYSTATUSEX: its size and the offsets of ullTotalPageFile and ullAvailPageFile.
const STATUS_BYTES = 64;
const COMMIT_LIMIT_OFFSET = 24;
const COMMIT_AVAILABLE_OFFSET = 32;

function loadReader(): () => WindowsCommitMemory | null {
  try {
    const koffi = requireForKoffi("koffi") as typeof import("koffi");
    const globalMemoryStatusEx = koffi
      .load("kernel32.dll")
      .func("__stdcall", "GlobalMemoryStatusEx", "int", ["void *"]);
    const status = Buffer.alloc(STATUS_BYTES);
    status.writeUInt32LE(STATUS_BYTES, 0);
    return () =>
      globalMemoryStatusEx(status) === 0
        ? null
        : {
            limitBytes: Number(status.readBigUInt64LE(COMMIT_LIMIT_OFFSET)),
            availableBytes: Number(status.readBigUInt64LE(COMMIT_AVAILABLE_OFFSET)),
          };
  } catch {
    return () => null;
  }
}

let reader: ReturnType<typeof loadReader> | undefined;

/**
 * The commit limit and what is left of it, or null when unreadable. In-process because a spawn can
 * fail once memory runs out; the call never blocks on a device, so it needs no worker.
 */
export function readWindowsCommitMemory(): WindowsCommitMemory | null {
  reader ??= loadReader();
  try {
    return reader();
  } catch {
    return null;
  }
}
