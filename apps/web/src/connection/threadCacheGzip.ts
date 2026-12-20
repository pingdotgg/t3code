export const THREAD_CACHE_COMPRESSION_MIN_CHARS = 1024;
const THREAD_CACHE_MAX_DECOMPRESSED_BYTES = 16 * 1024 * 1024;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export function isGzipPayload(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

export async function compressGzipOnThisThread(
  payload: string,
): Promise<Uint8Array<ArrayBuffer> | string> {
  if (
    payload.length < THREAD_CACHE_COMPRESSION_MIN_CHARS ||
    typeof CompressionStream !== "function"
  ) {
    return payload;
  }
  const input = utf8Encoder.encode(payload);
  const stream = new CompressionStream("gzip");
  const writer = stream.writable.getWriter();
  const writeDone = writer.write(input).then(() => writer.close());
  writeDone.catch(() => undefined);
  const outputBuffer = await new Response(stream.readable).arrayBuffer();
  await writeDone;
  const compressed = new Uint8Array(outputBuffer);
  return compressed.byteLength < input.byteLength ? compressed : payload;
}

export async function decompressGzipOnThisThread(bytes: Uint8Array): Promise<string> {
  if (!isGzipPayload(bytes)) {
    throw new Error("Invalid gzip thread cache header.");
  }
  if (typeof DecompressionStream !== "function") {
    throw new Error("DecompressionStream is unavailable.");
  }
  const stream = new DecompressionStream("gzip");
  const writer = stream.writable.getWriter();
  const input = new Uint8Array(bytes.byteLength);
  input.set(bytes);
  // A single write can inflate its entire input before the reader checks the output cap.
  const writeDone = (async () => {
    const chunkSize = 8 * 1024;
    for (let offset = 0; offset < input.length; offset += chunkSize) {
      await writer.write(input.subarray(offset, offset + chunkSize));
    }
    await writer.close();
  })();
  writeDone.catch(() => undefined);
  const reader = stream.readable.getReader();
  const chunks: Array<Uint8Array> = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > THREAD_CACHE_MAX_DECOMPRESSED_BYTES) {
        await reader.cancel();
        throw new Error("Compressed thread cache exceeds maximum decompressed size.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  await writeDone;
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return utf8Decoder.decode(combined);
}
