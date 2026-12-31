// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- Plain promise code driving JSZip, outside an Effect runtime.
import type JSZipType from "jszip";
// Use JSZip's browser bundle so neutral-platform bundlers (Nitro/Rolldown) skip Node readable-stream.
// @ts-expect-error -- jszip does not ship declaration files for its dist subpath
import JSZipBrowser from "jszip/dist/jszip.min.js";
import { checkZipDirectory, type ZipDirectoryEntry } from "./zipDirectory.ts";
import { ZipError } from "./zipError.ts";

const JSZip = JSZipBrowser as typeof JSZipType;

const CP437_HIGH_BYTES =
  "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒ" +
  "áíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐" +
  "└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀" +
  "αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// JSZip only calls this for names without the UTF-8 flag or a Unicode path field. Many
// archivers still write UTF-8 there, so CP437 (the ZIP spec's default) is the fallback;
// replacing invalid bytes instead would collapse distinct legacy names into one key.
function decodeFileName(name: string[] | Uint8Array) {
  const raw = Array.isArray(name) ? Uint8Array.from(name, (char) => char.charCodeAt(0)) : name;
  try {
    return utf8.decode(raw);
  } catch {
    return Array.from(raw, (byte) =>
      byte < 128 ? String.fromCharCode(byte) : CP437_HIGH_BYTES[byte - 128],
    ).join("");
  }
}

export const ARCHIVE_MAX_BYTES = 50 * 1024 * 1024;
export const ARCHIVE_ENTRY_MAX_BYTES = 10 * 1024 * 1024;
export const ARCHIVE_MAX_ENTRIES = 2048;
export const ARCHIVE_MAX_RATIO = 200;
const ABORT_CHECK_INTERVAL_MS = 50;
const INFLATE_CHUNK_BYTES = 16_384;
const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const UTF8_FLAG = 0x0800;
const ARRAY_INDEX_KEY = /^(?:0|[1-9]\d*)$/;

type ZipFilesMap = Map<string, { bytes: Uint8Array<ArrayBuffer>; date: Date; directory: boolean }>;

interface BoundedZipLimits {
  maxFileBytes?: number;
  totalLimit?: number;
  xmlLimit?: number;
  ratioFloor?: number;
  markupLimit?: number;
  password?: string | undefined;
  maxEntries?: number;
  signal?: AbortSignal | undefined;
}

interface ZipBudget {
  readonly entryLimit: number;
  readonly totalLimit: number;
  readonly xmlLimit: number;
  readonly ratioLimit: number;
  readonly markupLimit: number | undefined;
  total: number;
  markup: number;
}

interface ResolvedLocalEntry {
  readonly entry: ZipDirectoryEntry;
  readonly name: string;
  readonly directory: boolean;
  readonly dataStart: number;
}

function createZipBudget(
  archiveBytes: number,
  entryLimit: number,
  limits: BoundedZipLimits,
): ZipBudget {
  return {
    entryLimit,
    totalLimit: limits.totalLimit ?? ARCHIVE_MAX_BYTES,
    xmlLimit: limits.xmlLimit ?? 8 * 1024 * 1024,
    ratioLimit: Math.max(limits.ratioFloor ?? 0, Math.max(1, archiveBytes) * ARCHIVE_MAX_RATIO),
    markupLimit: limits.markupLimit,
    total: 0,
    markup: 0,
  };
}

function chargeChunk(
  budget: ZipBudget,
  chunk: Uint8Array,
  entryLength: number,
  isXmlEntry: boolean,
): number {
  const nextEntryLength = entryLength + chunk.length;
  budget.total += chunk.length;
  // Word relationship targets can use arbitrary extensions, so count every part.
  if (budget.markupLimit !== undefined) {
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] === 0x3c) budget.markup++;
    }
    if (budget.markup > budget.markupLimit) {
      throw new ZipError({ code: "archive-expanded-too-large" });
    }
  }
  if (
    budget.total > budget.totalLimit ||
    budget.total > budget.ratioLimit ||
    nextEntryLength > budget.entryLimit ||
    (isXmlEntry && nextEntryLength > budget.xmlLimit)
  ) {
    throw new ZipError({ code: "archive-expanded-too-large" });
  }
  return nextEntryLength;
}

function dosDateInUtc(packed: number): Date {
  return new Date(
    Date.UTC(
      ((packed >>> 25) & 0x7f) + 1980,
      ((packed >>> 21) & 0x0f) - 1,
      (packed >>> 16) & 0x1f,
      (packed >>> 11) & 0x1f,
      (packed >>> 5) & 0x3f,
      (packed & 0x1f) << 1,
    ),
  );
}

function isSafeLocalName(name: string): boolean {
  if (name.length === 0 || name === "__proto__" || ARRAY_INDEX_KEY.test(name)) {
    return false;
  }
  const parts = name.split("/");
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part === "." || part === ".." || (part === "" && i !== 0 && i !== parts.length - 1)) {
      return false;
    }
  }
  return true;
}

function resolveLocalEntries(
  bytes: ArrayBuffer,
  entries: readonly ZipDirectoryEntry[],
): ResolvedLocalEntry[] | null {
  const view = new DataView(bytes);
  const resolved: ResolvedLocalEntry[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const localOffset = entry.localHeaderOffset;
    if (
      localOffset + 30 > bytes.byteLength ||
      view.getUint32(localOffset, true) !== LOCAL_FILE_HEADER_SIGNATURE
    ) {
      return null;
    }
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const localNameStart = localOffset + 30;
    const dataStart = localNameStart + localNameLength + localExtraLength;
    const dataEnd = dataStart + entry.compSize;
    if (dataStart > dataEnd || dataEnd > bytes.byteLength) {
      return null;
    }
    const rawName = new Uint8Array(bytes, localNameStart, localNameLength);
    let name: string;
    if ((entry.flags & UTF8_FLAG) !== 0) {
      try {
        name = utf8.decode(rawName);
      } catch {
        return null;
      }
    } else {
      name = decodeFileName(rawName);
    }
    if (!isSafeLocalName(name)) {
      return null;
    }
    const directory = name.endsWith("/");
    if (entry.hasDirBit && !directory) {
      return null;
    }
    if (seen.has(name)) {
      return null;
    }
    seen.add(name);
    resolved.push({ entry, name, directory, dataStart });
  }
  return resolved;
}

function concatChunks(chunks: readonly Uint8Array<ArrayBuffer>[], length: number) {
  if (chunks.length === 1) {
    const only = chunks[0]!;
    return only.byteOffset === 0 && only.byteLength === only.buffer.byteLength
      ? only
      : only.slice();
  }
  const content = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    content.set(chunk, offset);
    offset += chunk.length;
  }
  return content;
}

const sizeMismatch = () => new Error("Bug : uncompressed data size mismatch");

async function inflateRawBounded(
  compressed: Uint8Array<ArrayBuffer>,
  expectedSize: number,
  budget: ZipBudget,
  isXmlEntry: boolean,
  signal: AbortSignal | undefined,
): Promise<Uint8Array<ArrayBuffer> | null> {
  let offset = 0;
  // One transform call inflates its whole input (deflate reaches ~1000x), so feed small slices.
  const source = new ReadableStream<Uint8Array<ArrayBuffer>>(
    {
      pull(controller) {
        if (offset >= compressed.byteLength) return controller.close();
        const end = Math.min(offset + INFLATE_CHUNK_BYTES, compressed.byteLength);
        controller.enqueue(compressed.subarray(offset, end));
        offset = end;
      },
    },
    { highWaterMark: 0 },
  );
  let inflate: DecompressionStream;
  try {
    inflate = new DecompressionStream("deflate-raw");
  } catch {
    return null;
  }
  const reader = source.pipeThrough(inflate, signal ? { signal } : {}).getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let length = 0;
  while (true) {
    let result: ReadableStreamReadResult<Uint8Array<ArrayBuffer>>;
    try {
      result = await reader.read();
    } catch {
      signal?.throwIfAborted();
      // Damaged or trailing deflate data: let JSZip report it as before.
      return null;
    }
    if (result.done) break;
    const chunk = result.value;
    try {
      if (length + chunk.length > expectedSize) {
        chargeChunk(budget, chunk, length, isXmlEntry);
        throw sizeMismatch();
      }
      length = chargeChunk(budget, chunk, length, isXmlEntry);
    } catch (cause) {
      void reader.cancel(cause).catch(() => undefined);
      throw cause;
    }
    chunks.push(chunk);
  }
  if (length !== expectedSize) throw sizeMismatch();
  return concatChunks(chunks, length);
}

async function tryNativeBoundedZip(
  bytes: ArrayBuffer,
  entries: readonly ZipDirectoryEntry[],
  entryLimit: number,
  limits: BoundedZipLimits,
): Promise<ZipFilesMap | null> {
  if (typeof DecompressionStream !== "function" || typeof ReadableStream !== "function")
    return null;
  const resolved = resolveLocalEntries(bytes, entries);
  if (resolved === null) return null;

  const { signal } = limits;
  const budget = createZipBudget(bytes.byteLength, entryLimit, limits);
  const files: ZipFilesMap = new Map();

  for (const item of resolved) {
    signal?.throwIfAborted();
    if (item.name.length > 1024) throw new ZipError({ code: "archive-path-too-long" });
    const date = dosDateInUtc(item.entry.dosTime);
    if (item.directory || item.entry.uncompSize === 0) {
      files.set(item.name, { bytes: new Uint8Array(0), date, directory: item.directory });
      continue;
    }

    const isXmlEntry = item.name.toLowerCase().endsWith(".xml");
    const raw = new Uint8Array(bytes, item.dataStart, item.entry.compSize);
    let content: Uint8Array<ArrayBuffer>;
    if (item.entry.method === 0) {
      chargeChunk(budget, raw, 0, isXmlEntry);
      content = raw.slice();
    } else {
      const inflated = await inflateRawBounded(
        raw,
        item.entry.uncompSize,
        budget,
        isXmlEntry,
        signal,
      );
      if (inflated === null) return null;
      content = inflated;
    }
    signal?.throwIfAborted();
    files.set(item.name, { bytes: content, date, directory: false });
  }
  return files;
}

function splitBackslashPaths(files: ZipFilesMap): ZipFilesMap {
  const split: ZipFilesMap = new Map(
    [...files].map(([path, file]) => {
      // JSZip and zip.js add `/` to a folder that already ends in `\`. The mobile apps skip empty
      // path parts, so `/a` would hide `a`. A name with content is a file.
      const name = path.replace(/\\\/$/, "/").replaceAll("\\", "/").replace(/^\/+/, "");
      return isSafeLocalName(name) && !(name.endsWith("/") && file.bytes.length > 0)
        ? [name, { ...file, directory: file.directory || name.endsWith("/") }]
        : [path, file];
    }),
  );
  // These names come from the local headers and can differ from the checked directory, so two of
  // them can become the same path.
  return split.size === files.size ? split : files;
}

export async function boundedZip(
  bytes: ArrayBuffer,
  entryLimit = ARCHIVE_MAX_BYTES,
  limits: BoundedZipLimits = {},
) {
  if (bytes.byteLength > (limits.maxFileBytes ?? ARCHIVE_MAX_BYTES))
    throw new ZipError({ code: "file-too-large" });
  const maxEntries = limits.maxEntries ?? ARCHIVE_MAX_ENTRIES;
  const {
    encrypted,
    entries: directoryEntries,
    backslashPaths,
  } = checkZipDirectory(bytes, maxEntries);
  if (encrypted) {
    if (limits.password === undefined) throw new ZipError({ code: "password-required" });
    const { readEncryptedZip } = await import("./encryptedZip.ts");
    const encryptedFiles = await readEncryptedZip(bytes, limits.password, {
      entryLimit,
      totalLimit: Math.min(
        limits.totalLimit ?? ARCHIVE_MAX_BYTES,
        Math.max(limits.ratioFloor ?? 0, bytes.byteLength * ARCHIVE_MAX_RATIO),
      ),
      xmlLimit: limits.xmlLimit ?? 8 * 1024 * 1024,
      markupLimit: limits.markupLimit,
      signal: limits.signal,
      decodeFileName,
    });
    return backslashPaths ? splitBackslashPaths(encryptedFiles) : encryptedFiles;
  }
  const { signal } = limits;
  signal?.throwIfAborted();
  if (directoryEntries !== null) {
    const nativeFiles = await tryNativeBoundedZip(bytes, directoryEntries, entryLimit, limits);
    if (nativeFiles !== null)
      return backslashPaths ? splitBackslashPaths(nativeFiles) : nativeFiles;
    signal?.throwIfAborted();
  }
  const zip = await JSZip.loadAsync(bytes, { decodeFileName });
  signal?.throwIfAborted();
  const entries = Object.values(zip.files);
  if (entries.length > maxEntries) throw new ZipError({ code: "archive-too-many-entries" });
  const files: ZipFilesMap = new Map();
  const budget = createZipBudget(bytes.byteLength, entryLimit, limits);
  let lastYield = Date.now();
  for (const entry of entries) {
    if (entry.name.length > 1024) throw new ZipError({ code: "archive-path-too-long" });
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    const isXmlEntry = entry.name.toLowerCase().endsWith(".xml");
    let length = 0;
    let yielding = false;
    await new Promise<void>((resolve, reject) => {
      const stream = (
        entry as JSZipType.JSZipObject & {
          internalStream(type: "uint8array"): JSZipType.JSZipStreamHelper<Uint8Array<ArrayBuffer>>;
        }
      ).internalStream("uint8array");
      let stopped = false;
      const stop = (cause: unknown) => {
        stopped = true;
        stream.pause();
        reject(cause);
      };
      stream
        .on("data", (chunk) => {
          if (stopped) return;
          // JSZip defers resume(), so a pause from an abort listener could be undone; check per chunk.
          if (signal?.aborted) return stop(signal.reason);
          try {
            length = chargeChunk(budget, chunk, length, isXmlEntry);
          } catch (cause) {
            stop(cause);
            return;
          }
          chunks.push(chunk);
          // React Native runs setImmediate as a microtask, so JSZip never yields and the UI
          // event that aborts could not run until every entry was inflated.
          if (signal && !yielding && Date.now() - lastYield > ABORT_CHECK_INTERVAL_MS) {
            yielding = true;
            stream.pause();
            setTimeout(() => {
              yielding = false;
              lastYield = Date.now();
              if (stopped) return;
              if (signal.aborted) stop(signal.reason);
              else stream.resume();
            }, 0);
          }
        })
        .on("error", reject)
        .on("end", resolve)
        .resume();
    });
    signal?.throwIfAborted();
    files.set(entry.name, {
      bytes: concatChunks(chunks, length),
      date: entry.date,
      directory: entry.dir,
    });
  }
  return backslashPaths ? splitBackslashPaths(files) : files;
}
