// oxlint-disable effecttsgo/node-builtin-import -- Synchronous file identity, positional I/O and directory sync during publication.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
// oxlint-enable effecttsgo/node-builtin-import
import * as Schema from "effect/Schema";

const WAL_HEADER = 32;
const FRAME_HEADER = 24;
const LOCK_BYTE = 0x40000000;

export function repairWalSpace(liveBytes: number, pageSize: number, allocationSize: number) {
  const allocated = (bytes: number) => Math.ceil(bytes / allocationSize) * allocationSize;
  const pages = Math.ceil(liveBytes / pageSize);
  // Enabling incremental vacuum adds a five-byte pointer map entry per page.
  const mapPages = Math.ceil(pages / Math.floor(pageSize / 5));
  const frames = pages + mapPages;
  const wal = allocated(WAL_HEADER + frames * (pageSize + FRAME_HEADER));
  // The first 32 KiB WAL index block holds 4062 frames, later blocks hold 4096.
  // https://sqlite.org/walformat.html#wal_index_hash_tables
  const index = allocated(Math.ceil((frames + 34) / 4096) * 32768);
  // Leaving WAL mode journals page one (512-byte header and 8-byte record overhead)
  // while the one-page verifier still exists.
  // After it closes, checkpointing may grow the original by the new map pages.
  const verify = allocated(pageSize) + allocated(512 + pageSize + 8);
  return wal + index + Math.max(verify, allocated(mapPages * pageSize));
}

/**
 * Turn only the disposable VACUUM INTO output into one transaction. SQLite must
 * recover and verify it against an empty database before it can be published.
 * https://sqlite.org/fileformat2.html#walformat
 */
export function makeRepairWal(path: string, pageSize: number, size: number) {
  const fd = NodeFS.openSync(path, NodeFS.constants.O_RDWR | NodeFS.constants.O_NOFOLLOW);
  try {
    const file = NodeFS.fstatSync(fd);
    if (
      !file.isFile() ||
      file.nlink !== 1 ||
      file.size !== size ||
      size <= 0 ||
      size % pageSize !== 0
    ) {
      throw new Error("Unexpected repair file");
    }
    NodeFS.fchmodSync(fd, 0o600);
    const pages = size / pageSize;
    const input = Buffer.alloc(1024 * 1024);
    const frames = Buffer.alloc((input.length / pageSize) * (pageSize + FRAME_HEADER));
    const read = (length: number, position: number) => {
      if (NodeFS.readSync(fd, input, 0, length, position) !== length) {
        throw new Error("Short read of repair file");
      }
    };
    const write = (buffer: Buffer, length: number, position: number) => {
      if (NodeFS.writeSync(fd, buffer, 0, length, position) !== length) {
        throw new Error("Short write of repair file");
      }
    };

    // Move just enough leading pages to the tail that the growing WAL can never
    // overwrite unread input. Frames can come in any order, with one commit at the end.
    let gap = Math.ceil((WAL_HEADER + pages * FRAME_HEADER) / pageSize) * pageSize;
    // The final frame must carry the commit, so it cannot be the skipped lock page.
    if (gap - pageSize === LOCK_BYTE) gap += pageSize;
    for (let offset = 0; offset < gap; offset += input.length) {
      const length = Math.min(input.length, gap - offset);
      read(length, offset);
      write(input, length, size + offset);
    }

    let a = 0;
    let b = 0;
    const checksum = (buffer: Buffer, start: number, length: number) => {
      for (let i = start; i < start + length; i += 8) {
        a = (a + buffer.readUInt32LE(i) + b) >>> 0;
        b = (b + buffer.readUInt32LE(i + 4) + a) >>> 0;
      }
    };
    const header = Buffer.alloc(WAL_HEADER);
    header.writeUInt32BE(0x377f0682); // Little-endian checksum inputs.
    header.writeUInt32BE(3007000, 4);
    header.writeUInt32BE(pageSize, 8);
    NodeCrypto.randomFillSync(header, 16, 8);
    checksum(header, 0, 24);
    header.writeUInt32BE(a, 24);
    header.writeUInt32BE(b, 28);
    write(header, WAL_HEADER, 0);

    let position = WAL_HEADER;
    for (let offset = 0; offset < size; offset += input.length) {
      const length = Math.min(input.length, size - offset);
      read(length, gap + offset);
      let cursor = 0;
      for (let i = 0; i < length; i += pageSize) {
        const page = (gap + offset + i) % size;
        if (page === LOCK_BYTE) continue;
        frames.writeUInt32BE(page / pageSize + 1, cursor);
        frames.writeUInt32BE(offset + i + pageSize === size ? pages : 0, cursor + 4);
        header.copy(frames, cursor + 8, 16, 24);
        checksum(frames, cursor, 8);
        checksum(input, i, pageSize);
        frames.writeUInt32BE(a, cursor + 16);
        frames.writeUInt32BE(b, cursor + 20);
        input.copy(frames, cursor + FRAME_HEADER, i, i + pageSize);
        cursor += FRAME_HEADER + pageSize;
      }
      write(frames, cursor, position);
      position += cursor;
    }
    NodeFS.ftruncateSync(fd, position);
    NodeFS.fsyncSync(fd);
    return NodeFS.fstatSync(fd, { bigint: true });
  } finally {
    NodeFS.closeSync(fd);
  }
}

// SQLite must own all three names. In particular, do not checkpoint through a link.
export function eligibleRepairFile(path: string) {
  const file = NodeFS.lstatSync(path, { bigint: true });
  if (
    !file.isFile() ||
    file.nlink !== 1n ||
    Number(file.uid) !== process.geteuid?.() ||
    (file.mode & 0o600n) !== 0o600n
  ) {
    return undefined;
  }
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    const sidecar = NodeFS.lstatSync(path + suffix, { bigint: true, throwIfNoEntry: false });
    if (
      sidecar &&
      (!sidecar.isFile() ||
        sidecar.nlink !== 1n ||
        sidecar.uid !== file.uid ||
        (sidecar.mode & 0o600n) !== 0o600n ||
        (suffix === "-journal" && sidecar.size !== 0n))
    ) {
      return undefined;
    }
  }
  return file;
}

export function checkRepairFiles(path: string) {
  const file = eligibleRepairFile(path);
  if (!file) throw new Error("Unsupported database file or SQLite sidecar");
  return file;
}

export const RepairWalState = Schema.Literals(["linked", "unconfirmed", "committed"]);

export function publishRepairWal(
  path: string,
  resolved: string,
  source: NodeFS.BigIntStats,
  wal: string,
  verified: NodeFS.BigIntStats,
  onState: (state: typeof RepairWalState.Type | undefined) => void,
) {
  const directory = NodePath.dirname(resolved);
  syncDirectory(directory);
  const file = checkRepairFiles(resolved);
  const staged = NodeFS.lstatSync(wal, { bigint: true });
  const isSource = (current: NodeFS.BigIntStats) =>
    NodeFS.realpathSync.native(path) === resolved &&
    current.dev === source.dev &&
    current.ino === source.ino &&
    current.size === source.size &&
    current.mode === source.mode;
  if (
    !isSource(file) ||
    staged.dev !== verified.dev ||
    staged.ino !== verified.ino ||
    staged.mtimeNs !== verified.mtimeNs ||
    staged.size !== verified.size ||
    staged.uid !== verified.uid ||
    staged.nlink !== 1n ||
    staged.mode !== verified.mode
  ) {
    throw new Error("Database changed during repair");
  }
  const target = resolved + "-wal";
  const isStaged = (file: NodeFS.BigIntStats | undefined) =>
    file?.dev === verified.dev && file.ino === verified.ino;
  const fd = NodeFS.openSync(wal, NodeFS.constants.O_RDWR | NodeFS.constants.O_NOFOLLOW);
  try {
    // SQLite only reads complete frames. Withhold one byte from the sole commit
    // frame so even SIGKILL just after link leaves no transaction to checkpoint.
    const last = Number(verified.size) - 1;
    const byte = Buffer.alloc(1);
    if (
      !isStaged(NodeFS.fstatSync(fd, { bigint: true })) ||
      NodeFS.readSync(fd, byte, 0, 1, last) !== 1
    ) {
      throw new Error("Could not read verified repair WAL");
    }
    NodeFS.ftruncateSync(fd, last);
    NodeFS.fsyncSync(fd);
    const incomplete = NodeFS.fstatSync(fd, { bigint: true });
    NodeFS.linkSync(wal, target);
    onState("linked");
    // Linking changes ctime. If this first stat fails, a later sample cannot
    // rule out an intervening restore that preserved mtime. Leave recovery to SQLite.
    const linkedCtime = NodeFS.fstatSync(fd, { bigint: true }).ctimeNs;
    const ownsLink = () => {
      const linked = NodeFS.lstatSync(target, { bigint: true, throwIfNoEntry: false });
      return (
        linked?.size === incomplete.size &&
        linked.mtimeNs === incomplete.mtimeNs &&
        linked.ctimeNs === linkedCtime &&
        isStaged(linked)
      );
    };
    try {
      syncDirectory(directory);
      // Recheck after the sync. External restores must still be serialized with
      // repair because no SQLite lock prevents a rename during the final write.
      const current = NodeFS.lstatSync(resolved, { bigint: true });
      if (!isSource(current) || current.ctimeNs !== file.ctimeNs) {
        throw new Error("Database changed during repair");
      }
      if (!ownsLink() || NodeFS.writeSync(fd, byte, 0, 1, last) !== 1) {
        throw new Error("Could not complete repair WAL");
      }
    } catch (cause) {
      if (ownsLink()) {
        NodeFS.unlinkSync(target);
        onState(undefined);
      }
      throw cause;
    }
    // SQLite can recover the complete frame even if the sync fails. Never unlink it.
    onState("unconfirmed");
    NodeFS.fsyncSync(fd);
    onState("committed");
  } finally {
    NodeFS.closeSync(fd);
  }
}

export function syncDirectory(path: string) {
  const folder = NodeFS.openSync(path, NodeFS.constants.O_RDONLY | NodeFS.constants.O_DIRECTORY);
  try {
    NodeFS.fsyncSync(folder);
  } finally {
    NodeFS.closeSync(folder);
  }
}
