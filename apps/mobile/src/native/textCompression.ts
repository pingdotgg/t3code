// The 2.6.2 binaries have no native compressor, so saved threads stay plain text.
export const compressText = async (text: string): Promise<string | Uint8Array> => text;
/** Null when the data is damaged, or was compressed by a newer binary. */
export const decompressText = async (_data: Uint8Array): Promise<string | null> => null;
