import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

/**
 * Names a file's text by its size in bytes and its hash. Not `crypto.subtle`: a browser on a
 * plain-http remote origin has none.
 */
export function fileContentRevision(contents: string): string {
  const bytes = utf8ToBytes(contents);
  return `${bytes.length}:${bytesToHex(sha256(bytes))}`;
}
