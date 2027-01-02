// Writes a patch from each recent release to this one, so servers update by downloading only
// what changed. apps/server/src/cloud/releasePatch.ts applies them.
//   node cli-patches.mjs <channel> <version> <archives dir> <output dir>
// Patches are optional. One that fails or runs out of time is left out.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";

import { rebuildReleaseTar } from "../../apps/server/src/cloud/releasePatch.ts";
import { previousReleaseTag } from "./release-version.cjs";

const sha256 = (bytes) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const run = NodeUtil.promisify(NodeChildProcess.execFile);
const gunzip = NodeUtil.promisify(NodeZlib.gunzip);

const BASE_URL =
  process.env.T3CODE_RELEASE_BASE_URL || "https://github.com/pingdotgg/t3code/releases/download";
// Servers on an older release download the full archive.
const BASES = { nightly: 3, stable: 2 };
// Publishing waits for this script, so it starts no patch after this long.
const BUDGET_MS = 90_000;
// Bounds the memory a server needs to apply a patch.
const FRAME_SIZE = 16 * 1024 * 1024;
// Covers content that moved within a file.
const MARGIN = 1024 * 1024;

/** The releases of `channel` before `version` that get a patch, newest first. */
function recentVersions(channel, version, tags) {
  const versions = [];
  let tag = `v${version}`;
  while (versions.length < (BASES[channel] ?? 0)) {
    tag = previousReleaseTag({ channel, tag, tags });
    if (!tag.startsWith("v")) break;
    versions.push(tag.slice(1));
  }
  return versions;
}

/** Each regular file in a tar, by its path without the top directory. */
function tarFiles(tar) {
  const files = new Map();
  let longName;
  for (let offset = 0; offset + 512 <= tar.length && tar[offset] !== 0;) {
    const field = (start, length) =>
      tar.toString("utf8", offset + start, offset + start + length).split("\0")[0];
    const size = Number.parseInt(field(124, 12), 8);
    if (!Number.isSafeInteger(size)) throw new Error("Unreadable tar header.");
    const type = field(156, 1) || "0";
    const body = offset + 512;
    const bytes = tar.subarray(body, body + size);
    if (type === "L") {
      longName = bytes.toString("utf8").split("\0")[0];
    } else if (type === "x") {
      longName = /^\d+ path=(.*)$/m.exec(bytes.toString("utf8"))?.[1];
    } else {
      // Only POSIX ustar has a prefix. GNU tar keeps other data there.
      const posix = tar.toString("latin1", offset + 257, offset + 263) === "ustar\0";
      const prefix = posix ? field(345, 155) : "";
      const name = longName ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
      longName = undefined;
      if (type === "0" && size > 0) files.set(name.slice(name.indexOf("/") + 1), { body, bytes });
    }
    offset = body + Math.ceil(size / 512) * 512;
  }
  return files;
}

// Web assets get a new content hash in their name when they change.
const withoutHash = (name) => name.replace(/-[\w-]{8}(?=\.)/, "");

/**
 * Starts shells that run `zstd`. Start them before reading any tar, because forking a process
 * that holds gigabytes takes about 100 ms.
 */
function startCompressors(scratch) {
  return Array.from({ length: NodeOS.availableParallelism() }, (_, worker) => {
    const shell = NodeChildProcess.spawn(
      "sh",
      [
        "-c",
        `while read -r from; do
          zstd -q -f --single-thread -9 $from ${worker}.new -o ${worker}.zst
          echo $?
        done`,
      ],
      { cwd: scratch, stdio: ["pipe", "pipe", "inherit"] },
    );
    const codes = NodeReadline.createInterface({ input: shell.stdout })[Symbol.asyncIterator]();
    const file = (extension) => NodePath.join(scratch, `${worker}.${extension}`);
    return {
      async compress(dictionary, bytes) {
        await NodeFSP.writeFile(file("old"), dictionary);
        await NodeFSP.writeFile(file("new"), bytes);
        shell.stdin.write(dictionary.length > 0 ? `--patch-from=${worker}.old\n` : "\n");
        const { value } = await codes.next();
        if (value !== "0") throw new Error(`zstd exited with ${value}.`);
        return NodeFSP.readFile(file("zst"));
      },
      stop: () => shell.stdin.end(),
    };
  });
}

/** Builds the patch that turns the files of tar `before` into tar `after`. */
async function createPatch(before, after, compressors) {
  const oldFiles = tarFiles(before);
  const newFiles = tarFiles(after);
  const renamed = new Map();
  for (const name of oldFiles.keys()) {
    if (!newFiles.has(name)) renamed.set(withoutHash(name), name);
  }

  // The dictionary is the old files in the order their counterparts have in the new tar.
  const files = [];
  const parts = [];
  const anchors = [{ at: 0, start: 0, end: 0 }];
  let dictionarySize = 0;
  for (const [name, { body }] of newFiles) {
    const source = oldFiles.has(name) ? name : renamed.get(withoutHash(name));
    const old = oldFiles.get(source);
    if (old === undefined) continue;
    oldFiles.delete(source);
    files.push([source, old.bytes.length]);
    parts.push(old.bytes);
    anchors.push({ at: body, start: dictionarySize, end: dictionarySize + old.bytes.length });
    dictionarySize += old.bytes.length;
  }
  const dictionary = Buffer.concat(parts);
  const inDictionary = (position) => {
    const { at, start, end } = anchors.findLast((anchor) => anchor.at <= position);
    return Math.min(end, start + position - at);
  };

  const frames = [];
  for (let start = 0; start < after.length; start += FRAME_SIZE) {
    const size = Math.min(FRAME_SIZE, after.length - start);
    const from = Math.max(0, inDictionary(start) - MARGIN);
    const to = Math.min(dictionarySize, inDictionary(start + size) + MARGIN, from + 2 * FRAME_SIZE);
    frames.push({ start, size, from, to });
  }
  const pending = frames.values();
  // Every compressor must be idle before the next patch uses it.
  const results = await Promise.allSettled(
    compressors.map(async (compressor) => {
      for (const frame of pending) {
        frame.compressed = await compressor.compress(
          dictionary.subarray(frame.from, frame.to),
          after.subarray(frame.start, frame.start + frame.size),
        );
      }
    }),
  );
  const failed = results.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;

  const manifest = NodeZlib.zstdCompressSync(
    JSON.stringify({
      sha256: sha256(after),
      files,
      frames: frames.map(({ from, to, compressed, size }) => [from, to, compressed.length, size]),
    }),
  );
  const length = Buffer.alloc(4);
  length.writeUInt32LE(manifest.length);
  return Buffer.concat([length, manifest, ...frames.map((frame) => frame.compressed)]);
}

const unpack = (archive) => gunzip(archive, { chunkSize: 4 * 1024 * 1024 });

async function download(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(BUDGET_MS) });
  if (!response.ok) throw new Error(`${url} answered HTTP ${response.status}.`);
  return unpack(Buffer.from(await response.arrayBuffer()));
}

// Work started early must not reject before anything awaits it.
const settle = (promise) => promise.catch((error) => ({ error }));
async function unwrap(settled) {
  const value = await settled;
  if (value.error) throw value.error;
  return value;
}

/** Applies `patch` with the server's code to the files that `tar` installs from `before`. */
async function verify(patch, before, scratch) {
  const dir = await NodeFSP.mkdtemp(NodePath.join(scratch, "verify-"));
  const installed = NodePath.join(dir, "installed");
  try {
    await NodeFSP.mkdir(installed);
    const tar = NodeChildProcess.spawn(
      "tar",
      ["-xf", "-", "-C", installed, "--strip-components=1"],
      { stdio: ["pipe", "ignore", "inherit"] },
    );
    tar.stdin.on("error", () => {});
    tar.stdin.end(before);
    const [code] = await NodeEvents.once(tar, "close");
    if (code !== 0) throw new Error(`tar exited with ${code}.`);
    await rebuildReleaseTar({
      patch,
      patchSha256: sha256(patch),
      installedDir: installed,
      outputPrefix: NodePath.join(dir, "rebuilt-"),
    });
  } finally {
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
}

async function main([channel, version, archivesDir, outputDir]) {
  const deadline = Date.now() + BUDGET_MS;
  const { stdout } = await run("git", ["ls-remote", "--tags", "--refs", "origin", "v*"], {
    maxBuffer: 16 * 1024 * 1024,
  });
  const tags = stdout.split("\n").flatMap((line) => line.split("refs/tags/")[1] ?? []);
  // Windows archives are zip files, which hold no tar to rebuild.
  const archives = NodeFS.readdirSync(archivesDir).filter((name) => name.endsWith(".tar.gz"));
  // Newest base first, so running out of time costs only the oldest.
  const jobs = recentVersions(channel, version, tags).flatMap((base) =>
    archives.map((archive) => ({
      archive,
      name: archive.replace(/\.tar\.gz$/, `.from-${base}.patch`),
      url: `${BASE_URL}/v${base}/${archive.replace(`t3-${version}-`, `t3-${base}-`)}`,
    })),
  );

  NodeFS.mkdirSync(outputDir, { recursive: true });
  const scratch = NodeFS.mkdtempSync(`${outputDir}-scratch-`);
  const compressors = startCompressors(scratch);
  const targets = new Map(
    archives.map((archive) => [
      archive,
      settle(NodeFSP.readFile(NodePath.join(archivesDir, archive)).then(unpack)),
    ]),
  );
  try {
    for (const [index, job] of jobs.entries()) {
      try {
        if (Date.now() > deadline) throw new Error("Out of time.");
        for (const next of jobs.slice(index, index + 3)) {
          next.before ??= settle(download(next.url));
        }
        const after = await unwrap(targets.get(job.archive));
        const before = await unwrap(job.before);
        job.before = undefined;
        const patch = await createPatch(before, after, compressors);
        if (patch.length > NodeFS.statSync(NodePath.join(archivesDir, job.archive)).size / 2) {
          throw new Error(`${patch.length} bytes is too close to the full archive.`);
        }
        await verify(patch, before, scratch);
        // Renamed into place, so a killed run leaves no partial patch.
        NodeFS.writeFileSync(NodePath.join(scratch, "patch"), patch);
        NodeFS.renameSync(NodePath.join(scratch, "patch"), NodePath.join(outputDir, job.name));
        console.log(`Wrote ${job.name} (${patch.length} bytes).`);
      } catch (error) {
        console.log(`::warning::No ${job.name}: ${error.message}`);
      }
    }
  } finally {
    for (const compressor of compressors) compressor.stop();
    NodeFS.rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await main(process.argv.slice(2));
  // A download still running past the deadline must not hold up the release.
  process.exit(0);
}
