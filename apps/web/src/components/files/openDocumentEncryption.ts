import { cbc, gcm } from "@noble/ciphers/aes.js";
import { argon2idAsync } from "@noble/hashes/argon2.js";
import { sha1 } from "@noble/hashes/legacy.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { pbkdf2 } from "@noble/hashes/pbkdf2.js";
import { isZipError } from "@t3tools/client-runtime/zip/error";
import type JSZip from "jszip";

import { boundedArchive, officeXmlDecoder } from "./officeArchive";
import { find, parseXml } from "./documentPreviewXml";
import { OFFICE_PREVIEW_MAX_BYTES } from "./officePreviewProtocol";
import { PreviewError } from "./previewFailure";

const manifest = "{urn:oasis:names:tc:opendocument:xmlns:manifest:1.0}";
const manifestAlgorithm = "urn:oasis:names:tc:opendocument:xmlns:manifest:1.0#";

async function unpackPackage(archive: JSZip, bytes: ArrayBuffer) {
  let inner: JSZip;
  try {
    ({ archive: inner } = await boundedArchive({ type: "open", kind: "odt", bytes }));
  } catch (cause) {
    if (isZipError(cause) && cause.code === "password-required") unsupported();
    throw cause;
  }
  const innerManifest = await inner.file("META-INF/manifest.xml")?.async("uint8array");
  if (innerManifest?.length) {
    const xml = parseXml(officeXmlDecoder(innerManifest).decode(innerManifest));
    if (find(xml, manifest + "encryption-data").length > 0) unsupported();
  }
  archive.files = inner.files;
}

function unsupported(): never {
  throw new PreviewError({ code: "encryption-unsupported" });
}

function invalid(): never {
  throw new PreviewError({ code: "office-invalid" });
}

function decode(value: string | undefined) {
  if (!value) invalid();
  try {
    return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
  } catch {
    invalid();
  }
}

async function inflate(compressed: Uint8Array<ArrayBuffer>, size: number) {
  let offset = 0;
  const source = new ReadableStream<Uint8Array<ArrayBuffer>>(
    {
      pull(controller) {
        if (offset >= compressed.byteLength) return controller.close();
        controller.enqueue(compressed.subarray(offset, offset + 16_384));
        offset += 16_384;
      },
    },
    { highWaterMark: 0 },
  );
  const reader = source.pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  const output = new Uint8Array(size);
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read().catch(() => invalid());
      if (done) break;
      if (length + value.length > size) invalid();
      output.set(value, length);
      length += value.length;
    }
    if (length !== size) invalid();
    return output;
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

export async function unlockOpenDocument(archive: JSZip, password?: string) {
  const source = await archive.file("META-INF/manifest.xml")?.async("uint8array");
  if (!source?.length) return;
  const xml = parseXml(officeXmlDecoder(source).decode(source));
  const parts = find(xml, manifest + "file-entry").flatMap((entry) => {
    const encryption = find(entry, manifest + "encryption-data")[0];
    if (!encryption) return [];
    const path = entry.attrs[manifest + "full-path"];
    const size = Number(entry.attrs[manifest + "size"]);
    const key = find(encryption, manifest + "key-derivation")[0]?.attrs;
    const algorithm = find(encryption, manifest + "algorithm")[0]?.attrs;
    const start = find(encryption, manifest + "start-key-generation")[0]?.attrs;
    const cipher = algorithm?.[manifest + "algorithm-name"];
    const gcmBits = /^http:\/\/www\.w3\.org\/2009\/xmlenc11#aes(128|192|256)-gcm$/.exec(
      cipher ?? "",
    )?.[1];
    const keyBytes =
      Number(
        gcmBits ??
          /^http:\/\/www\.w3\.org\/2001\/04\/xmlenc#aes(128|192|256)-cbc$/.exec(cipher ?? "")?.[1],
      ) / 8;
    const derivation = key?.[manifest + "key-derivation-name"];
    const isArgon2 =
      derivation === "urn:org:documentfoundation:names:experimental:office:manifest:argon2id" ||
      derivation === "urn:oasis:names:tc:opendocument:xmlns:manifest:1.5#argon2id";
    const startName = start?.[manifest + "start-key-generation-name"];
    const check = encryption.attrs[manifest + "checksum-type"];
    if (
      !key ||
      !algorithm ||
      !Number.isFinite(keyBytes) ||
      (!isArgon2 &&
        derivation !== "PBKDF2" &&
        derivation?.toLowerCase() !== manifestAlgorithm + "pbkdf2") ||
      (startName !== undefined &&
        !/^sha-?(?:1|256)$/i.test(startName) &&
        startName !== "http://www.w3.org/2000/09/xmldsig#sha1" &&
        startName !== "http://www.w3.org/2000/09/xmldsig#sha256" &&
        startName !== "http://www.w3.org/2001/04/xmlenc#sha256") ||
      (gcmBits
        ? check !== undefined
        : check !== "SHA1/1K" &&
          check !== manifestAlgorithm + "sha1-1k" &&
          check !== manifestAlgorithm + "sha256-1k")
    )
      unsupported();
    const keySize = key[manifest + "key-size"];
    if (keySize !== undefined && Number(keySize) !== keyBytes) invalid();
    const arg = (name: string) => Number(key[manifest + name] ?? key["loext:" + name]);
    const argon2 = isArgon2
      ? { t: arg("argon2-iterations"), m: arg("argon2-memory"), p: arg("argon2-lanes") }
      : undefined;
    const iterations = isArgon2 ? 0 : Number(key[manifest + "iteration-count"]);
    const params = argon2 ? Object.values(argon2) : [iterations];
    if (params.some((n) => !Number.isSafeInteger(n) || n < 1)) invalid();
    if (!path || !Number.isSafeInteger(size) || size < 0) invalid();
    return [
      {
        path,
        size,
        isGcm: Boolean(gcmBits),
        argon2,
        iterations,
        keyBytes,
        iv: decode(algorithm[manifest + "initialisation-vector"]),
        salt: decode(key[manifest + "salt"]),
        expected: check ? decode(encryption.attrs[manifest + "checksum"]) : new Uint8Array(),
        startHash: startName?.endsWith("256") ? sha256 : sha1,
        checksum: check?.endsWith("sha256-1k") ? sha256 : sha1,
      },
    ];
  });
  if (parts.length === 0) return;
  if (parts.some((p) => p.path === "encrypted-package" && (!p.isGcm || parts.length > 1)))
    unsupported();
  if (password === undefined) throw new PreviewError({ code: "password-required" });
  const total = parts.reduce((sum, part) => sum + part.size, 0);
  const rounds = parts.reduce(
    (sum, part) => sum + part.iterations * Math.ceil(part.keyBytes / 20),
    0,
  );
  if (
    rounds > 4_000_000 ||
    parts.some((part) => part.iterations > 1_000_000) ||
    parts.reduce((s, p) => s + (p.argon2 ? p.argon2.t * p.argon2.m : 0), 0) > 1_048_576 ||
    parts.some((p) => p.argon2 && (p.argon2.t > 16 || p.argon2.m > 131_072 || p.argon2.p > 8))
  )
    throw new PreviewError({ code: "office-decryption-limit" });
  if (
    total > OFFICE_PREVIEW_MAX_BYTES ||
    parts.some((part) => part.path.toLowerCase().endsWith(".xml") && part.size > 8 * 1024 * 1024)
  )
    throw new PreviewError({ code: "office-too-large-expanded" });
  const utf8 = new TextEncoder().encode(password);
  const subtle = globalThis.crypto?.subtle;
  for (const part of parts) {
    const encrypted = await archive.file(part.path)?.async("uint8array");
    if (
      !encrypted?.length ||
      part.salt.length > 64 ||
      (part.argon2 && (part.salt.length < 8 || part.argon2.m < 8 * part.argon2.p)) ||
      (part.isGcm
        ? part.iv.length !== 12 ||
          encrypted.length <= 28 ||
          part.iv.some((byte, index) => byte !== encrypted[index])
        : encrypted.length % 16 !== 0 || part.iv.length !== 16)
    )
      invalid();
    const startKey = new Uint8Array(part.startHash(utf8));
    const key = part.argon2
      ? await argon2idAsync(startKey, part.salt, { ...part.argon2, dkLen: part.keyBytes })
      : subtle
        ? new Uint8Array(
            await subtle.deriveBits(
              { name: "PBKDF2", hash: "SHA-1", salt: part.salt, iterations: part.iterations },
              await subtle.importKey("raw", startKey, "PBKDF2", false, ["deriveBits"]),
              part.keyBytes * 8,
            ),
          )
        : pbkdf2(sha1, startKey, part.salt, { c: part.iterations, dkLen: part.keyBytes });
    if (part.isGcm) {
      let compressed: Uint8Array<ArrayBuffer>;
      try {
        // W3C xmlenc11 AES-GCM prepends the 12-byte IV before ciphertext and 16-byte auth tag.
        compressed = gcm(key, part.iv).decrypt(encrypted.subarray(12));
      } catch {
        throw new PreviewError({ code: "password-incorrect" });
      }
      const plain = await inflate(compressed, part.size);
      if (part.path === "encrypted-package") await unpackPackage(archive, plain.buffer);
      else archive.file(part.path, plain, { createFolders: false });
      continue;
    }
    const padded = new Uint8Array(encrypted.length);
    cbc(key, part.iv, { disablePadding: true }).decrypt(encrypted, padded);
    const padding = padded.at(-1)!;
    const compressed = padded.subarray(0, padded.length - padding);
    const hash = part.checksum(compressed.subarray(0, 1024));
    if (
      padding < 1 ||
      padding > 16 ||
      hash.length !== part.expected.length ||
      hash.some((value, index) => value !== part.expected[index])
    )
      throw new PreviewError({ code: "password-incorrect" });
    archive.file(part.path, await inflate(compressed, part.size), { createFolders: false });
  }
}
