import { trackDownload } from "@t3tools/client-runtime/download-progress";
import { filePreviewResponseSize } from "@t3tools/client-runtime/file-preview";
import { createCsvPreviewDetector, parseDelimitedPreview } from "@t3tools/shared/delimitedPreview";
import {
  createLegacyTextEncodingDetector,
  FILE_TEXT_SAMPLE_BYTES,
  filePreviewEncoding,
  type LegacyTextEncoding,
} from "@t3tools/shared/filePreview";
import {
  LARGE_TEXT_MAX_BYTES,
  LARGE_TEXT_MAX_ROWS,
  LARGE_TEXT_MAX_COLUMNS,
  PREVIEW_PAGE_ROWS,
  type TextPreviewRequest,
  type TextPreviewResult,
} from "./largeTextProtocol";
import { PreviewError, previewFailure } from "./previewFailure";

const chunks: { start: number; blob: Blob }[] = [];
const offsets: Float64Array[] = [new Float64Array(65536)];
let entries = 1;
let size = 0;
let downloaded = 0;
let delimiter: "," | ";" | "\t" | null = null;
let complete = false;
let columns = 1;
// Row and field boundary bytes (\n, \r, \t, ",", ";", '"') never occur inside a GB18030 or
// CP949 character (trail bytes are 0x30-0x39 or 0x40-0xFE), so each page decodes alone.
let encoding: "utf-8" | LegacyTextEncoding = "utf-8";
// Sent or asked for so far; they are sent again when more bytes change the encoding.
const wantedPages = new Set<number>();
const MAX_RECORD_BYTES = 1024 * 1024;
function reply(value: TextPreviewResult) {
  self.postMessage(value, { transfer: [] });
}
function meta() {
  reply({
    type: "meta",
    count: entries - 1,
    columns: Math.min(LARGE_TEXT_MAX_COLUMNS, columns),
    columnsTruncated: columns > LARGE_TEXT_MAX_COLUMNS,
    complete,
    sizeBytes: downloaded,
  });
}
function at(index: number) {
  return offsets[index >>> 16]![index & 65535]!;
}
function set(index: number, value: number) {
  offsets[index >>> 16] ??= new Float64Array(65536);
  offsets[index >>> 16]![index & 65535] = value;
}
async function read(start: number, end: number, as = encoding) {
  let low = 0;
  let high = chunks.length;
  while (low + 1 < high) {
    const mid = (low + high) >>> 1;
    if (chunks[mid]!.start <= start) low = mid;
    else high = mid;
  }
  const parts: Blob[] = [];
  for (let i = low; i < chunks.length; i++) {
    const part = chunks[i]!;
    if (part.start >= end) break;
    parts.push(part.blob.slice(Math.max(0, start - part.start), end - part.start));
  }
  const bytes = await new Blob(parts).arrayBuffer();
  try {
    return new TextDecoder(as, { fatal: true, ignoreBOM: start > 0 }).decode(bytes);
  } catch {
    throw new PreviewError({ code: "text-not-utf8" });
  }
}
async function page(index: number) {
  const start = index * PREVIEW_PAGE_ROWS;
  const end = Math.min(entries - 1, start + PREVIEW_PAGE_ROWS);
  if (start >= end) return;
  wantedPages.add(index);
  const as = encoding;
  const text = await read(at(start), at(end), as);
  if (as !== encoding) return page(index);
  const rows = delimiter
    ? parseDelimitedPreview(text, delimiter, {
        maxRows: PREVIEW_PAGE_ROWS,
        maxColumns: LARGE_TEXT_MAX_COLUMNS,
        maxCellLength: MAX_RECORD_BYTES,
        detectCsv: false,
        stripBom: false,
      }).rows
    : text
        .replace(/\r?\n$|\r$/, "")
        .split(/\r\n|\n|\r/)
        .map((line) => [line]);
  reply({ type: "page", index, rows });
}

function decodeUtf16Chunk(decoder: TextDecoder, bytes?: Uint8Array<ArrayBuffer>) {
  try {
    return decoder.decode(bytes, { stream: bytes !== undefined });
  } catch {
    throw new PreviewError({ code: "text-not-utf8" });
  }
}

// The row index scans single-byte delimiters. Transcode UTF-16 before CSV detection
// and indexing, keeping the original byte count for transfer limits and completeness.
async function* textChunks(
  reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>,
  limit: number,
  onChunk: (size: number) => void,
) {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let length = 0;
  while (length < FILE_TEXT_SAMPLE_BYTES) {
    const next = await reader.read();
    if (next.done) break;
    parts.push(next.value);
    length += next.value.length;
    onChunk(length);
  }
  if (!parts.length) return;
  const prefix =
    parts.length === 1 ? parts[0]! : new Uint8Array(await new Blob(parts).arrayBuffer());
  parts.length = 0;
  const detected = filePreviewEncoding(prefix);
  if (detected === "binary") throw new PreviewError({ code: "text-binary" });
  // Keep the BOM here. The first page and Copy each strip it when reading the index.
  const decoder =
    detected === "utf-8" ? null : new TextDecoder(detected, { fatal: true, ignoreBOM: true });
  const encoder = new TextEncoder();
  let chunk = prefix;
  while (true) {
    downloaded += chunk.length;
    if (downloaded > limit) throw new PreviewError({ code: "document-too-large" });
    if (decoder) {
      const text = decodeUtf16Chunk(decoder, chunk);
      if (text) yield encoder.encode(text);
    } else if (chunk.length) yield chunk;
    const next = await reader.read();
    if (next.done) break;
    chunk = next.value;
    onChunk(downloaded + chunk.length);
  }
  if (decoder) decodeUtf16Chunk(decoder);
}

async function open(input: Extract<TextPreviewRequest, { type: "open" }>) {
  delimiter = input.delimiter;
  const limit = input.allowLargeFile ? Infinity : LARGE_TEXT_MAX_BYTES;
  if (input.sizeBytes !== undefined && input.sizeBytes > limit)
    throw new PreviewError({ code: "document-too-large", sizeBytes: input.sizeBytes });
  let response =
    input.sizeBytes === 0
      ? new Response(new Blob([]))
      : input.text !== undefined
        ? new Response(new Blob([input.text]))
        : await fetch(input.src!, {
            headers: input.allowLargeFile ? {} : { Range: `bytes=0-${limit}` },
            cache: "no-store",
          });
  if (!response.ok) void response.body?.cancel().catch(() => undefined);
  if (response.status === 416 && response.headers.get("content-range") === "bytes */0") {
    response = new Response(new Blob([]));
  }
  if (response.status === 413) throw new PreviewError({ code: "document-too-large" });
  if (!response.ok || !response.body) throw new PreviewError({ code: "document-unavailable" });
  const total = filePreviewResponseSize(response);
  if (total !== undefined && total > limit) {
    void response.body.cancel().catch(() => undefined);
    throw new PreviewError({ code: "document-too-large", sizeBytes: total });
  }
  const reader = response.body.getReader();
  const meter =
    input.src && !input.src.startsWith("blob:")
      ? trackDownload(
          undefined,
          (progress) => reply({ type: "progress", progress }),
          total ?? input.sizeBytes,
        )
      : undefined;
  const stream = textChunks(reader, limit, (size) => meter?.update(size));
  let state = 0;
  let fieldStart = true;
  let cr = false;
  let rowColumns = 1;
  let first = false;
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  let legacy: ReturnType<typeof createLegacyTextEncodingDetector> | undefined;
  const checkEncoding = async (value?: Uint8Array) => {
    if (legacy) {
      if (value) legacy.push(value);
    } else {
      try {
        utf8.decode(value, { stream: value !== undefined });
        return;
      } catch {
        legacy = createLegacyTextEncodingDetector();
        for (const chunk of chunks) legacy.push(new Uint8Array(await chunk.blob.arrayBuffer()));
      }
    }
    const next = legacy.encoding();
    if (next === encoding) return;
    encoding = next;
    for (const index of wantedPages) await page(index);
  };
  let bom = 0;
  try {
    let prefix: Uint8Array<ArrayBuffer> | undefined;
    if (delimiter === ",") {
      const parts: Uint8Array<ArrayBuffer>[] = [];
      const detector = createCsvPreviewDetector();
      const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
      let length = 0;
      let detected: "," | ";" | undefined;
      while (length <= 1024 * 1024 && detected === undefined) {
        const next = await stream.next();
        if (next.done) {
          detected = detector.push(decoder.decode()) ?? detector.finish(!input.truncated);
          break;
        }
        parts.push(next.value);
        length += next.value.length;
        detected = detector.push(decoder.decode(next.value, { stream: true }));
      }
      prefix = new Uint8Array(await new Blob(parts).arrayBuffer());
      delimiter = detected ?? detector.finish(false);
    }
    const separator = delimiter?.charCodeAt(0);
    while (true) {
      const next = prefix ? { value: prefix, done: false as const } : await stream.next();
      prefix = undefined;
      if (next.done) break;
      const value = next.value;
      chunks.push({ start: size, blob: new Blob([value]) });
      await checkEncoding(value);
      for (let i = 0; i < value.length; i++) {
        // Past the BOM, check the record limit once per run of ordinary bytes.
        if (
          !cr &&
          state < 2 &&
          size + i >= 3 &&
          (state === 1 || value[i]! > 13 || value[i] === separator)
        ) {
          const lastAllowed = at(entries - 1) + MAX_RECORD_BYTES - size;
          if (state === 1) {
            for (;;) {
              while (i < value.length && value[i] !== 34 && value[i] !== 0) i++;
              if (i + 2 >= value.length || value[i] !== 34) break;
              if (value[i + 1] === 34) i += 2;
              else if (value[i + 1] === separator && value[i + 2] === 34) {
                rowColumns++;
                i += 3;
              } else break;
            }
          } else if (separator === undefined) {
            while (i < value.length && value[i]! > 13) i++;
          } else {
            const len = value.length;
            const sep = separator;
            for (;;) {
              const start = i;
              let b = 0;
              while (i < len && (b = value[i]!) > 13 && b !== sep && b !== 34) i++;
              if (i < len && b === sep) {
                rowColumns++;
                fieldStart = true;
                i++;
                continue;
              }
              if (i > start) fieldStart = false;
              break;
            }
          }
          if (i - 1 > lastAllowed) throw new PreviewError({ code: "text-line-too-long" });
          if (i === value.length) break;
        }
        const byte = value[i]!;
        const pos = size + i;
        if (pos === bom && byte === [239, 187, 191][pos]) {
          bom++;
          continue;
        }
        // EF or EF BB without the rest of the UTF-8 BOM is the start of the first field's text.
        if (bom > 0 && bom < 3) {
          bom = 3;
          fieldStart = false;
        }
        if (byte === 0) throw new PreviewError({ code: "text-binary" });
        if (pos - at(entries - 1) > MAX_RECORD_BYTES)
          throw new PreviewError({ code: "text-line-too-long" });
        if (cr) {
          cr = false;
          if (byte === 10) {
            set(entries - 1, pos + 1);
            continue;
          }
        }
        if (delimiter) {
          if (state === 1) {
            if (byte === 34) state = 2;
            continue;
          }
          if (state === 2) {
            if (byte === 34) {
              state = 1;
              continue;
            }
            state = 0;
          }
          if (byte === 34 && fieldStart) {
            state = 1;
            fieldStart = false;
            continue;
          }
          if (byte === separator) {
            rowColumns++;
            fieldStart = true;
            continue;
          }
        }
        if (byte === 10 || byte === 13) {
          if (delimiter && entries === 1 && fieldStart && rowColumns === 1) {
            // Move the table's start offset while retaining the original bytes for Copy.
            set(0, pos + 1);
          } else {
            if (entries > LARGE_TEXT_MAX_ROWS)
              throw new PreviewError({ code: "text-too-many-rows" });
            set(entries++, pos + 1);
            columns = Math.max(columns, rowColumns);
          }
          rowColumns = 1;
          fieldStart = true;
          cr = byte === 13;
        } else fieldStart = false;
      }
      size += value.length;
      if (!first && entries > 1) {
        meta();
        await page(0);
        first = true;
      }
    }
    await checkEncoding();
    if (total !== undefined && downloaded !== total)
      throw new PreviewError({ code: "text-download-incomplete" });
    if (size > at(entries - 1)) {
      if (size - at(entries - 1) > MAX_RECORD_BYTES)
        throw new PreviewError({ code: "text-line-too-long" });
      if (entries > LARGE_TEXT_MAX_ROWS) throw new PreviewError({ code: "text-too-many-rows" });
      set(entries++, size);
      columns = Math.max(columns, rowColumns);
    }
    complete = true;
    meta();
    await page(0);
  } finally {
    meter?.stop();
    void reader.cancel().catch(() => undefined);
  }
}
self.addEventListener("message", (event: MessageEvent<TextPreviewRequest>) => {
  const input = event.data;
  void (
    input.type === "open"
      ? open(input)
      : input.type === "page"
        ? page(input.index)
        : complete
          ? read(0, size).then((text) => reply({ type: "copy", text }))
          : Promise.reject(new PreviewError({ code: "text-copy-before-loaded" }))
  ).catch((cause: unknown) =>
    reply({
      type: "error",
      operation: input.type,
      ...previewFailure(cause, "read-failed"),
    }),
  );
});
