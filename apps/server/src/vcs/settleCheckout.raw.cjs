"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const { Worker, parentPort, workerData } = require("node:worker_threads");

const SHA1_BYTES = 20;
const ENTRY_FIXED_BYTES = 62;
const FILES_PER_THREAD = 2_500;
const MAX_THREADS = 8;

const sha1 = (bytes) => crypto.createHash("sha1").update(bytes.subarray(0, -SHA1_BYTES)).digest();
const seconds = (ns) => Number(ns / 1_000_000_000n);
const nanoseconds = (ns) => Number(ns % 1_000_000_000n);

/** The offsets of entries Git would re-read, in an index whose entries this can rewrite. */
function racyEntries(index, indexSecond) {
  const version = index.readUInt32BE(4);
  if (index.toString("latin1", 0, 4) !== "DIRC" || (version !== 2 && version !== 3)) {
    throw new Error("Unsupported index");
  }
  // A SHA-256 repository or `index.skipHash` ends in something else.
  if (!sha1(index).equals(index.subarray(-SHA1_BYTES))) throw new Error("Unsupported checksum");
  const racy = [];
  let offset = 12;
  for (let count = index.readUInt32BE(8); count > 0; count--) {
    const flags = index.readUInt16BE(offset + 60);
    if (flags & 0x3000) throw new Error("Unmerged entry");
    const isGitlink = index.readUInt32BE(offset + 24) >>> 12 === 0o16;
    if (!isGitlink && index.readUInt32BE(offset + 8) >= indexSecond) racy.push(offset);
    const end = index.indexOf(0, offset + ENTRY_FIXED_BYTES + (flags & 0x4000 ? 2 : 0));
    offset += (end - offset + 8) & ~7;
  }
  // Git lets a reader skip an extension only if its name starts with a capital. The others, such
  // as a split index, keep entries elsewhere.
  while (offset < index.length - SHA1_BYTES) {
    if (index[offset] < 0x41 || index[offset] > 0x5a) throw new Error("Unsupported extension");
    offset += 8 + index.readUInt32BE(offset + 4);
  }
  return racy;
}

function settle(index, offsets, { root, indexSecond }) {
  for (const offset of offsets) {
    const start = offset + ENTRY_FIXED_BYTES + (index.readUInt16BE(offset + 60) & 0x4000 ? 2 : 0);
    const file = `${root}/${index.toString("utf8", start, index.indexOf(0, start))}`;
    const written = fs.lstatSync(file, { bigint: true });
    if (
      index.readUInt32BE(offset) !== seconds(written.ctimeNs) ||
      index.readUInt32BE(offset + 4) !== nanoseconds(written.ctimeNs) ||
      index.readUInt32BE(offset + 8) !== seconds(written.mtimeNs) ||
      index.readUInt32BE(offset + 12) !== nanoseconds(written.mtimeNs) ||
      index.readUInt32BE(offset + 36) !== Number(BigInt.asUintN(32, written.size))
    ) {
      throw new Error(`'${file}' is not as Git wrote it`);
    }
    fs.lutimesSync(file, indexSecond - 1, indexSecond - 1);
    const settled = fs.lstatSync(file, { bigint: true });
    // Some filesystems round to two seconds.
    if (seconds(settled.mtimeNs) >= indexSecond) throw new Error(`'${file}' kept its time`);
    index.writeUInt32BE(seconds(settled.ctimeNs), offset);
    index.writeUInt32BE(nanoseconds(settled.ctimeNs), offset + 4);
    index.writeUInt32BE(seconds(settled.mtimeNs), offset + 8);
    index.writeUInt32BE(nanoseconds(settled.mtimeNs), offset + 12);
  }
}

// oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
const post = (message) => parentPort.postMessage(message);

async function main() {
  const { source, indexPath, copyPath, indexSecond } = workerData;
  const original = fs.readFileSync(indexPath);
  const racy = racyEntries(original, indexSecond);
  if (racy.length === 0) return post("unneeded");

  const shared = Buffer.from(new SharedArrayBuffer(original.length));
  original.copy(shared);
  const threads = Math.min(
    MAX_THREADS,
    os.availableParallelism(),
    Math.ceil(racy.length / FILES_PER_THREAD),
  );
  const size = Math.ceil(racy.length / threads);
  const others = Array.from({ length: threads - 1 }, (_, thread) => {
    const part = { shared, offsets: racy.slice((thread + 1) * size, (thread + 2) * size) };
    const worker = new Worker(source, { eval: true, workerData: { ...workerData, part } });
    return new Promise((resolve, reject) => {
      worker.once("error", reject);
      worker.once("exit", resolve);
    });
  });
  settle(shared, racy.slice(0, size), workerData);
  await Promise.all(others);

  const index = Buffer.from(shared);
  sha1(index).copy(index, index.length - SHA1_BYTES);
  // A copy keeps the index's permissions.
  fs.copyFileSync(indexPath, copyPath, fs.constants.COPYFILE_EXCL);
  fs.writeFileSync(copyPath, index, { flag: "r+" });
  post("settled");
}

if (workerData.part) {
  settle(Buffer.from(workerData.part.shared.buffer), workerData.part.offsets, workerData);
} else {
  void main();
}
