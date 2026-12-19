import * as Schema from "effect/Schema";

const encoder = new TextEncoder();

const Preview = Schema.Struct({
  body: Schema.optional(Schema.String),
  patch: Schema.optional(Schema.String),
  partial: Schema.Boolean,
  comments: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      author: Schema.String,
      body: Schema.String,
      createdAt: Schema.String,
      path: Schema.NullOr(Schema.String),
    }),
  ),
});
export type Preview = typeof Preview.Type;
const Entry = Schema.Struct({ key: Schema.String, version: Schema.String, preview: Preview });
export type PreviewEntry = typeof Entry.Type;
const decode = Schema.decodeSync(Schema.fromJsonString(Schema.Array(Entry)));

export const SealedPreviews = Schema.Struct({
  iv: Schema.Uint8ArrayFromBase64,
  data: Schema.Uint8ArrayFromBase64,
});
type SealedPreviews = typeof SealedPreviews.Type;

// Leave room for base64 and the envelope below the 4 MiB query payload limit.
export const PREVIEW_BYTES = 2_950_000;

export function payloadSize(value: unknown) {
  return encoder.encode(JSON.stringify(value)).length;
}

// The query store accepts JSON. Keep the non-exportable key as a structured clone
// in a separate browser store, shared by tabs but never serialized into the payload.
async function deviceKey() {
  const candidate = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("t3code:inbox-preview-key", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("keys");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise<CryptoKey>((resolve, reject) => {
      const tx = database.transaction("keys", "readwrite");
      const store = tx.objectStore("keys");
      const read = store.get("device");
      let key = candidate;
      tx.onabort = () => reject(tx.error);
      tx.oncomplete = () => resolve(key);
      read.onsuccess = () => {
        if (read.result instanceof CryptoKey) key = read.result;
        else store.put(candidate, "device");
      };
    });
  } finally {
    database.close();
  }
}

export function canSaveInboxPreviews() {
  try {
    return Boolean(globalThis.crypto?.subtle && globalThis.indexedDB);
  } catch {
    return false;
  }
}

export async function sealPreviews(
  scope: string,
  previews: readonly PreviewEntry[],
): Promise<SealedPreviews | null> {
  if (!previews.length || !canSaveInboxPreviews()) return null;
  const payload = encoder.encode(JSON.stringify(previews));
  if (payload.byteLength > PREVIEW_BYTES) return null;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(scope) },
    await deviceKey(),
    payload,
  );
  return { iv, data: new Uint8Array(data) };
}

export async function unsealPreviews(
  scope: string,
  sealed: SealedPreviews,
): Promise<readonly PreviewEntry[]> {
  if (!canSaveInboxPreviews()) return [];
  const bytes = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: new Uint8Array(sealed.iv),
      additionalData: encoder.encode(scope),
    },
    await deviceKey(),
    new Uint8Array(sealed.data),
  );
  if (bytes.byteLength > PREVIEW_BYTES) return [];
  return decode(new TextDecoder().decode(bytes));
}
