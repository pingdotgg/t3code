import { ZipError } from "./zipError.ts";

export interface ZipDirectoryEntry {
  readonly flags: number;
  readonly method: number;
  readonly dosTime: number;
  readonly compSize: number;
  readonly uncompSize: number;
  readonly localHeaderOffset: number;
  readonly hasDirBit: boolean;
}

export interface ZipDirectoryInfo {
  readonly encrypted: boolean;
  readonly entries: readonly ZipDirectoryEntry[] | null;
  readonly backslashPaths: boolean;
}

const UNIX_FILE_TYPE_MASK = 0o170000;
const UNIX_REGULAR_FILE = 0o100000;
const UNIX_DIRECTORY = 0o040000;
const DOS_DIRECTORY_BIT = 0x0010;
const EXTRA_INFOZIP_UNICODE_PATH = 0x7075;
const EXTRA_ZIP64 = 0x0001;

function hasUnsupportedExtraField(view: DataView, start: number, end: number): boolean {
  for (let cursor = start; cursor < end;) {
    if (cursor + 4 > end) return true;
    const headerId = view.getUint16(cursor, true);
    const fieldSize = view.getUint16(cursor + 2, true);
    if (headerId === EXTRA_INFOZIP_UNICODE_PATH || headerId === EXTRA_ZIP64) return true;
    cursor += 4 + fieldSize;
    if (cursor > end) return true;
  }
  return false;
}

export function checkZipDirectory(bytes: ArrayBuffer, entryLimit = 2048): ZipDirectoryInfo {
  // Reject oversized directories before JSZip allocates objects for their entries.
  const view = new DataView(bytes);
  let directoryEnd = -1;
  let directorySize = 0;
  let expectedCount = 0;
  let fastPathEligible = false;
  for (
    let offset = bytes.byteLength - 22;
    offset >= Math.max(0, bytes.byteLength - 65557);
    offset--
  ) {
    if (view.getUint32(offset, true) !== 0x06054b50) continue;
    if (offset + 22 + view.getUint16(offset + 20, true) !== bytes.byteLength)
      throw new ZipError({ code: "zip-unreadable" });
    const diskNumber = view.getUint16(offset + 4, true);
    const diskWithCentralDirStart = view.getUint16(offset + 6, true);
    const recordsOnThisDisk = view.getUint16(offset + 8, true);
    let count = view.getUint16(offset + 10, true);
    directorySize = view.getUint32(offset + 12, true);
    let directoryOffset = view.getUint32(offset + 16, true);
    directoryEnd = offset;
    let isZip64 = false;
    if (
      [4, 6, 8, 10].some((field) => view.getUint16(offset + field, true) === 0xffff) ||
      directorySize === 0xffffffff ||
      directoryOffset === 0xffffffff
    ) {
      isZip64 = true;
      const locator = offset - 20;
      const record = locator - 56;
      // JSZip uses the last locator, including signatures inside the archive comment.
      for (let candidate = bytes.byteLength - 4; candidate > locator; candidate--)
        if (view.getUint32(candidate, true) === 0x07064b50)
          throw new ZipError({ code: "zip64-unsupported" });
      if (
        record < 0 ||
        view.getUint32(locator, true) !== 0x07064b50 ||
        view.getUint32(record, true) !== 0x06064b50 ||
        view.getBigUint64(record + 4, true) !== 44n ||
        view.getUint32(record + 16, true) !== 0 ||
        view.getUint32(record + 20, true) !== 0 ||
        view.getUint32(locator + 4, true) !== 0 ||
        view.getUint32(locator + 16, true) !== 1 ||
        view.getBigUint64(locator + 8, true) !== BigInt(record)
      )
        throw new ZipError({ code: "zip64-unsupported" });
      const records = view.getBigUint64(record + 32, true);
      const size = view.getBigUint64(record + 40, true);
      const start = view.getBigUint64(record + 48, true);
      if (
        records > BigInt(entryLimit) ||
        size > BigInt(record) ||
        start > BigInt(record) ||
        view.getBigUint64(locator + 8, true) !== start + size ||
        view.getBigUint64(record + 24, true) !== records
      )
        throw new ZipError({ code: "zip64-damaged" });
      count = Number(records);
      directorySize = Number(size);
      directoryOffset = Number(start);
      directoryEnd = record;
    }
    if (count > entryLimit) throw new ZipError({ code: "archive-too-many-entries" });
    if (directoryOffset > directoryEnd - directorySize)
      throw new ZipError({ code: "zip-directory-damaged" });
    expectedCount = count;
    fastPathEligible =
      !isZip64 &&
      diskNumber === 0 &&
      diskWithCentralDirStart === 0 &&
      recordsOnThisDisk === count &&
      directoryOffset + directorySize === directoryEnd;
    break;
  }
  if (directoryEnd < 0 || directorySize > directoryEnd)
    throw new ZipError({ code: "zip-unreadable" });
  let records = 0;
  let encrypted = false;
  let entries: ZipDirectoryEntry[] | null = fastPathEligible ? [] : null;
  // Windows PowerShell's Compress-Archive separates folders with `\`. In other archives it can be
  // part of a file name, or half of a Shift JIS or GBK character.
  let backslashPaths = true;
  for (let offset = directoryEnd - directorySize; offset < directoryEnd;) {
    if (offset + 46 > directoryEnd || view.getUint32(offset, true) !== 0x02014b50)
      throw new ZipError({ code: "zip-directory-damaged" });
    if (++records > entryLimit) throw new ZipError({ code: "archive-too-many-entries" });
    const flags = view.getUint16(offset + 8, true);
    encrypted ||= (flags & 1) !== 0;
    const nameLength = view.getUint16(offset + 28, true);
    if (nameLength > 1024) throw new ZipError({ code: "archive-path-too-long" });
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const nextOffset = offset + 46 + nameLength + extraLength + commentLength;
    if (nextOffset > directoryEnd) throw new ZipError({ code: "zip-directory-damaged" });
    const name = new Uint8Array(bytes, offset + 46, nameLength);
    backslashPaths &&=
      view.getUint8(offset + 5) === 0 &&
      !name.includes(0x2f) &&
      ((flags & 0x0800) !== 0 || name.every((byte) => byte < 0x80));

    if (entries !== null) {
      if (encrypted) {
        entries = null;
      } else {
        const madeBy = view.getUint16(offset + 4, true) >>> 8;
        const method = view.getUint16(offset + 10, true);
        const dosTime = view.getUint32(offset + 12, true);
        const compSize = view.getUint32(offset + 20, true);
        const uncompSize = view.getUint32(offset + 24, true);
        const diskNumberStart = view.getUint16(offset + 34, true);
        const externalAttrs = view.getUint32(offset + 38, true);
        const localHeaderOffset = view.getUint32(offset + 42, true);
        const unixFileType =
          madeBy === 3 ? (externalAttrs >>> 16) & 0xffff & UNIX_FILE_TYPE_MASK : 0;
        const hasDosDirBit = (externalAttrs & DOS_DIRECTORY_BIT) !== 0;
        const hasDirBit = hasDosDirBit || unixFileType === UNIX_DIRECTORY;
        const centralEndsWithSlash =
          nameLength > 0 && view.getUint8(offset + 46 + nameLength - 1) === 0x2f;
        const unsupportedUnixType =
          unixFileType !== 0 &&
          unixFileType !== UNIX_REGULAR_FILE &&
          unixFileType !== UNIX_DIRECTORY;
        const extraStart = offset + 46 + nameLength;

        if (
          (method !== 0 && method !== 8) ||
          (method === 0 && compSize !== uncompSize) ||
          diskNumberStart !== 0 ||
          compSize === 0xffffffff ||
          uncompSize === 0xffffffff ||
          localHeaderOffset === 0xffffffff ||
          unsupportedUnixType ||
          (hasDirBit && !centralEndsWithSlash) ||
          hasUnsupportedExtraField(view, extraStart, extraStart + extraLength)
        ) {
          entries = null;
        } else {
          entries.push({
            flags,
            method,
            dosTime,
            compSize,
            uncompSize,
            localHeaderOffset,
            hasDirBit,
          });
        }
      }
    }

    offset = nextOffset;
  }
  if (encrypted || records !== expectedCount) {
    entries = null;
  }
  return { encrypted, entries, backslashPaths };
}
