// oxlint-disable effecttsgo/node-builtin-import -- Windows CopyFile and the volume flags are not exposed by Effect's FileSystem.
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

// The single-executable server resolves native packages through require.
const requireForFfi = NodeModule.createRequire(import.meta.url);
const FILE_SUPPORTS_BLOCK_REFCOUNTING = 0x0800_0000;
const DRIVE_PATH = /^[a-z]:\\/iu;

/** Windows 11 24H2 and Server 2025 added block cloning to the copy API used by libuv. */
export async function supportsRefsCloning(directory: string, release: string) {
  if (!(Number(release.split(".")[2]) >= 26100) || !DRIVE_PATH.test(directory)) return false;
  const real = await NodeFSP.realpath(directory);
  const root = NodePath.parse(real).root;
  if (!DRIVE_PATH.test(root)) return false;
  const { DataType, load, open } = requireForFfi("ffi-rs") as typeof import("ffi-rs");
  const library = "t3-checkout-volume";
  open({ library, path: "kernel32.dll" });
  const serial = Buffer.alloc(4);
  const flags = Buffer.alloc(4);
  const name = Buffer.alloc(64);
  // On this thread: ffi-rs shares an unsynchronized library map, and only local drives get here.
  const result = load({
    library,
    funcName: "GetVolumeInformationW",
    retType: DataType.I32,
    paramsType: [
      DataType.U8Array,
      DataType.BigInt,
      DataType.U32,
      DataType.U8Array,
      DataType.BigInt,
      DataType.U8Array,
      DataType.U8Array,
      DataType.U32,
    ],
    paramsValue: [
      Buffer.from(root + "\0", "utf16le"),
      0n,
      0,
      serial,
      0n,
      flags,
      name,
      name.length / 2,
    ],
  });
  return (
    result !== 0 &&
    name.toString("utf16le").split("\0")[0] === "ReFS" &&
    (flags.readUInt32LE() & FILE_SUPPORTS_BLOCK_REFCOUNTING) !== 0 &&
    (await NodeFSP.stat(real)).dev === serial.readUInt32LE()
  );
}

/**
 * CopyFile shares complete ReFS clusters, copies the tail and preserves the source mtime.
 * COPYFILE_FICLONE_FORCE returns ENOSYS on Windows even on a block-cloning volume.
 */
export async function cloneRefsCheckout(source: string, destination: string) {
  const pending = [{ source, destination }];
  while (pending.length > 0) {
    const directory = pending.pop()!;
    if (!(await NodeFSP.lstat(directory.source)).isDirectory()) {
      throw new Error("Expected a checkout directory");
    }
    await NodeFSP.mkdir(directory.destination);
    const entries = await NodeFSP.readdir(directory.source, { withFileTypes: true });
    for (let start = 0; start < entries.length; start += 16) {
      // Drain in-flight copies before the cache removes a failed staging directory.
      const batch = await Promise.allSettled(
        entries.slice(start, start + 16).map(async (entry) => {
          const from = NodePath.join(directory.source, entry.name);
          const to = NodePath.join(directory.destination, entry.name);
          if (entry.isDirectory()) {
            pending.push({ source: from, destination: to });
          } else if (entry.isFile()) {
            await NodeFSP.copyFile(from, to, NodeFSP.constants.COPYFILE_EXCL);
          } else {
            throw new Error("Unsupported entry in a Windows checkout");
          }
        }),
      );
      for (const result of batch) {
        if (result.status === "rejected") throw result.reason;
      }
    }
  }
}
