import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

/** Names a file's text. Not `crypto.subtle`: a browser on a plain-http remote origin has none. */
export function fileContentRevision(contents: string): string {
  return `${contents.length}:${bytesToHex(sha256(utf8ToBytes(contents)))}`;
}
