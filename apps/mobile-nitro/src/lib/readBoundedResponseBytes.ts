export async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
  abort: () => void,
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;
    let finished = false;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) {
          finished = true;
          break;
        }
        received += value.byteLength;
        if (received > maxBytes) {
          abort();
          return null;
        }
        chunks.push(value);
      }
    } finally {
      if (finished) reader.releaseLock();
      else void reader.cancel().catch(() => {});
    }
    const merged = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  return bytes.byteLength > maxBytes ? null : bytes;
}
