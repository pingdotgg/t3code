// oxlint-disable effecttsgo/node-builtin-import -- CopyFile, streaming digests and nanosecond file stamps.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { parseIndex } from "./gitIndexStat.ts";

const pointerPattern =
  /^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:([0-9a-f]{64})\nsize ([1-9][0-9]*)\n$/u;
const OBJECT_STAMPS = "lfs-objects";
const standardFilters = new Map([
  ["filter.lfs.process", "git-lfs filter-process"],
  ["filter.lfs.smudge", "git-lfs smudge -- %f"],
  ["filter.lfs.clean", "git-lfs clean -- %f"],
  ["filter.lfs.required", "true"],
]);

/** Only the stock driver with the default local object store and no path or smudge overrides. */
export function canCloneLfs(
  config: ReadonlyArray<readonly [string, string]>,
  environment: NodeJS.ProcessEnv,
) {
  if (
    Object.keys(environment).some(
      (name) => /^GIT_LFS_/iu.test(name) && environment[name] !== undefined,
    )
  )
    return false;
  const values = new Map(config);
  for (const [key, value] of values) {
    if (key.startsWith("lfs.")) {
      if (key === "lfs.repositoryformatversion" && value === "0") continue;
      // Git LFS records server authentication and push locking after contacting a remote.
      if (/^lfs\..+\.(?:access|locksverify)$/u.test(key)) continue;
      return false;
    }
    if (key.startsWith("filter.lfs.") && !standardFilters.has(key)) return false;
  }
  return Array.from(standardFilters).every(([key, value]) => values.get(key) === value);
}

/** Require the normal -text attribute. Treat lockable files, encodings and custom filters as opaque. */
export function lfsPaths(attributes: string): Set<string> | null {
  const fields = attributes.split("\0");
  const paths = new Set<string>();
  const binary = new Set<string>();
  const unsupported = new Set<string>();
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const file = fields[i]!;
    const name = fields[i + 1]!;
    const value = fields[i + 2]!;
    if (name === "filter") {
      if (value !== "lfs") return null;
      paths.add(file);
    } else if (name === "text" && value === "unset") {
      binary.add(file);
    } else if (name === "eol" && (value === "lf" || value === "crlf")) {
      // A repository-wide eol setting has no effect on files with -text.
      continue;
    } else if (!((name === "diff" || name === "merge") && value === "lfs")) {
      unsupported.add(file);
    }
  }
  for (const file of paths) {
    if (!binary.has(file) || unsupported.has(file)) return null;
  }
  return paths.size > 0 ? paths : null;
}

/** Check only small, regular Git blobs before writing the rest of a potentially large tree. */
export function planLfsCheckout(bytes: Uint8Array, paths: ReadonlySet<string>) {
  const parsed = parseIndex(bytes);
  if (!parsed) return null;
  const index = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pointers: Array<{ path: string; blob: string }> = [];
  const remaining: Array<string> = [];
  for (const { path, offset } of parsed.entries) {
    if (!paths.has(path)) {
      remaining.push(path);
      continue;
    }
    if ((index.readUInt32BE(offset + 24) & 0o170000) !== 0o100000) return null;
    pointers.push({ path, blob: index.toString("hex", offset + 40, offset + 60) });
  }
  return pointers.length === paths.size ? { index, pointers, remaining } : null;
}

const objectRoot = (commonDir: string) =>
  NodeFSP.realpath(NodePath.resolve(commonDir, "lfs", "objects"));

async function objectStamp(root: string, oid: string, volume: bigint) {
  const source = NodePath.join(root, oid.slice(0, 2), oid.slice(2, 4), oid);
  const stat = await NodeFSP.lstat(source, { bigint: true });
  if (!stat.isFile() || stat.dev !== volume || (await NodeFSP.realpath(source)) !== source)
    return null;
  return {
    source,
    size: stat.size,
    stamp: [oid, stat.size, stat.ino, stat.ctimeNs, stat.mtimeNs].join(" "),
  };
}

/**
 * Git has written raw pointer blobs into a private, unpublished checkout. Replace only
 * canonical pointers that match the index. Never download or run a filter in a cache build.
 * An object whose stamp is in `verified` was hashed for an earlier snapshot and has not changed.
 */
export async function hydrateLfs(
  commonDir: string,
  staging: string,
  pointers: ReadonlyArray<{ path: string; blob: string }>,
  verified: ReadonlySet<string>,
  signal: AbortSignal,
) {
  const root = await NodeFSP.realpath(staging);
  const objects = await objectRoot(commonDir);
  const { dev } = await NodeFSP.lstat(root, { bigint: true });
  const pending: Array<{ file: string; oid: string; source: string; stamp: string }> = [];
  const stamps = new Set<string>();
  for (const { path, blob } of pointers) {
    signal.throwIfAborted();
    const file = NodePath.resolve(root, "files", path);
    if (!file.startsWith(NodePath.join(root, "files") + NodePath.sep)) return false;
    const stat = await NodeFSP.lstat(file);
    if (!stat.isFile() || stat.size >= 1024 || (await NodeFSP.realpath(file)) !== file)
      return false;
    const pointer = await NodeFSP.readFile(file);
    const actual = NodeCrypto.createHash("sha1")
      .update("blob " + pointer.length + "\0")
      .update(pointer)
      .digest("hex");
    if (actual !== blob) return false;
    // Git LFS represents an empty file with an empty Git blob, without a local object.
    if (pointer.length === 0) continue;
    const match = pointerPattern.exec(pointer.toString("utf8"));
    if (!match || match[0].length !== pointer.length) return false;
    const oid = match[1]!;
    const object = await objectStamp(objects, oid, dev);
    if (!object || object.size !== BigInt(match[2]!)) return false;
    pending.push({ file, oid, source: object.source, stamp: object.stamp });
    stamps.add(object.stamp);
  }
  // One missing object should cost only metadata checks, even if it's the last asset.
  if (pending.length === 0) return false;
  for (const { file, oid, source, stamp } of pending) {
    signal.throwIfAborted();
    const copy = NodePath.join(root, "payload");
    await NodeFSP.copyFile(source, copy, NodeFSP.constants.COPYFILE_EXCL);
    if (!verified.has(stamp)) {
      const hash = NodeCrypto.createHash("sha256");
      const chunks = NodeFS.createReadStream(copy, { highWaterMark: 1024 * 1024, signal });
      for await (const chunk of chunks) hash.update(chunk);
      if (hash.digest("hex") !== oid) return false;
    }
    await NodeFSP.chmod(copy, 0o666);
    await NodeFSP.rename(copy, file);
  }
  await NodeFSP.writeFile(NodePath.join(root, OBJECT_STAMPS), Array.from(stamps).join("\n"), {
    flag: "wx",
  });
  return true;
}

/** The objects a snapshot was built from, one stamp each. */
export async function lfsObjectStamps(directory: string, signal: AbortSignal) {
  const records = await NodeFSP.readFile(NodePath.join(directory, OBJECT_STAMPS), {
    encoding: "utf8",
    signal,
  });
  return records.split("\n");
}

/** Pruned or replaced objects must take the normal Git LFS checkout path again. */
export async function lfsObjectsUnchanged(
  commonDir: string,
  directory: string,
  signal: AbortSignal,
) {
  const objects = await objectRoot(commonDir);
  const { dev } = await NodeFSP.lstat(directory, { bigint: true });
  const stamps = await lfsObjectStamps(directory, signal);
  for (let start = 0; start < stamps.length; start += 32) {
    signal.throwIfAborted();
    const matches = await Promise.all(
      stamps.slice(start, start + 32).map(async (stamp) => {
        const oid = stamp.slice(0, 64);
        return (
          /^[0-9a-f]{64}$/u.test(oid) && (await objectStamp(objects, oid, dev))?.stamp === stamp
        );
      }),
    );
    if (matches.includes(false)) return false;
  }
  return true;
}
