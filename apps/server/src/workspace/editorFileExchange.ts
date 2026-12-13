// oxlint-disable-next-line effecttsgo/node-builtin-import -- Hash native xattr values incrementally as the same read buffer is reused.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect FileSystem does not report filesystem types.
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";

// A single-executable server resolves native packages on disk through require.
const requireForFfi = NodeModule.createRequire(import.meta.url);

function call(fn: ReturnType<typeof bindExchange>, ...args: unknown[]) {
  return new Promise<number>((resolve, reject) => {
    fn.async(...args, (error: unknown, value: number) => (error ? reject(error) : resolve(value)));
  });
}

function bindAttributes(platform: NodeJS.Platform) {
  const koffi = requireForFfi("koffi") as typeof import("koffi");
  const libc = koffi.load(null);
  if (platform === "darwin") {
    const check = libc.func("int copyfile(str, str, void *, uint)");
    // COPYFILE_CHECK | COPYFILE_NOFOLLOW_SRC | COPYFILE_ACL | COPYFILE_XATTR
    const flags = (1 << 16) | (1 << 18) | 1 | 4;
    return async (path: string) => {
      return (await call(check, path, null, null, flags)) === 0 ? "" : null;
    };
  }

  // Linux stores ACLs in xattrs. Compare values, not just names or mode bits.
  // A matching inherited label (for example SELinux) is safe to keep.
  const list = libc.func("long flistxattr(int, void *, size_t)");
  const get = libc.func("long fgetxattr(int, str, void *, size_t)");
  const ioctl = libc.func("int ioctl(int, unsigned long, void *)");
  return async (_path: string, fd: number, buffer: Buffer) => {
    // FAT and exFAT store Hidden and System outside the mode and xattrs.
    const flags = new Uint32Array(1);
    if (
      (await call(ioctl, fd, 0x80047210 /* FAT_IOCTL_GET_ATTRIBUTES */, flags)) === 0 &&
      (flags[0]! & 0x06) !== 0
    )
      return null;
    const count = await call(list, fd, buffer, buffer.length);
    if (count < 0) throw new Error("Could not list file attributes.");
    if (count === 0) return "";
    const hash = NodeCrypto.createHash("sha256")
      .update(`${count}:`)
      .update(buffer.subarray(0, count));
    const names = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, count - 1));
    for (const name of names.split("\0")) {
      const size = await call(get, fd, name, buffer, buffer.length);
      if (size < 0) throw new Error("Could not read file attributes.");
      hash.update(`${size}:`).update(buffer.subarray(0, size));
    }
    return hash.digest("base64url");
  };
}

export function makeEditorFileAttributes(platform: NodeJS.Platform) {
  let read: ReturnType<typeof bindAttributes> | undefined;
  return (path: string, fd: number, buffer: Buffer) => {
    // ReplaceFileW merges the destination's permissions and named streams.
    if (platform === "win32") return "";
    return (read ??= bindAttributes(platform))(path, fd, buffer);
  };
}

function bindExchange(platform: NodeJS.Platform) {
  const koffi = requireForFfi("koffi") as typeof import("koffi");
  if (platform === "win32") {
    return koffi
      .load("kernel32.dll")
      .func("int __stdcall ReplaceFileW(str16, str16, str16, uint32_t, void *, void *)");
  }
  const libc = koffi.load(null);
  return platform === "darwin"
    ? libc.func("int renamex_np(str, str, uint)")
    : libc.func("int renameat2(int, str, int, str, uint)");
}

// A plain rename can erase an edit between the last check and publication. Keep
// the entry actually replaced so the caller can check it and swap it back.
export function makeEditorFileExchange(platform: NodeJS.Platform) {
  let native: ReturnType<typeof bindExchange> | undefined;
  return async (target: string, replacement: string) => {
    const exchange = (native ??= bindExchange(platform));
    const previous = platform === "win32" ? `${replacement}.previous` : replacement;
    if (platform === "win32") {
      const result = await call(exchange, target, replacement, previous, 0, null, null);
      // ReplaceFileW can fail after moving the original to the backup (error 1177).
      return result === 0 ? { backupPath: previous } : previous;
    }
    const AT_FDCWD = -100;
    const result =
      platform === "darwin"
        ? await call(exchange, target, replacement, 2 /* RENAME_SWAP */)
        : await call(exchange, AT_FDCWD, target, AT_FDCWD, replacement, 2 /* RENAME_EXCHANGE */);
    if (result === 0) return previous;

    // Linux exFAT supports no-replace renames but not exchanges. The live name
    // can be absent briefly. A writer filling that gap must win both renames.
    if (platform === "linux" && (await NodeFSP.statfs(replacement)).type === 0x2011bab0) {
      const move = async (from: string, to: string) =>
        (await call(exchange, AT_FDCWD, from, AT_FDCWD, to, 1 /* RENAME_NOREPLACE */)) === 0;
      const backupPath = `${replacement}.previous`;
      if (await move(target, backupPath)) {
        if (await move(replacement, target)) return backupPath;
        if (!(await move(backupPath, target))) return { backupPath };
      }
    }
    throw new Error("Could not exchange the workspace file.");
  };
}
