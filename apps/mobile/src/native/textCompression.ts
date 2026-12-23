interface NativeTextCompression {
  compressText(text: string): Promise<Uint8Array>;
  decompressText(data: Uint8Array): Promise<string | null>;
}

// Imported lazily: loading `expo` at module scope breaks Node tests that import the cache.
const nativeTextCompression = async () =>
  (await import("expo")).requireNativeModule<NativeTextCompression>("T3NativeControls");

export const compressText = async (text: string) =>
  (await nativeTextCompression()).compressText(text);
/** Null when the data is damaged. */
export const decompressText = async (data: Uint8Array) => {
  const native = await nativeTextCompression();
  return native.decompressText(data).catch(() => null);
};
