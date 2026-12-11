// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- Plain promise code driving JSZip, outside an Effect runtime.
import type JSZipType from "jszip";
// Use JSZip's browser bundle so neutral-platform bundlers (Nitro/Rolldown) skip Node readable-stream.
// @ts-expect-error -- jszip does not ship declaration files for its dist subpath
import JSZipBrowser from "jszip/dist/jszip.min.js";
import { checkZipDirectory } from "./zipDirectory.ts";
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

export async function boundedZip(
  bytes: ArrayBuffer,
  entryLimit = ARCHIVE_MAX_BYTES,
  limits: {
    maxFileBytes?: number;
    totalLimit?: number;
    xmlLimit?: number;
    ratioFloor?: number;
    markupLimit?: number;
    password?: string | undefined;
    maxEntries?: number;
    signal?: AbortSignal | undefined;
  } = {},
) {
  if (bytes.byteLength > (limits.maxFileBytes ?? ARCHIVE_MAX_BYTES))
    throw new ZipError({ code: "file-too-large" });
  const maxEntries = limits.maxEntries ?? ARCHIVE_MAX_ENTRIES;
  const { encrypted } = checkZipDirectory(bytes, maxEntries);
  if (encrypted) {
    if (limits.password === undefined) throw new ZipError({ code: "password-required" });
    const { readEncryptedZip } = await import("./encryptedZip.ts");
    return readEncryptedZip(bytes, limits.password, {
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
  }
  const { signal } = limits;
  signal?.throwIfAborted();
  const zip = await JSZip.loadAsync(bytes, { decodeFileName });
  signal?.throwIfAborted();
  const entries = Object.values(zip.files);
  if (entries.length > maxEntries) throw new ZipError({ code: "archive-too-many-entries" });
  const files = new Map<
    string,
    { bytes: Uint8Array<ArrayBuffer>; date: Date; directory: boolean }
  >();
  let total = 0;
  let markup = 0;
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
          total += chunk.length;
          length += chunk.length;
          // Word relationship targets can use arbitrary extensions, so count every part.
          if (limits.markupLimit !== undefined)
            for (const byte of chunk) if (byte === 0x3c) markup++;
          if (
            markup > (limits.markupLimit ?? Infinity) ||
            total > (limits.totalLimit ?? ARCHIVE_MAX_BYTES) ||
            total >
              Math.max(limits.ratioFloor ?? 0, Math.max(1, bytes.byteLength) * ARCHIVE_MAX_RATIO) ||
            length > entryLimit ||
            (isXmlEntry && length > (limits.xmlLimit ?? 8 * 1024 * 1024))
          ) {
            stop(new ZipError({ code: "archive-expanded-too-large" }));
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
    const content = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      content.set(chunk, offset);
      offset += chunk.length;
    }
    files.set(entry.name, { bytes: content, date: entry.date, directory: entry.dir });
  }
  return files;
}
