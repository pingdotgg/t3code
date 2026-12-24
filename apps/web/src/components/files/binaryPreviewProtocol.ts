import type { PreviewPassword, PreviewUnlock } from "./previewUnlock";
import type { PreviewFailure } from "./previewFailure";
import { ARCHIVE_MAX_BYTES } from "@t3tools/client-runtime/zip/bounded-zip";

export {
  ARCHIVE_ENTRY_MAX_BYTES,
  ARCHIVE_MAX_ENTRIES,
  ARCHIVE_MAX_RATIO,
} from "@t3tools/client-runtime/zip/bounded-zip";
export const BINARY_PREVIEW_MAX_BYTES = ARCHIVE_MAX_BYTES;
export const SQLITE_PAGE_SIZE = 50;

export function createArchiveModifiedDateFormatter(locales?: Intl.LocalesArgument) {
  let zipFormat: Intl.DateTimeFormat | undefined;
  return (modified: string | null) => {
    if (!modified) return "-";
    // ZIP times have no zone. UTC preserves the calendar date even when the viewer's
    // time zone skips that hour for daylight saving time.
    const wallClock = !modified.endsWith("Z");
    const date = new Date(wallClock ? `${modified}Z` : modified);
    if (Number.isNaN(date.getTime())) return "-";
    if (!wallClock) return date.toLocaleDateString(locales);
    zipFormat ??= new Intl.DateTimeFormat(locales, { timeZone: "UTC" });
    return zipFormat.format(date);
  };
}

export interface ArchiveEntry {
  path: string;
  size: number;
  modified: string | null;
  directory: boolean;
  /** Where a symbolic link points, when the format records it. */
  link?: string;
}

interface ArchiveRow {
  path: string;
  entryPath: string;
  directory: boolean;
  size: number;
  modified: string | null;
  link?: string | undefined;
}

type ArchiveRowOrder = Pick<ArchiveEntry, "path" | "directory">;
let archiveNameCollator: Intl.Collator | undefined;

function compareArchiveRows(a: ArchiveRowOrder, b: ArchiveRowOrder): number {
  if (a.directory !== b.directory) return a.directory ? -1 : 1;
  archiveNameCollator ??= new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  return archiveNameCollator.compare(a.path, b.path);
}

interface ArchiveFolderCache {
  normalizedNames: readonly string[];
  byFolder: Map<string, readonly ArchiveRow[]>;
}

const archiveFolderCaches = new WeakMap<readonly ArchiveEntry[], ArchiveFolderCache>();

function normalizeArchiveEntryNames(entries: readonly ArchiveEntry[]): readonly string[] {
  const normalizedNames: string[] = new Array<string>(entries.length);
  for (let i = 0; i < entries.length; i++) {
    const item = entries[i]!;
    // Give directories a trailing slash so the root marker "." normalizes like "./".
    const memberPath = item.directory ? `${item.path}/` : item.path;
    normalizedNames[i] = memberPath
      .split("/")
      .filter(
        (segment, index, segments) => segment && (segment !== "." || index === segments.length - 1),
      )
      .join("/");
  }
  return normalizedNames;
}

export function listArchiveFolderRows(
  entries: readonly ArchiveEntry[],
  folder: string,
): readonly ArchiveRow[] {
  let cache = archiveFolderCaches.get(entries);
  if (!cache) {
    cache = {
      normalizedNames: normalizeArchiveEntryNames(entries),
      byFolder: new Map(),
    };
    archiveFolderCaches.set(entries, cache);
  }
  const cached = cache.byFolder.get(folder);
  if (cached) return cached;
  const children = new Map<string, ArchiveRow>();
  for (let i = 0; i < entries.length; i++) {
    const item = entries[i]!;
    const name = cache.normalizedNames[i]!;
    if (!name.startsWith(folder)) continue;
    const rest = name.slice(folder.length);
    if (!rest) continue;
    const slash = rest.indexOf("/");
    const path = slash < 0 ? name : `${folder}${rest.slice(0, slash)}`;
    const directory = slash >= 0 || item.directory;
    // Files stay keyed by their raw name so `/a.txt` and `a.txt` remain two openable rows.
    const key = directory ? `d:${path}` : `f:${item.path}`;
    const previous = children.get(key);
    if (previous && directory) {
      previous.size += item.size;
      if (slash < 0 && item.directory) previous.modified = item.modified;
    } else
      children.set(key, {
        path,
        entryPath: item.path,
        directory,
        size: item.size,
        modified: slash < 0 ? item.modified : null,
        link: directory ? undefined : item.link,
      });
  }
  const sorted = [...children.values()].sort(compareArchiveRows);
  for (const row of sorted) Object.freeze(row);
  Object.freeze(sorted);
  cache.byFolder.set(folder, sorted);
  return sorted;
}

export type BinaryWorkerRequest =
  | PreviewUnlock
  | { type: "open"; kind: "archive" | "sqlite"; name: string; bytes: ArrayBuffer }
  /** Disk images run to gigabytes, so the worker reads only the ranges it needs. */
  | { type: "open"; kind: "archive"; name: string; src: string; fullDownloadLimit?: number }
  | { type: "entry"; id: number; path: string }
  | { type: "cancel-entry"; id: number }
  | { type: "rows"; table: string; page: number };

export type BinaryWorkerResult =
  | PreviewPassword
  | ({ type: "error"; id?: number } & PreviewFailure)
  | { type: "archive"; entries: ArchiveEntry[]; volume?: string; sizeBytes?: number }
  | { type: "entry"; id: number; path: string; bytes: Uint8Array<ArrayBuffer> }
  | { type: "sqlite"; tables: { name: string; count: number }[] }
  | {
      type: "rows";
      table: string;
      page: number;
      columns: string[];
      rows: Array<Array<string | { blob: number }>>;
    };
