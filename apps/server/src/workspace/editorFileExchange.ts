// oxlint-disable-next-line effecttsgo/node-builtin-import -- Hash native xattr values incrementally as the same read buffer is reused.
import * as NodeCrypto from "node:crypto";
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
    const list = libc.func("long flistxattr(int, void *, size_t, int)");
    const get = libc.func("long fgetxattr(int, str, void *, size_t, uint, int)");
    const set = libc.func("int fsetxattr(int, str, void *, size_t, uint, int)");
    const name = "com.apple.provenance";
    const onlyProvenance = Buffer.from(name + "\0");
    // COPYFILE_CHECK | COPYFILE_NOFOLLOW_SRC | COPYFILE_ACL | COPYFILE_XATTR
    const flags = (1 << 16) | (1 << 18) | 1 | 4;
    return async (path: string, fd: number, buffer: Buffer) => {
      const kind = await call(check, path, null, null, flags);
      if (kind === 0) return "";
      if (kind !== 4 /* COPYFILE_XATTR */) return null;
      const count = await call(list, fd, buffer, buffer.length, 0);
      if (count !== onlyProvenance.length || !buffer.subarray(0, count).equals(onlyProvenance))
        return null;
      const size = await call(get, fd, name, buffer, buffer.length, 0, 0);
      if (size <= 0) return null;
      const bytes = buffer.subarray(0, size);
      return {
        value: bytes.toString("hex"),
        // macOS may have stamped the new file already. Never replace that value.
        // The caller checks the staged bytes even if XATTR_CREATE fails.
        stage: (target: number) => call(set, target, name, bytes, size, 0, 2 /* XATTR_CREATE */),
      };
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
    if (count < 0) return null;
    if (count === 0) return "";
    const hash = NodeCrypto.createHash("sha256")
      .update(`${count}:`)
      .update(buffer.subarray(0, count));
    const names = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, count - 1));
    for (const name of names.split("\0")) {
      const size = await call(get, fd, name, buffer, buffer.length);
      if (size < 0) return null;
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

const AT_FDCWD = -100;

// These moves must fail if another writer has already taken the name. Windows
// FAT volumes cannot use hard links to restore the original after error 1177.
export function makeEditorFileMove(platform: NodeJS.Platform) {
  let native: ReturnType<typeof bindExchange> | undefined;
  return async (from: string, to: string) => {
    if (platform === "win32") {
      const koffi = requireForFfi("koffi") as typeof import("koffi");
      const move = (native ??= koffi
        .load("kernel32.dll")
        .func("int __stdcall MoveFileW(str16, str16)"));
      return (await call(move, from, to)) !== 0;
    }
    const move = (native ??= bindExchange(platform));
    return platform === "darwin"
      ? (await call(move, from, to, 4 /* RENAME_EXCL */)) === 0
      : (await call(move, AT_FDCWD, from, AT_FDCWD, to, 1 /* RENAME_NOREPLACE */)) === 0;
  };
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
    const result =
      platform === "darwin"
        ? await call(exchange, target, replacement, 2 /* RENAME_SWAP */)
        : await call(exchange, AT_FDCWD, target, AT_FDCWD, replacement, 2 /* RENAME_EXCHANGE */);
    return result === 0 ? previous : null;
  };
}
