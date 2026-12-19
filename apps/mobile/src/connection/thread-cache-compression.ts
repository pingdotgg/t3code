const THREAD_CACHE_COMPRESSION_MIN_CHARS = 1024;
const utf8Encoder = new TextEncoder();

interface NativeCacheCompressionModule {
  compressCachePayload?(text: string): Promise<Uint8Array>;
  decompressCachePayload?(data: Uint8Array): Promise<string>;
}

export interface ThreadCacheCompression {
  readonly compress: (payload: string) => Promise<string | Uint8Array>;
  readonly decompress: (payload: Uint8Array) => Promise<string>;
}

let cachedNativeModule: NativeCacheCompressionModule | null | undefined;

// Resolved lazily so Node unit tests never import Expo/React Native at module load.
function loadNativeModule(): NativeCacheCompressionModule | null {
  if (cachedNativeModule !== undefined) return cachedNativeModule;
  try {
    const expo = require("expo") as typeof import("expo");
    cachedNativeModule =
      expo.requireOptionalNativeModule<NativeCacheCompressionModule>("T3NativeControls") ?? null;
  } catch {
    cachedNativeModule = null;
  }
  return cachedNativeModule;
}

export const nativeThreadCacheCompression: ThreadCacheCompression = {
  compress: async (payload) => {
    if (payload.length < THREAD_CACHE_COMPRESSION_MIN_CHARS) return payload;
    const native = loadNativeModule();
    if (typeof native?.compressCachePayload !== "function") return payload;
    const compressed = await native.compressCachePayload(payload);
    return compressed.byteLength < utf8Encoder.encode(payload).byteLength ? compressed : payload;
  },
  decompress: async (payload) => {
    const native = loadNativeModule();
    if (typeof native?.decompressCachePayload !== "function") {
      throw new Error("Native thread cache decompression is unavailable.");
    }
    return native.decompressCachePayload(payload);
  },
};
