const BREAK = 0xff;
const MAX_CBOR_DEPTH = 64;
const utf8Decoder = new TextDecoder("utf-8", { ignoreBOM: true });

export const authenticatorDataFromAttestation = (bytes: Uint8Array) => {
  let offset = 0;
  const readHead = () => {
    const initial = bytes[offset++];
    if (initial === undefined) return undefined;
    const major = initial >> 5;
    const info = initial & 31;
    if (info === 31) return major >= 2 && major <= 5 ? { major, length: -1 } : undefined;
    let length = info;
    if (info >= 24) {
      if (info > 27) return undefined;
      const size = 1 << (info - 24);
      if (offset + size > bytes.length) return undefined;
      length = 0;
      for (let index = 0; index < size; index++) length = length * 256 + (bytes[offset++] ?? 0);
      if (major >= 2 && major <= 5 && !Number.isSafeInteger(length)) return undefined;
    }
    return { major, length };
  };
  const readString = (head: { readonly major: number; readonly length: number }) => {
    if (head.length >= 0) {
      if (head.length > bytes.length - offset) return undefined;
      const slice = bytes.subarray(offset, offset + head.length);
      offset += head.length;
      return slice;
    }
    const chunks: Array<Uint8Array> = [];
    while (bytes[offset] !== BREAK) {
      const chunk = readHead();
      if (chunk?.major !== head.major || chunk.length < 0 || chunk.length > bytes.length - offset)
        return undefined;
      chunks.push(bytes.subarray(offset, offset + chunk.length));
      offset += chunk.length;
    }
    offset++;
    return new Uint8Array(Buffer.concat(chunks));
  };
  const skipValue = (depth = 0, head = readHead()): boolean => {
    if (!head) return false;
    switch (head.major) {
      case 2:
      case 3:
        return readString(head) !== undefined;
      case 4:
      case 5: {
        if (depth >= MAX_CBOR_DEPTH) return false;
        const step = head.major === 5 ? 2 : 1;
        if (head.length >= 0 && head.length > (bytes.length - offset) / step) return false;
        for (let index = 0; head.length < 0 || index < head.length; index++) {
          if (head.length < 0 && bytes[offset] === BREAK) {
            offset++;
            return true;
          }
          if (!skipValue(depth + 1) || (step === 2 && !skipValue(depth + 1))) return false;
        }
        return head.length >= 0;
      }
      case 6:
        return depth < MAX_CBOR_DEPTH && skipValue(depth + 1);
      default:
        return true;
    }
  };

  const map = readHead();
  if (map?.major !== 5 || (map.length >= 0 && map.length > (bytes.length - offset) / 2))
    return undefined;
  let authData: Uint8Array | undefined;
  for (let entry = 0; map.length < 0 || entry < map.length; entry++) {
    if (map.length < 0 && bytes[offset] === BREAK) {
      offset++;
      return offset === bytes.length ? authData : undefined;
    }
    const key = readHead();
    if (!key) return undefined;
    if (key.major !== 3) {
      if (!skipValue(0, key) || !skipValue()) return undefined;
      continue;
    }
    const keyBytes = readString(key);
    if (!keyBytes) return undefined;
    if (utf8Decoder.decode(keyBytes) !== "authData") {
      if (!skipValue()) return undefined;
      continue;
    }
    const value = authData === undefined ? readHead() : undefined;
    const valueBytes = value?.major === 2 ? readString(value) : undefined;
    if (!valueBytes) return undefined;
    authData = valueBytes.slice();
  }
  return map.length < 0 || offset !== bytes.length ? undefined : authData;
};
