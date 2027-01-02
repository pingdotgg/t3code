// oxlint-disable effecttsgo/node-builtin-import -- Effect has no zstd dictionaries or running digest, and the release job runs this file without dependencies.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";

/**
 * A release patch rebuilds the exact tar inside a release's `.tar.gz` from an installed release.
 * `.github/scripts/cli-patches.mjs` writes it as the manifest's length (uint32 LE), the manifest
 * in zstd-compressed JSON, and then one zstd frame for each entry of `frames`.
 * Installed servers read this format, so an incompatible change needs a new file extension.
 */
export interface ReleasePatchManifest {
  /** SHA-256 of the rebuilt tar. */
  readonly sha256: string;
  /** Installed files whose bytes, joined in this order, form the dictionary. */
  readonly files: ReadonlyArray<readonly [path: string, size: number]>;
  /** Each frame rebuilds the next `size` bytes of the tar from dictionary bytes `from` to `to`. */
  readonly frames: ReadonlyArray<
    readonly [from: number, to: number, compressedSize: number, size: number]
  >;
}

const decompress = NodeUtil.promisify(NodeZlib.zstdDecompress);
// Node decodes on four threads. More frames in flight only hold more memory.
const FRAMES_AHEAD = 3;
const READS_AT_ONCE = 16;

/** Patches are named `<archive without .tar.gz>.from-<installed version>.patch`. */
export const releasePatchSource = (archiveName: string, name: string) => {
  const prefix = archiveName.replace(/\.tar\.gz$/, ".from-");
  return name.startsWith(prefix) && name.endsWith(".patch")
    ? name.slice(prefix.length, -".patch".length)
    : undefined;
};

async function readInto(file: string, target: Buffer, offset: number) {
  const handle = await NodeFSP.open(file, "r");
  try {
    for (let filled = 0; filled < target.length;) {
      const { bytesRead } = await handle.read(
        target,
        filled,
        target.length - filled,
        offset + filled,
      );
      if (bytesRead === 0) throw new Error(`${file} is shorter than the patch expects.`);
      filled += bytesRead;
    }
  } finally {
    await handle.close();
  }
}

async function applyReleasePatch(patchBytes: Uint8Array, installedDir: string, outputPath: string) {
  const patch = Buffer.from(patchBytes.buffer, patchBytes.byteOffset, patchBytes.byteLength);
  let offset = 4 + patch.readUInt32LE(0);
  const manifest = JSON.parse(
    (await decompress(patch.subarray(4, offset))).toString("utf8"),
  ) as ReleasePatchManifest;

  let dictionarySize = 0;
  const files = manifest.files.map(([path, size]) => {
    dictionarySize += size;
    return {
      path: NodePath.join(installedDir, path),
      start: dictionarySize - size,
      end: dictionarySize,
    };
  });
  const frames = manifest.frames.map(([from, to, compressedSize, size]) => {
    offset += compressedSize;
    return { from, to, size, compressed: patch.subarray(offset - compressedSize, offset) };
  });

  const rebuild = async ({ from, to, size, compressed }: (typeof frames)[number]) => {
    const dictionary = Buffer.allocUnsafe(to - from);
    const parts = files.filter((file) => file.end > from && file.start < to);
    const reads = await Promise.allSettled(
      Array.from({ length: READS_AT_ONCE }, async () => {
        try {
          for (let file = parts.pop(); file !== undefined; file = parts.pop()) {
            const start = Math.max(from, file.start);
            const end = Math.min(to, file.end);
            await readInto(
              file.path,
              dictionary.subarray(start - from, end - from),
              start - file.start,
            );
          }
        } catch (error) {
          // Stops the other readers too.
          parts.length = 0;
          throw error;
        }
      }),
    );
    const failed = reads.find((read) => read.status === "rejected");
    if (failed !== undefined) throw failed.reason;
    // A chunk as large as the frame saves Node from joining many small ones. 64 is its minimum.
    return decompress(compressed, {
      dictionary,
      chunkSize: Math.max(size, 64),
      maxOutputLength: size,
    });
  };

  const hash = NodeCrypto.createHash("sha256");
  const output = await NodeFSP.open(outputPath, "w");
  const ahead: Array<Promise<Buffer>> = [];
  const pending = frames.values();
  const startNext = () => {
    const next = pending.next();
    if (next.done) return;
    const frame = rebuild(next.value);
    // Awaited below; this keeps an early failure from going unhandled meanwhile.
    frame.catch(() => undefined);
    ahead.push(frame);
  };
  try {
    for (let index = 0; index < FRAMES_AHEAD; index++) startNext();
    for (let frame = ahead.shift(); frame !== undefined; frame = ahead.shift()) {
      const bytes = await frame;
      startNext();
      hash.update(bytes);
      await output.writeFile(bytes);
    }
  } finally {
    // Nothing may still be reading or decoding once the full download starts.
    await Promise.allSettled(ahead);
    await output.close();
  }
  if (hash.digest("hex") !== manifest.sha256) {
    throw new Error("The rebuilt release archive does not match its checksum.");
  }
}

/**
 * Checks `patch` against `patchSha256` and writes the tar it rebuilds from the release in
 * `installedDir` to a new file whose path starts with `outputPrefix`. Returns that path. Throws,
 * leaving no file, unless the tar has the SHA-256 that the patch records.
 */
export async function rebuildReleaseTar(input: {
  readonly patch: Uint8Array;
  readonly patchSha256: string;
  readonly installedDir: string;
  readonly outputPrefix: string;
}) {
  const digest = NodeCrypto.createHash("sha256").update(input.patch).digest("hex");
  if (digest !== input.patchSha256) {
    throw new Error("The release patch does not match its checksum.");
  }
  const outputPath = `${input.outputPrefix}${NodeCrypto.randomUUID()}`;
  try {
    await applyReleasePatch(input.patch, input.installedDir, outputPath);
    return outputPath;
  } catch (error) {
    await NodeFSP.rm(outputPath, { force: true });
    throw error;
  }
}
