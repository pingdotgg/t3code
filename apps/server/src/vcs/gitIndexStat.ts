// oxlint-disable effecttsgo/node-builtin-import -- Pure helpers; the index checksum is SHA-1 over bytes.
import * as NodeBuffer from "node:buffer";
import * as NodeCrypto from "node:crypto";

export const IN_PROCESS_INDEX_MAX_BYTES = 16 * 1024 * 1024;
// Two-index path comparison runs on the event loop; larger pairs fall back to Git.
export const IN_PROCESS_INDEX_DIFF_MAX_BYTES = 1024 * 1024;

/** What Git compares in an index entry's stat data. Numbers are already truncated to 32 bits. */
export interface IndexEntryStat {
  readonly ctimeSeconds: number;
  readonly ctimeNanoseconds: number;
  readonly mtimeSeconds: number;
  readonly mtimeNanoseconds: number;
  readonly dev: number;
  readonly ino: number;
  readonly uid: number;
  readonly gid: number;
  readonly size: number;
  readonly kind: "file" | "executable" | "symlink" | "directory" | "other";
}

export interface ParsedIndex {
  readonly bytes: Uint8Array;
  readonly entries: ReadonlyArray<{ readonly offset: number; readonly path: string }>;
}

const ENTRY_FIXED_BYTES = 62;
const SHA1_BYTES = 20;
const MODE_TYPE_MASK = 0o170000;
const MODE_DIRECTORY = 0o040000;
const MODE_REGULAR = 0o100000;
const MODE_SYMLINK = 0o120000;
const MODE_GITLINK = 0o160000;
const FLAG_ASSUME_VALID = 0x8000;
const FLAG_EXTENDED = 0x4000;
const FLAG_STAGE = 0x3000;
const FLAG_NAME_LENGTH = 0x0fff;
const EXTENDED_SKIP_WORKTREE = 0x4000;
// Extensions that let Git trust an entry without checking the file, or that point at another index.
const UNSAFE_EXTENSIONS = new Set(["link", "FSMN", "sdir", "UNTR"]);
// Extensions that omit or collapse tracked paths from the main entry list.
const ENTRY_LIST_UNSAFE_EXTENSIONS = new Set(["link", "sdir"]);

// A leading U+FEFF in an index path is part of the filename.
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
const encoder = new TextEncoder();

/**
 * Reads a SHA-1 index that T3 wrote itself (versions 2 and 3). Anything else, including
 * conflicts, sparse entries, split indexes and fsmonitor data, returns null so callers use Git.
 */
export function parseIndex(bytes: Uint8Array): ParsedIndex | null {
  const scan = scanIndex(bytes, true, UNSAFE_EXTENSIONS);
  return scan === null || scan.flagged ? null : { bytes, entries: scan.entries };
}

/**
 * Whether a SHA-1 v2/v3 index has an assume-unchanged or skip-worktree entry, read without
 * `git ls-files -v`. Allows cache extensions such as `UNTR` and `FSMN` that never hold entry
 * flags; returns null for conflicts, v4, split, or sparse indexes so callers ask Git.
 */
export function indexHasFlaggedEntries(bytes: Uint8Array): boolean | null {
  return scanIndex(bytes, false, ENTRY_LIST_UNSAFE_EXTENSIONS)?.flagged ?? null;
}

/**
 * Whether `candidate` has a tracked path that `base` lacks (optionally under `prefix` and
 * excluding `ignorePaths`). Returns `null` when either index cannot be decoded in-process.
 */
export function indexHasAdditionalEntries(
  candidate: Uint8Array,
  base: Uint8Array | null,
  options?: {
    readonly prefix?: string;
    readonly ignoreCase?: boolean;
    readonly ignorePaths?: ReadonlySet<string>;
  },
): boolean | null {
  if (
    base !== null &&
    candidate.length === base.length &&
    NodeBuffer.Buffer.compare(candidate, base) === 0
  ) {
    return false;
  }
  const candidateCursor = openIndex(candidate);
  if (candidateCursor === null) return null;
  const baseCursor = base === null ? null : openIndex(base);
  if (base !== null && baseCursor === null) return null;

  const prefix = options?.prefix ?? "";
  const prefixBytes =
    prefix !== "" && options?.ignoreCase !== true ? encoder.encode(prefix) : undefined;
  const ignorePaths = options?.ignorePaths;

  let baseLoaded = false;
  let basePrevStart = -1;
  let basePrevEnd = -1;
  const nextBase = (): boolean | null => {
    if (baseCursor === null || baseCursor.index >= baseCursor.count) {
      baseLoaded = false;
      return false;
    }
    if (!advanceIndexEntry(baseCursor, true)) return null;
    if (
      basePrevStart >= 0 &&
      compareByteRange(
        baseCursor.bytes,
        basePrevStart,
        basePrevEnd,
        baseCursor.bytes,
        baseCursor.nameStart,
        baseCursor.nameEnd,
      ) >= 0
    ) {
      return null;
    }
    basePrevStart = baseCursor.nameStart;
    basePrevEnd = baseCursor.nameEnd;
    baseLoaded = true;
    return true;
  };

  let hasAdditional = false;
  let candidatePrevStart = -1;
  let candidatePrevEnd = -1;
  while (candidateCursor.index < candidateCursor.count) {
    if (!advanceIndexEntry(candidateCursor, true)) return null;
    if (
      candidatePrevStart >= 0 &&
      compareByteRange(
        candidateCursor.bytes,
        candidatePrevStart,
        candidatePrevEnd,
        candidateCursor.bytes,
        candidateCursor.nameStart,
        candidateCursor.nameEnd,
      ) >= 0
    ) {
      return null;
    }
    candidatePrevStart = candidateCursor.nameStart;
    candidatePrevEnd = candidateCursor.nameEnd;
    if (hasAdditional) continue;
    if (
      prefixBytes !== undefined &&
      !startsWithByteRange(
        candidateCursor.bytes,
        candidateCursor.nameStart,
        candidateCursor.nameEnd,
        prefixBytes,
      )
    ) {
      continue;
    }
    let matched = false;
    if (baseCursor !== null) {
      while (true) {
        if (!baseLoaded) {
          const advanced = nextBase();
          if (advanced === null) return null;
          if (!advanced) break;
        }
        const cmp = compareByteRange(
          baseCursor.bytes,
          baseCursor.nameStart,
          baseCursor.nameEnd,
          candidateCursor.bytes,
          candidateCursor.nameStart,
          candidateCursor.nameEnd,
        );
        if (cmp < 0) {
          baseLoaded = false;
          continue;
        }
        if (cmp === 0) {
          baseLoaded = false;
          matched = true;
        }
        break;
      }
    }
    if (matched) continue;
    if (
      ignorePaths !== undefined &&
      ignorePaths.size > 0 &&
      ignorePaths.has(
        decoder.decode(
          candidateCursor.bytes.subarray(candidateCursor.nameStart, candidateCursor.nameEnd),
        ),
      )
    ) {
      continue;
    }
    hasAdditional = true;
  }

  if (baseCursor !== null) {
    while (baseCursor.index < baseCursor.count) {
      if (nextBase() === null) return null;
    }
    if (!validateIndexExtensions(baseCursor, ENTRY_LIST_UNSAFE_EXTENSIONS)) return null;
  }
  if (!validateIndexExtensions(candidateCursor, ENTRY_LIST_UNSAFE_EXTENSIONS)) return null;
  return hasAdditional;
}

interface IndexCursor {
  readonly bytes: Uint8Array;
  readonly view: DataView;
  readonly version: number;
  readonly count: number;
  readonly bodyEnd: number;
  index: number;
  offset: number;
  entryOffset: number;
  nameStart: number;
  nameEnd: number;
  flagged: boolean;
}

function openIndex(bytes: Uint8Array): IndexCursor | null {
  if (bytes.length < 12 + SHA1_BYTES) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes[0] !== 0x44 || bytes[1] !== 0x49 || bytes[2] !== 0x52 || bytes[3] !== 0x43) {
    return null;
  }
  const version = view.getUint32(4);
  if (version !== 2 && version !== 3) return null;
  const bodyEnd = bytes.length - SHA1_BYTES;
  const expected = NodeCrypto.createHash("sha1").update(bytes.subarray(0, bodyEnd)).digest();
  if (!expected.equals(bytes.subarray(bodyEnd))) return null;
  return {
    bytes,
    view,
    version,
    count: view.getUint32(8),
    bodyEnd,
    index: 0,
    offset: 12,
    entryOffset: 0,
    nameStart: 0,
    nameEnd: 0,
    flagged: false,
  };
}

function advanceIndexEntry(cursor: IndexCursor, rejectDirectory: boolean): boolean {
  const { bytes, view, version, bodyEnd, offset } = cursor;
  if (offset + ENTRY_FIXED_BYTES > bodyEnd) return false;
  if (rejectDirectory && (view.getUint32(offset + 24) & MODE_TYPE_MASK) === MODE_DIRECTORY) {
    return false;
  }
  const flags = view.getUint16(offset + 60);
  if (flags & FLAG_STAGE) return false;
  if (flags & FLAG_ASSUME_VALID) cursor.flagged = true;
  let nameStart = offset + ENTRY_FIXED_BYTES;
  if (flags & FLAG_EXTENDED) {
    if (version < 3 || nameStart + 2 > bodyEnd) return false;
    if (view.getUint16(nameStart) & EXTENDED_SKIP_WORKTREE) cursor.flagged = true;
    nameStart += 2;
  }
  const nameLength = flags & FLAG_NAME_LENGTH;
  const nameEnd =
    nameLength < FLAG_NAME_LENGTH ? nameStart + nameLength : bytes.indexOf(0, nameStart);
  if (nameEnd < 0 || nameEnd >= bodyEnd || bytes[nameEnd] !== 0) return false;
  cursor.entryOffset = offset;
  cursor.nameStart = nameStart;
  cursor.nameEnd = nameEnd;
  // Entries are NUL-padded to a multiple of eight bytes, with at least one NUL.
  cursor.offset = offset + ((nameEnd - offset + 8) & ~7);
  cursor.index++;
  return true;
}

function validateIndexExtensions(
  cursor: IndexCursor,
  unsafeExtensions: ReadonlySet<string>,
): boolean {
  const { bytes, view, bodyEnd } = cursor;
  let offset = cursor.offset;
  while (offset < bodyEnd) {
    if (offset + 8 > bodyEnd) return false;
    const firstByte = bytes[offset];
    // Git treats any extension not starting with ASCII 'A'-'Z' as required.
    if (firstByte === undefined || firstByte < 0x41 || firstByte > 0x5a) return false;
    if (unsafeExtensions.has(decoder.decode(bytes.subarray(offset, offset + 4)))) return false;
    offset += 8 + view.getUint32(offset + 4);
  }
  return offset === bodyEnd;
}

function compareByteRange(
  left: Uint8Array,
  leftStart: number,
  leftEnd: number,
  right: Uint8Array,
  rightStart: number,
  rightEnd: number,
): number {
  const leftLen = leftEnd - leftStart;
  const rightLen = rightEnd - rightStart;
  const limit = leftLen < rightLen ? leftLen : rightLen;
  for (let index = 0; index < limit; index++) {
    const diff = left[leftStart + index]! - right[rightStart + index]!;
    if (diff !== 0) return diff;
  }
  return leftLen - rightLen;
}

function startsWithByteRange(
  bytes: Uint8Array,
  start: number,
  end: number,
  prefix: Uint8Array,
): boolean {
  if (end - start < prefix.length) return false;
  for (let index = 0; index < prefix.length; index++) {
    if (bytes[start + index] !== prefix[index]) return false;
  }
  return true;
}

function scanIndex(
  bytes: Uint8Array,
  withPaths: boolean,
  unsafeExtensions: ReadonlySet<string>,
): (ParsedIndex & { readonly flagged: boolean }) | null {
  const cursor = openIndex(bytes);
  if (cursor === null) return null;
  const entries: Array<{ offset: number; path: string }> = [];
  while (cursor.index < cursor.count) {
    if (!advanceIndexEntry(cursor, false)) return null;
    if (withPaths) {
      entries.push({
        offset: cursor.entryOffset,
        path: decoder.decode(bytes.subarray(cursor.nameStart, cursor.nameEnd)),
      });
    }
  }
  return validateIndexExtensions(cursor, unsafeExtensions)
    ? { bytes, entries, flagged: cursor.flagged }
    : null;
}

function kindForMode(mode: number): IndexEntryStat["kind"] {
  switch (mode & MODE_TYPE_MASK) {
    case MODE_REGULAR:
      return mode & 0o111 ? "executable" : "file";
    case MODE_SYMLINK:
      return "symlink";
    case MODE_GITLINK:
      return "directory";
    default:
      return "other";
  }
}

/**
 * Returns a copy of the index with each entry's stat data replaced by `stats[i]`, so Git trusts
 * files it did not write itself. With `verify`, an entry whose recorded mtime, size or type
 * differs from its file makes the result null: the files no longer match what Git checked out.
 * A missing stat (an uninitialized submodule folder) keeps the entry's recorded data.
 */
export function restatIndex(
  parsed: ParsedIndex,
  stats: ReadonlyArray<IndexEntryStat | undefined>,
  options: { readonly verify: boolean; readonly posixStat: boolean },
): Uint8Array | null {
  const bytes = new Uint8Array(parsed.bytes);
  const view = new DataView(bytes.buffer);
  // Two tracked paths on one file, as on a case-insensitive volume, cannot both match.
  const files = new Set<string>();
  for (const [index, entry] of parsed.entries.entries()) {
    const stat = stats[index];
    const offset = entry.offset;
    const kind = kindForMode(view.getUint32(offset + 24));
    if (stat === undefined) {
      if (kind !== "directory") return null;
      continue;
    }
    // Windows files have no executable bit, and Git writes symlinks there as plain files by default.
    const plainFile =
      !options.posixStat &&
      (stat.kind === "file" || stat.kind === "executable") &&
      (kind === "file" || kind === "executable" || kind === "symlink");
    if (stat.kind !== kind && !plainFile) return null;
    if (kind !== "directory") {
      const file = `${stat.dev}:${stat.ino}`;
      if (files.has(file)) return null;
      files.add(file);
    }
    if (
      options.verify &&
      kind !== "directory" &&
      (view.getUint32(offset + 8) !== stat.mtimeSeconds ||
        view.getUint32(offset + 12) !== stat.mtimeNanoseconds ||
        // Git for Windows and Node measure a real symlink's size differently.
        ((options.posixStat || stat.kind !== "symlink") &&
          view.getUint32(offset + 36) !== stat.size))
    ) {
      return null;
    }
    // Git for Windows can recreate a symlink after recording it, and compares mtimes by the second.
    if (options.posixStat || stat.kind === "symlink") {
      view.setUint32(offset + 8, stat.mtimeSeconds);
      view.setUint32(offset + 12, stat.mtimeNanoseconds);
    }
    // Git for Windows records inode 0 and the creation time where Node reports the file ID and the
    // change time. Its own values stay right, because a rename changes none of them.
    if (!options.posixStat) continue;
    view.setUint32(offset, stat.ctimeSeconds);
    view.setUint32(offset + 4, stat.ctimeNanoseconds);
    view.setUint32(offset + 16, stat.dev);
    view.setUint32(offset + 20, stat.ino);
    view.setUint32(offset + 28, stat.uid);
    view.setUint32(offset + 32, stat.gid);
    view.setUint32(offset + 36, stat.size);
  }
  bytes.set(
    NodeCrypto.createHash("sha1")
      .update(bytes.subarray(0, bytes.length - SHA1_BYTES))
      .digest(),
    bytes.length - SHA1_BYTES,
  );
  return bytes;
}

const U32 = 0xffff_ffffn;
const BILLION = 1_000_000_000n;

/** Converts a bigint `lstat` result the way Git does: each field truncated to 32 bits. */
export function indexEntryStat(stat: {
  readonly ctimeNs: bigint;
  readonly mtimeNs: bigint;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly uid: bigint;
  readonly gid: bigint;
  readonly size: bigint;
  readonly mode: bigint;
}): IndexEntryStat {
  const type = Number(stat.mode) & MODE_TYPE_MASK;
  return {
    ctimeSeconds: Number((stat.ctimeNs / BILLION) & U32),
    ctimeNanoseconds: Number(stat.ctimeNs % BILLION),
    mtimeSeconds: Number((stat.mtimeNs / BILLION) & U32),
    mtimeNanoseconds: Number(stat.mtimeNs % BILLION),
    dev: Number(stat.dev & U32),
    ino: Number(stat.ino & U32),
    uid: Number(stat.uid & U32),
    gid: Number(stat.gid & U32),
    size: Number(stat.size & U32),
    kind:
      type === MODE_REGULAR
        ? Number(stat.mode) & 0o111
          ? "executable"
          : "file"
        : type === MODE_SYMLINK
          ? "symlink"
          : type === 0o040000
            ? "directory"
            : "other",
  };
}
