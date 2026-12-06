import type { ModelCompanionReader } from "./load.ts";

/**
 * Names the file's bytes, so pins placed on one revision can tell the file changed under them.
 * Plain-HTTP remote origins have no `crypto.subtle`, so they fall back to FNV-1a.
 */
export async function modelRevision(bytes: ArrayBuffer): Promise<string> {
  if (globalThis.crypto?.subtle) {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  let hash = 0x811c9dc5;
  for (const byte of new Uint8Array(bytes)) hash = Math.imul(hash ^ byte, 0x01000193);
  return `${bytes.byteLength}:${(hash >>> 0).toString(16)}`;
}

/**
 * Passes companion reads through to the loader and fingerprints each body it reads in full, so a
 * changed `.bin`, `.mtl` or texture changes the revision even when the model file did not.
 */
export function fingerprintModelCompanions(read: ModelCompanionReader | undefined) {
  const digests = new Map<string, string>();
  const reader: ModelCompanionReader | undefined =
    read &&
    (async (path, signal) => {
      const response = await read(path, signal);
      if (!response?.ok || !response.body) return response;
      const chunks: Uint8Array<ArrayBuffer>[] = [];
      const body = response.body.pipeThrough(
        new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
          transform(chunk, controller) {
            chunks.push(chunk);
            controller.enqueue(chunk);
          },
          async flush() {
            digests.set(path, await modelRevision(await new Blob(chunks).arrayBuffer()));
            chunks.length = 0;
          },
        }),
      );
      return new Response(body, { status: response.status, headers: response.headers });
    });
  /** The model's revision with every companion it read folded in. */
  const revision = async (fileRevision: string) =>
    digests.size === 0
      ? fileRevision
      : modelRevision(
          new TextEncoder().encode(JSON.stringify([fileRevision, ...[...digests].sort()])).buffer,
        );
  return { reader, revision };
}
