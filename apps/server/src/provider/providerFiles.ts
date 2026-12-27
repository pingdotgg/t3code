// oxlint-disable effecttsgo/node-builtin-import -- Bound directory enumeration and open only regular files with verified inode identity.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { isNetworkPath } from "@t3tools/shared/path";

export async function children(dir: string, folders: boolean, limit = 512) {
  const result: string[] = [];
  try {
    if (!NodePath.isAbsolute(dir) || isNetworkPath(dir) || (await NodeFSP.realpath(dir)) !== dir)
      return result;
    for await (const entry of await NodeFSP.opendir(dir)) {
      if (--limit < 0) break;
      if (folders ? entry.isDirectory() : entry.isFile())
        result.push(NodePath.join(dir, entry.name));
    }
  } catch {
    // Provider stores can be absent or inaccessible.
  }
  return result;
}

export async function regularFile(file: string) {
  if (!NodePath.isAbsolute(file) || isNetworkPath(file) || (await NodeFSP.realpath(file)) !== file)
    throw new Error("Invalid store path");
  const info = await NodeFSP.lstat(file);
  if (!info.isFile() || info.nlink !== 1) throw new Error("Invalid store entry");
  return info;
}

export async function readBounded(file: string, limit: number, tail = false) {
  const before = await regularFile(file);
  const handle = await NodeFSP.open(
    file,
    NodeFSP.constants.O_RDONLY | NodeFSP.constants.O_NOFOLLOW | NodeFSP.constants.O_NONBLOCK,
  );
  try {
    const info = await handle.stat();
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.dev !== before.dev ||
      info.ino !== before.ino ||
      (await NodeFSP.realpath(file)) !== file
    )
      throw new Error("Store changed");
    const bytes = Buffer.alloc(Math.min(info.size, limit));
    const split = tail && info.size > limit ? Math.floor(limit / 3) : bytes.length;
    const head = await handle.read(bytes, 0, split, 0);
    let text = bytes.toString("utf8", 0, head.bytesRead);
    if (split < bytes.length) {
      const last = await handle.read(
        bytes,
        split,
        bytes.length - split,
        info.size - (bytes.length - split),
      );
      const suffix = bytes.toString("utf8", split, split + last.bytesRead);
      text = text.slice(0, text.lastIndexOf("\n") + 1) + suffix.slice(suffix.indexOf("\n") + 1);
    }
    return { info, text };
  } finally {
    await handle.close();
  }
}
