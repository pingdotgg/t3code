const INLINE_SVG_DATA_URL = /^data:image\/svg\+xml\b/i;
const DATA_URL = /^data:([^,]*),(.*)$/is;
const BASE64_PARAM = /;base64(?:;|$)/i;
const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
    table[BASE64_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

export function isInlineSvgDataUrl(url: string): boolean {
  return INLINE_SVG_DATA_URL.test(url);
}

/** Pure JS base64 decoder that works identically on Hermes (iOS/Android) and Node. */
function decodeBase64ToBytes(encoded: string): Uint8Array<ArrayBuffer> {
  const cleaned = encoded.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  let validLen = cleaned.length;
  while (validLen > 0 && cleaned[validLen - 1] === "=") validLen -= 1;
  const outputLength = Math.floor((validLen * 3) / 4);
  const buffer = new ArrayBuffer(outputLength);
  const bytes = new Uint8Array(buffer);
  let out = 0;
  let bits = 0;
  let bitCount = 0;
  for (let i = 0; i < validLen; i += 1) {
    const code = cleaned.charCodeAt(i);
    if (code >= 128) continue;
    const value = BASE64_LOOKUP[code]!;
    if (value < 0) continue;
    bits = (bits << 6) | value;
    bitCount += 6;
    if (bitCount >= 8) {
      bitCount -= 8;
      bytes[out] = (bits >> bitCount) & 0xff;
      out += 1;
    }
  }
  return out === outputLength ? bytes : bytes.slice(0, out);
}

/** Decodes a `data:image/...` URI directly into encoded bytes without relying on `fetch("data:...")`. */
export function decodeDataImageUri(url: string): ArrayBuffer | null {
  const match = DATA_URL.exec(url);
  if (match === null) return null;
  const meta = match[1] ?? "";
  const payload = (match[2] ?? "").split("#", 1)[0]!;
  if (BASE64_PARAM.test(meta)) {
    const decoded = decodeBase64ToBytes(decodeURIComponent(payload));
    return decoded.buffer.slice(decoded.byteOffset, decoded.byteOffset + decoded.byteLength);
  }
  let text: string;
  try {
    text = decodeURIComponent(payload);
  } catch {
    text = payload;
  }
  const bytes = new TextEncoder().encode(text);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

/** Decodes an inline `data:image/svg+xml,...` URI into SVG XML text. */
export function decodeInlineSvgDataUrl(url: string): string | null {
  const bytes = decodeDataImageUri(url);
  if (bytes === null) return null;
  return new TextDecoder().decode(new Uint8Array(bytes));
}
