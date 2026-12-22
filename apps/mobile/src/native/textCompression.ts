interface NativeTextCompression {
  decompressText(data: Uint8Array): Promise<string | null>;
}

// Imported lazily: loading `expo` at module scope breaks Node tests that import the cache.
const nativeTextCompression = async () =>
  (await import("expo")).requireNativeModule<NativeTextCompression>("T3NativeControls");

export const decompressText = async (data: Uint8Array) =>
  (await nativeTextCompression()).decompressText(data);
