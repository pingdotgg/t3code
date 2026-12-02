// @effect-diagnostics nodeBuiltinImport:off -- File descriptors and streams are required by ASAR and Mach-O tooling.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeUtil from "node:util";
import { getRawHeader, uncache } from "@electron/asar";

export const hostBundlePath = "Helpers/Y3 Computer Use Host.app";
export const hostManifestKey = "Y3ComputerUseManifest";
export const backendManifestPath = "apps/desktop/dist-electron/backend-manifest.json";
export const macElectronFuses = {
  runAsNode: false,
  enableNodeCliInspectArguments: false,
  enableNodeOptionsEnvironmentVariable: false,
  onlyLoadAppFromAsar: true,
  enableEmbeddedAsarIntegrityValidation: true,
};

const run = NodeUtil.promisify(NodeChildProcess.execFile);

export interface ClosureManifest {
  readonly version: 1;
  readonly entries: Readonly<Record<string, string>>;
}

export async function closureFiles(root: string, includes: readonly string[]): Promise<string[]> {
  const files: string[] = [];
  async function visit(relative: string) {
    const file = NodePath.join(root, relative);
    const stat = await NodeFSP.lstat(file);
    if (stat.isDirectory()) {
      for (const name of await NodeFSP.readdir(file)) await visit(`${relative}/${name}`);
    } else if (stat.isFile()) {
      files.push(relative);
    } else {
      throw new Error(`Invalid closure file: ${relative}`);
    }
  }
  for (const relative of includes) {
    const parents = relative.split("/");
    parents.pop();
    let directory = root;
    for (const parent of parents) {
      directory = NodePath.join(directory, parent);
      if (!(await NodeFSP.lstat(directory)).isDirectory())
        throw new Error(`Invalid closure directory: ${directory}`);
    }
    await visit(relative);
  }
  return files.sort();
}

export async function createClosureManifest(
  root: string,
  includes: readonly string[],
): Promise<ClosureManifest> {
  const entries: [string, string][] = [];
  for (const relative of await closureFiles(root, includes)) {
    const hash = NodeCrypto.createHash("sha256");
    for await (const chunk of NodeFS.createReadStream(NodePath.join(root, relative)))
      hash.update(chunk);
    entries.push([relative, hash.digest("hex")]);
  }
  return { version: 1, entries: Object.fromEntries(entries) };
}

const backendClosure = ["runtime/node", "node-sidecar"];
const hostResources = `${hostBundlePath}/Contents/Resources`;
const hostClosure = ["Resources/runtime/node", hostResources];

export async function isMachO(file: string): Promise<boolean> {
  const fd = await NodeFSP.open(file, "r");
  try {
    const bytes = Buffer.alloc(4);
    if ((await fd.read(bytes)).bytesRead !== bytes.length) return false;
    const magic = bytes.readUInt32BE();
    if ([0xcafebabe, 0xcafebabf, 0xbebafeca, 0xbfbafeca].includes(magic)) {
      // Java class files use the same magic as universal Mach-O binaries.
      return (await run("/usr/bin/file", ["-b", file])).stdout.startsWith(
        "Mach-O universal binary",
      );
    }
    return [0xfeedfacf, 0xcffaedfe, 0xfeedface, 0xcefaedfe].includes(magic);
  } finally {
    await fd.close();
  }
}

const asarBlockSize = 4 * 1024 * 1024;
const maxPackedFileSize = 0x7fffffff;
const plistAsarKey = "ElectronAsarIntegrity.Resources/app\\.asar";
const sha256 = (data: Buffer | string) =>
  NodeCrypto.createHash("sha256").update(data).digest("hex");
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

async function packBackendManifest(archive: string, manifest: string) {
  const { header, headerSize } = getRawHeader(archive);
  const dataStart = 8 + headerSize;
  const { size, mode } = await NodeFSP.stat(archive);
  const data = Buffer.from(manifest);
  const name = NodePath.posix.basename(backendManifestPath);
  let directory = header;
  for (const part of NodePath.posix.dirname(backendManifestPath).split("/")) {
    const entry = directory.files[part];
    if (!entry || !("files" in entry) || ("unpacked" in entry && entry.unpacked))
      throw new Error(`Missing packed directory for ${backendManifestPath}: ${part}`);
    directory = entry;
  }
  let payloadEnd = size;
  if (Object.hasOwn(directory.files, name)) {
    const existing = directory.files[name];
    if (!existing || "files" in existing || "link" in existing || existing.unpacked) {
      throw new Error(`Unexpected existing non-packed ${backendManifestPath}`);
    }
    const existingOffset = Number(existing.offset);
    if (
      Number.isSafeInteger(existingOffset) &&
      existingOffset >= 0 &&
      Number.isSafeInteger(existing.size) &&
      existing.size >= 0 &&
      dataStart + existingOffset + existing.size === size
    ) {
      payloadEnd = dataStart + existingOffset;
    }
  }
  // Keep payload-relative offsets and metadata intact. ASAR 4.3.0's stream packer can hash
  // same-named files from the working directory instead of the supplied streams.
  directory.files[name] = {
    offset: String(payloadEnd - dataStart),
    size: data.length,
    executable: false,
    unpacked: false,
    integrity: {
      algorithm: "SHA256",
      hash: sha256(data),
      blockSize: asarBlockSize,
      blocks: Array.from({ length: Math.max(1, Math.ceil(data.length / asarBlockSize)) }, (_, i) =>
        sha256(data.subarray(i * asarBlockSize, (i + 1) * asarBlockSize)),
      ),
    },
  };
  const json = Buffer.from(JSON.stringify(header));
  // ASAR starts with a Pickle containing the next Pickle's size, then a Pickle string padded to 4 bytes.
  const prefix = Buffer.alloc(16 + Math.ceil(json.length / 4) * 4);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(prefix.length - 8, 4);
  prefix.writeUInt32LE(prefix.length - 12, 8);
  prefix.writeUInt32LE(json.length, 12);
  json.copy(prefix, 16);
  const work = await NodeFSP.mkdtemp(NodePath.join(NodePath.dirname(archive), ".seal-"));
  try {
    const output = NodePath.join(work, "app.asar");
    await NodeStreamPromises.pipeline(
      (async function* () {
        yield prefix;
        if (payloadEnd > dataStart) {
          yield* NodeFS.createReadStream(archive, { start: dataStart, end: payloadEnd - 1 });
        }
        yield data;
      })(),
      NodeFS.createWriteStream(output, { mode }),
    );
    await NodeFSP.rename(output, archive);
    uncache(archive);
    return sha256(json);
  } finally {
    await NodeFSP.rm(work, { recursive: true, force: true });
  }
}

export async function verifyAsarArchiveIntegrity(appPath: string) {
  const contents = NodePath.join(appPath, "Contents");
  const archive = NodePath.join(contents, "Resources/app.asar");
  const { header, headerSize, headerString } = getRawHeader(archive);
  const headerHash = sha256(headerString);
  const invalid = (path: string, reason: string) =>
    new Error(`ASAR integrity failed for ${path}: ${reason}`);
  const { stdout } = await run("/usr/bin/plutil", [
    "-extract",
    plistAsarKey,
    "json",
    "-o",
    "-",
    NodePath.join(contents, "Info.plist"),
  ]);
  const seal: unknown = JSON.parse(stdout);
  if (!isObject(seal) || seal.algorithm !== "SHA256" || seal.hash !== headerHash) {
    throw invalid("app.asar", "header does not match Info.plist");
  }

  await using fd = await NodeFSP.open(archive, "r");
  const { size } = await fd.stat();
  const dataStart = 8 + headerSize;
  const buffer = Buffer.allocUnsafe(asarBlockSize);
  const required = new Map<string, string>();
  async function verifyDirectory(directory: typeof header, prefix: string) {
    for (const [name, entry] of Object.entries(directory.files)) {
      const path = `${prefix}${name}`;
      if ("files" in entry) {
        await verifyDirectory(entry, `${path}/`);
        continue;
      }
      if ("link" in entry || entry.unpacked) continue;
      const offset = Number(entry.offset);
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        !Number.isSafeInteger(entry.size) ||
        entry.size < 0 ||
        entry.size > maxPackedFileSize ||
        offset > size - dataStart - entry.size
      ) {
        throw invalid(path, "invalid payload bounds");
      }
      const integrity = entry.integrity;
      const baseBlocks = Math.ceil(entry.size / asarBlockSize);
      const validBlockCount =
        integrity &&
        (entry.size === 0
          ? integrity.blocks.length === 0 || integrity.blocks.length === 1
          : entry.size % asarBlockSize === 0
            ? integrity.blocks.length === baseBlocks || integrity.blocks.length === baseBlocks + 1
            : integrity.blocks.length === baseBlocks);
      if (
        !integrity ||
        integrity.algorithm !== "SHA256" ||
        integrity.blockSize !== asarBlockSize ||
        !validBlockCount
      ) {
        throw invalid(path, "invalid integrity metadata");
      }
      const whole = NodeCrypto.createHash("sha256");
      const json: Buffer[] | undefined =
        path === "package.json" || path === backendManifestPath ? [] : undefined;
      for (const [i, expected] of integrity.blocks.entries()) {
        const relative = i * integrity.blockSize;
        const length = Math.min(integrity.blockSize, entry.size - relative);
        for (let read = 0; read < length;) {
          const { bytesRead } = await fd.read(
            buffer,
            read,
            length - read,
            dataStart + offset + relative + read,
          );
          if (bytesRead === 0) throw invalid(path, `truncated block ${i}`);
          read += bytesRead;
        }
        const block = buffer.subarray(0, length);
        if (sha256(block) !== expected) throw invalid(path, `block ${i} hash mismatch`);
        whole.update(block);
        json?.push(Buffer.from(block));
      }
      if (whole.digest("hex") !== integrity.hash) throw invalid(path, "file hash mismatch");
      if (json) required.set(path, Buffer.concat(json).toString("utf8"));
    }
  }
  await verifyDirectory(header, "");
  function parseRequired(path: string) {
    const text = required.get(path);
    if (text === undefined) throw invalid(path, "missing packed file");
    try {
      const json: unknown = JSON.parse(text);
      if (isObject(json)) return { json, text };
    } catch (cause) {
      throw new Error(invalid(path, "invalid JSON").message, { cause });
    }
    throw invalid(path, "expected a JSON object");
  }
  parseRequired("package.json");
  const { json, text: backendManifest } = parseRequired(backendManifestPath);
  if (
    json.version !== 1 ||
    !isObject(json.entries) ||
    !Object.hasOwn(json.entries, "runtime/node") ||
    !Object.hasOwn(json.entries, "node-sidecar/apps/server/dist/bin.mjs") ||
    !Object.entries(json.entries).every(
      ([path, hash]) =>
        !/[\\\u0000-\u001f\u007f]/u.test(path) &&
        path.split("/").every((part) => part !== "" && part !== "." && part !== "..") &&
        typeof hash === "string" &&
        /^[0-9a-f]{64}$/u.test(hash),
    )
  ) {
    throw invalid(backendManifestPath, "invalid backend manifest");
  }
  return { headerHash, backendManifest };
}

export async function signAndSealMacClosures(input: {
  readonly contents: string;
  readonly hasHost: boolean;
  readonly signInner: (file: string, runtime: boolean) => Promise<void>;
  readonly signHost: (host: string) => Promise<void>;
  readonly signOuter: () => Promise<void>;
}) {
  const { contents, hasHost, signInner, signHost, signOuter } = input;
  const resources = NodePath.join(contents, "Resources");
  const archive = NodePath.join(resources, "app.asar");
  const mainPlist = NodePath.join(contents, "Info.plist");
  const host = NodePath.join(contents, hostBundlePath);
  const hostPlist = NodePath.join(host, "Contents/Info.plist");

  for (const relative of await closureFiles(resources, backendClosure)) {
    const file = NodePath.join(resources, relative);
    if (await isMachO(file)) await signInner(file, relative === "runtime/node");
  }
  if (hasHost) {
    for (const relative of await closureFiles(contents, [hostResources])) {
      const file = NodePath.join(contents, relative);
      if (await isMachO(file)) await signInner(file, false);
    }
  }
  const backend = await createClosureManifest(resources, backendClosure);
  if (
    !backend.entries["runtime/node"] ||
    !backend.entries["node-sidecar/apps/server/dist/bin.mjs"]
  ) {
    throw new Error("Missing macOS backend entry points");
  }
  const backendManifest = JSON.stringify(backend);
  const hash = await packBackendManifest(archive, backendManifest);
  try {
    await run("/usr/bin/plutil", [
      "-replace",
      plistAsarKey,
      "-json",
      JSON.stringify({ algorithm: "SHA256", hash }),
      mainPlist,
    ]);
  } catch {
    await run("/usr/bin/plutil", [
      "-insert",
      "ElectronAsarIntegrity",
      "-json",
      JSON.stringify({ "Resources/app.asar": { algorithm: "SHA256", hash } }),
      mainPlist,
    ]);
  }
  const hostManifest = hasHost
    ? JSON.stringify(await createClosureManifest(contents, hostClosure))
    : undefined;
  if (hostManifest) {
    await run("/usr/bin/plutil", ["-replace", hostManifestKey, "-string", hostManifest, hostPlist]);
    await signHost(host);
  }
  await signOuter();
  const verified = await verifyAsarArchiveIntegrity(NodePath.dirname(contents));

  const readPlist = async (file: string, key: string) =>
    (
      await run("/usr/bin/plutil", ["-extract", key, "raw", "-n", "-o", "-", file], {
        maxBuffer: 8_000_000,
      })
    ).stdout;
  if (
    backendManifest !== verified.backendManifest ||
    backendManifest !== JSON.stringify(await createClosureManifest(resources, backendClosure)) ||
    hash !== verified.headerHash ||
    (hostManifest !== undefined &&
      (hostManifest !== (await readPlist(hostPlist, hostManifestKey)) ||
        hostManifest !== JSON.stringify(await createClosureManifest(contents, hostClosure))))
  ) {
    throw new Error(
      "MANIFEST_INTEGRITY_FAILED: a sealed macOS execution closure changed during signing",
    );
  }
}
