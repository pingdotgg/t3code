// @effect-diagnostics nodeBuiltinImport:off - Runs in electron-builder's Node afterPack hook.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

const prepareServerCompileCache: (context: AfterPackContext) => Promise<void> =
  NodeModule.createRequire(import.meta.url)("./prepare-server-compile-cache.cjs");

interface AfterPackContext {
  readonly appOutDir: string;
  readonly electronPlatformName: string;
  readonly packager: {
    readonly appInfo: { readonly id: string; readonly productFilename: string };
    readonly info: { readonly framework: { readonly version: string } };
  };
}

const MH_MAGIC_64 = 0xfeedfacf;
const FAT_MAGIC = 0xcafebabe;
const FAT_MAGIC_64 = 0xcafebabf;
const LC_UUID = 0x1b;
const MACH_HEADER_64_SIZE = 32;
const UUID_COMMAND_SIZE = 24;
const CPU_TYPES = new Map([
  [0x01000007, "x86_64"],
  [0x0100000c, "arm64"],
]);

// Electron ships one prebuilt executable to every app, and macOS Local Network privacy matches apps
// by executable UUID, so T3 Code inherits the permission of any other app on the same Electron
// release (Apple TN3179). The patch invalidates the executables' signatures, so it must follow the
// compile cache, which runs the app, and precede fuses and signing, which reseal it.
export default async function afterPack(context: AfterPackContext): Promise<void> {
  await prepareServerCompileCache(context);
  const { id, productFilename } = context.packager.appInfo;
  const electronVersion = context.packager.info.framework.version;
  const executables = await findElectronExecutables(context.appOutDir, productFilename);
  for (const executable of executables) {
    const original = await NodeFSP.readFile(executable);
    const { mode } = await NodeFSP.stat(executable);
    const seed = [id, NodePath.basename(executable), electronVersion].join("\0");
    let patched: Buffer;
    try {
      patched = assignMachOUuids(original, seed);
    } catch (cause) {
      throw new Error(`Could not assign a unique UUID to ${executable}`, { cause });
    }
    // macOS caches code signatures per inode, and the compile cache step just ran this one.
    await NodeFSP.rm(executable);
    await NodeFSP.writeFile(executable, patched, { mode });
    await NodeFSP.chmod(executable, mode);
  }
}

export async function findElectronExecutables(
  appOutDir: string,
  productFilename: string,
): Promise<string[]> {
  const contents = NodePath.join(appOutDir, `${productFilename}.app`, "Contents");
  const frameworks = NodePath.join(contents, "Frameworks");
  const helpers = (await NodeFSP.readdir(frameworks))
    .filter((name) => name.endsWith(".app"))
    .map((name) =>
      NodePath.join(frameworks, name, "Contents", "MacOS", NodePath.basename(name, ".app")),
    );
  if (helpers.length === 0) throw new Error(`No Electron helper apps in ${frameworks}`);
  return [NodePath.join(contents, "MacOS", productFilename), ...helpers];
}

/** Returns a copy with each slice's UUID derived from the seed and its CPU type. */
export function assignMachOUuids(original: Buffer, seed: string): Buffer {
  const binary = Buffer.from(original);
  for (const slice of readSlices(binary)) {
    const { cpu, subtype, uuid } = readSliceUuid(slice);
    const digest = NodeCrypto.createHash("sha256").update([seed, cpu, subtype].join("\0")).digest();
    // RFC 9562 version 8 (custom) and variant bits.
    digest[6] = (digest[6]! & 0x0f) | 0x80;
    digest[8] = (digest[8]! & 0x3f) | 0x80;
    digest.copy(uuid, 0, 0, uuid.length);
  }
  return binary;
}

// Slices and the UUIDs inside them are views into the same memory, so writes reach the binary.
function readSlices(binary: Buffer): Buffer[] {
  if (binary.length < 8) throw new Error("Not a Mach-O file: too short");
  const magic = binary.readUInt32BE(0);
  if (magic !== FAT_MAGIC && magic !== FAT_MAGIC_64) return [binary];
  const count = binary.readUInt32BE(4);
  const entrySize = magic === FAT_MAGIC ? 20 : 32;
  const headerEnd = 8 + count * entrySize;
  if (count === 0 || headerEnd > binary.length) throw new Error("Malformed universal header");
  const slices = Array.from({ length: count }, (_, index) => {
    const entry = 8 + index * entrySize;
    const [offset, size] =
      magic === FAT_MAGIC
        ? [binary.readUInt32BE(entry + 8), binary.readUInt32BE(entry + 12)]
        : [Number(binary.readBigUInt64BE(entry + 8)), Number(binary.readBigUInt64BE(entry + 16))];
    if (offset < headerEnd || offset + size > binary.length) {
      throw new Error(`Universal slice ${index} is out of bounds`);
    }
    return { offset, size };
  });
  const ordered = slices.toSorted((a, b) => a.offset - b.offset);
  for (const [index, slice] of ordered.entries()) {
    const previous = ordered[index - 1];
    if (previous && previous.offset + previous.size > slice.offset) {
      throw new Error("Universal slices overlap");
    }
  }
  return slices.map(({ offset, size }) => binary.subarray(offset, offset + size));
}

function readSliceUuid(slice: Buffer) {
  if (slice.length < MACH_HEADER_64_SIZE || slice.readUInt32LE(0) !== MH_MAGIC_64) {
    throw new Error("Not a 64-bit Mach-O executable");
  }
  const cpuType = slice.readUInt32LE(4);
  const cpu = CPU_TYPES.get(cpuType);
  if (cpu === undefined) throw new Error(`Unsupported Mach-O CPU type 0x${cpuType.toString(16)}`);
  const commandCount = slice.readUInt32LE(16);
  const commandsEnd = MACH_HEADER_64_SIZE + slice.readUInt32LE(20);
  if (commandsEnd > slice.length) throw new Error("Mach-O load commands are out of bounds");
  const uuids: Buffer[] = [];
  let offset = MACH_HEADER_64_SIZE;
  for (let index = 0; index < commandCount; index++) {
    if (offset + 8 > commandsEnd) throw new Error("Mach-O load commands are truncated");
    const command = slice.readUInt32LE(offset);
    const size = slice.readUInt32LE(offset + 4);
    if (size < 8 || offset + size > commandsEnd) {
      throw new Error(`Mach-O load command ${index} has invalid size ${size}`);
    }
    if (command === LC_UUID) {
      if (size !== UUID_COMMAND_SIZE) throw new Error(`LC_UUID has invalid size ${size}`);
      uuids.push(slice.subarray(offset + 8, offset + UUID_COMMAND_SIZE));
    }
    offset += size;
  }
  if (offset !== commandsEnd) {
    throw new Error("Mach-O load commands do not fill their declared size");
  }
  const [uuid] = uuids;
  if (uuid === undefined || uuids.length > 1) {
    throw new Error(`Expected one LC_UUID in the ${cpu} slice, found ${uuids.length}`);
  }
  return { cpu, subtype: slice.readUInt32LE(8), uuid };
}
