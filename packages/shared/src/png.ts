const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10] as const;
const IDAT = [73, 68, 65, 84];
const IEND = [73, 69, 78, 68];

const matchesAt = (bytes: Uint8Array, index: number, expected: ReadonlyArray<number>) =>
  expected.every((value, offset) => bytes[index + offset] === value);

const findSignature = (bytes: Uint8Array) => {
  for (let index = bytes.indexOf(PNG_SIGNATURE[0]); index >= 0;) {
    if (matchesAt(bytes, index, PNG_SIGNATURE)) return index;
    index = bytes.indexOf(PNG_SIGNATURE[0], index + 1);
  }
  return -1;
};

/**
 * Returns the first complete PNG in `bytes`, or undefined. `adb exec-out screencap -p` can print
 * warnings, such as a foldable's multiple displays, around the image. Supplying a CRC function
 * also validates chunk checksums and requires a nonempty image data chunk.
 */
export const extractPng = <Buffer extends ArrayBufferLike>(
  bytes: Uint8Array<Buffer>,
  crc32?: (data: Uint8Array) => number,
): Uint8Array<Buffer> | undefined => {
  const start = findSignature(bytes);
  if (start < 0) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let hasImageData = false;
  for (let chunk = start + PNG_SIGNATURE.length; chunk + 12 <= bytes.length;) {
    const end = chunk + 12 + view.getUint32(chunk);
    if (end > bytes.length) return undefined;
    if (crc32) {
      if (crc32(bytes.subarray(chunk + 4, end - 4)) !== view.getUint32(end - 4)) return undefined;
      if (end > chunk + 12 && matchesAt(bytes, chunk + 4, IDAT)) hasImageData = true;
    }
    if (matchesAt(bytes, chunk + 4, IEND)) {
      return crc32 && !hasImageData ? undefined : bytes.subarray(start, end);
    }
    chunk = end;
  }
  return undefined;
};
