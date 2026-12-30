import {
  classifyPingFile,
  extractPingLinks,
  parseSafeHttpUrl,
  type ExtractedPingLink,
  type PingBookmark,
  type PingBookmarkFolder,
  type PingFileCategory,
  type PingFileEntry,
} from "@t3tools/contracts/pingFiles";
import type { TeamRelayChatPerson } from "@t3tools/contracts/teamRelayChat";

export { classifyPingFile, extractPingLinks, parseSafeHttpUrl, type ExtractedPingLink };

/** Whether a file can be opened in Ping's in-app preview dialog (beyond inline raster images). */
export function isPingFilePreviewable(category: PingFileCategory): boolean {
  return category !== "other";
}

export interface PingFileFilters {
  readonly query?: string;
  readonly category?: PingFileCategory | "all";
  readonly author?: string;
  readonly groupId?: string;
}

/** Resolves any secondary device key of a person to their main key. */
function mainPubkeyOf(pubkey: string, people: ReadonlyArray<TeamRelayChatPerson>): string {
  return people.find((person) => person.pubkey === pubkey)?.sameAs ?? pubkey;
}

/** Pure client-side filtering for both conversation Files tab and `/ping/files` browser. */
export function filterPingFiles(
  files: ReadonlyArray<PingFileEntry>,
  filters: PingFileFilters,
  people: ReadonlyArray<TeamRelayChatPerson> = [],
): ReadonlyArray<PingFileEntry> {
  const query = filters.query?.trim().toLowerCase() ?? "";
  const category = filters.category && filters.category !== "all" ? filters.category : null;
  const targetAuthor = filters.author ? mainPubkeyOf(filters.author, people) : null;
  const groupId = filters.groupId || null;
  return files.filter((file) => {
    if (groupId !== null && file.groupId !== groupId) return false;
    if (category !== null && file.category !== category) return false;
    if (targetAuthor !== null && mainPubkeyOf(file.author, people) !== targetAuthor) return false;
    if (query !== "" && !file.name.toLowerCase().includes(query)) return false;
    return true;
  });
}

export interface GroupedPingBookmarks {
  readonly ungrouped: ReadonlyArray<PingBookmark>;
  readonly folders: ReadonlyArray<{
    readonly folder: PingBookmarkFolder;
    readonly bookmarks: ReadonlyArray<PingBookmark>;
  }>;
}

/** Groups channel bookmarks under their folders; bookmarks whose folder was removed stay visible ungrouped. */
export function groupPingBookmarks(
  bookmarks: ReadonlyArray<PingBookmark>,
  folders: ReadonlyArray<PingBookmarkFolder>,
): GroupedPingBookmarks {
  const folderIds = new Set(folders.map((folder) => folder.id));
  const byFolder = new Map<string, PingBookmark[]>();
  const ungrouped: PingBookmark[] = [];
  for (const bookmark of bookmarks) {
    if (bookmark.folderId && folderIds.has(bookmark.folderId)) {
      const list = byFolder.get(bookmark.folderId) ?? [];
      list.push(bookmark);
      byFolder.set(bookmark.folderId, list);
    } else {
      ungrouped.push(bookmark);
    }
  }
  return {
    ungrouped,
    folders: folders.map((folder) => ({
      folder,
      bookmarks: byFolder.get(folder.id) ?? [],
    })),
  };
}

/** Detects whether a byte sample looks like binary data (contains NUL bytes). */
export function isLikelyBinaryBytes(bytes: Uint8Array): boolean {
  const sampleLength = Math.min(bytes.byteLength, 8192);
  for (let index = 0; index < sampleLength; index += 1) {
    if (bytes[index] === 0) return true;
  }
  return false;
}
