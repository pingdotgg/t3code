import { workBreaks } from "@t3tools/shared/tiffPng";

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

/** Decodes only complete UTF-8 escapes, so a literal `%` (as in `width="100%"`) stays as written. */
function decodeDataUriComponent(content: string): string {
  const codePointEscapes =
    /%[0-7][0-9a-f]|%[cd][0-9a-f]%[89ab][0-9a-f]|%e[0-9a-f](?:%[89ab][0-9a-f]){2}|%f[0-4](?:%[89ab][0-9a-f]){3}/gi;
  return content.replace(codePointEscapes, (escapes) => {
    try {
      return decodeURIComponent(escapes);
    } catch {
      return escapes;
    }
  });
}

// A `#` inside the markup is a colour or a reference; only one after the last tag is a fragment.
function withoutTrailingFragment(payload: string): string {
  const markupEnd = Math.max(payload.lastIndexOf(">"), payload.toLowerCase().lastIndexOf("%3e"));
  const fragment = payload.indexOf("#", Math.max(markupEnd, 0));
  return fragment === -1 ? payload : payload.slice(0, fragment);
}

/** Decodes a `data:image/...` URI directly into encoded bytes without relying on `fetch("data:...")`. */
export function decodeDataImageUri(url: string): ArrayBuffer | null {
  const match = DATA_URL.exec(url);
  if (match === null) return null;
  const meta = match[1] ?? "";
  const payload = match[2] ?? "";
  if (BASE64_PARAM.test(meta)) {
    const decoded = decodeBase64ToBytes(decodeURIComponent(payload.split("#", 1)[0]!));
    return decoded.buffer.slice(decoded.byteOffset, decoded.byteOffset + decoded.byteLength);
  }
  if (!isInlineSvgDataUrl(url)) {
    const binary = payload
      .split("#", 1)[0]!
      .replace(/[^\x00-\x7f]+/g, encodeURIComponent)
      .replace(/%([\da-f]{2})/gi, (_, hex: string) =>
        String.fromCharCode(Number.parseInt(hex, 16)),
      );
    return Uint8Array.from(binary, (character) => character.charCodeAt(0)).buffer;
  }
  const bytes = new TextEncoder().encode(decodeDataUriComponent(withoutTrailingFragment(payload)));
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

/** Decodes an inline `data:image/svg+xml,...` URI into SVG XML text. */
export function decodeInlineSvgDataUrl(url: string): string | null {
  const bytes = decodeDataImageUri(url);
  if (bytes === null) return null;
  return new TextDecoder().decode(new Uint8Array(bytes));
}

const BASE64_CODES = Uint8Array.from(BASE64_ALPHABET, (letter) => letter.charCodeAt(0));

/**
 * A PNG as a data URL, for native image views that take a URL and not bytes. JavaScript shares
 * the interface's thread here, so a large picture is encoded in pieces with breaks between them.
 */
export async function pngDataUrl(bytes: Uint8Array): Promise<string> {
  const takeBreak = workBreaks();
  const parts = ["data:image/png;base64,"];
  // A multiple of three bytes, so only the last piece is padded.
  const piece = 3 * 2048;
  const codes = new Uint8Array((piece / 3) * 4);
  for (let from = 0; from < bytes.length; from += piece) {
    const end = Math.min(from + piece, bytes.length);
    let to = 0;
    for (let index = from; index < end; index += 3) {
      const triple =
        (bytes[index]! << 16) | ((bytes[index + 1] ?? 0) << 8) | (bytes[index + 2] ?? 0);
      codes[to++] = BASE64_CODES[triple >> 18]!;
      codes[to++] = BASE64_CODES[(triple >> 12) & 63]!;
      codes[to++] = index + 1 < end ? BASE64_CODES[(triple >> 6) & 63]! : 61;
      codes[to++] = index + 2 < end ? BASE64_CODES[triple & 63]! : 61;
    }
    parts.push(String.fromCharCode(...codes.subarray(0, to)));
    await takeBreak();
  }
  return parts.join("");
}
