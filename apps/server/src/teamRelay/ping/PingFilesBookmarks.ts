/**
 * Channel bookmarks on the wire (no relay change): kind 9 tagged `t=t3-bookmark` for add/update,
 * kind 7 tagged `t=t3-bookmark-state` for removal so any member can remove one under org holds.
 */
import {
  parseSafeHttpUrl,
  type PingBookmark,
  type PingBookmarkFolder,
} from "@t3tools/contracts/pingFiles";

import { KIND, tagValue, type NostrEvent } from "../nostr.ts";

export const BOOKMARK_TOPIC = "t3-bookmark";
export const BOOKMARK_STATE_TOPIC = "t3-bookmark-state";

const BOOKMARK_TAG = "t3_bookmark";
const BOOKMARK_FOLDER_TAG = "t3_bookmark_folder";
const BOOKMARK_STATE_TAG = "t3_bookmark_state";

const ITEM_ID = /^[A-Za-z0-9_-]{8,64}$/;
const MAX_TITLE = 120;
const MAX_FOLDER_NAME = 80;
const MAX_EMOJI = 16;

/** True for a kind 9 bookmark or bookmark-folder event; never shown as a chat message. */
export const isBookmarkEvent = (event: Pick<NostrEvent, "kind" | "tags">): boolean =>
  event.kind === KIND.chat &&
  event.tags.some(
    (tag) =>
      (tag[0] === "t" && tag[1] === BOOKMARK_TOPIC) ||
      tag[0] === BOOKMARK_TAG ||
      tag[0] === BOOKMARK_FOLDER_TAG,
  );

/** True for a kind 7 bookmark removal reaction; never shown as a message reaction. */
export const isBookmarkReaction = (event: Pick<NostrEvent, "kind" | "tags">): boolean =>
  event.kind === KIND.reaction &&
  event.tags.some(
    (tag) => (tag[0] === "t" && tag[1] === BOOKMARK_STATE_TOPIC) || tag[0] === BOOKMARK_STATE_TAG,
  );

const cleanEmoji = (value: string | undefined): string => value?.trim().slice(0, MAX_EMOJI) ?? "";

export const bookmarkDraft = (input: {
  readonly groupId: string;
  readonly id: string;
  readonly url: string;
  readonly title: string;
  readonly emoji?: string | undefined;
  readonly folderId?: string | undefined;
}) => {
  const emoji = cleanEmoji(input.emoji);
  const prefix = emoji ? `${emoji} ` : "";
  return {
    kind: KIND.chat,
    tags: [
      ["h", input.groupId],
      ["t", BOOKMARK_TOPIC],
      [BOOKMARK_TAG, input.id, input.url, input.title, emoji, input.folderId ?? ""],
    ],
    content: `${prefix}Bookmark: ${input.title} (${input.url})`,
  };
};

export const bookmarkFolderDraft = (input: {
  readonly groupId: string;
  readonly id: string;
  readonly name: string;
  readonly emoji?: string | undefined;
}) => {
  const emoji = cleanEmoji(input.emoji);
  const prefix = emoji ? `${emoji} ` : "";
  return {
    kind: KIND.chat,
    tags: [
      ["h", input.groupId],
      ["t", BOOKMARK_TOPIC],
      [BOOKMARK_FOLDER_TAG, input.id, input.name, emoji],
    ],
    content: `${prefix}Bookmark folder: ${input.name}`,
  };
};

export const bookmarkRemoveDraft = (input: {
  readonly groupId: string;
  readonly targetEventId: string;
  readonly itemId: string;
}) => ({
  kind: KIND.reaction,
  tags: [
    ["h", input.groupId],
    ["e", input.targetEventId],
    ["t", BOOKMARK_STATE_TOPIC],
    [BOOKMARK_STATE_TAG, input.itemId, "removed"],
  ],
  content: "-",
});

type ParsedBookmarkEvent =
  | {
      readonly _tag: "bookmark";
      readonly id: string;
      readonly url: string;
      readonly title: string;
      readonly emoji?: string;
      readonly folderId?: string;
      readonly author: string;
      readonly createdAt: number;
      readonly eventId: string;
    }
  | {
      readonly _tag: "folder";
      readonly id: string;
      readonly name: string;
      readonly emoji?: string;
      readonly author: string;
      readonly createdAt: number;
      readonly eventId: string;
    };

const parseBookmarkEvent = (
  event: NostrEvent,
  expectedGroupId?: string,
): ParsedBookmarkEvent | null => {
  if (event.kind !== KIND.chat) return null;
  const groupId = tagValue(event, "h");
  if (!groupId || (expectedGroupId !== undefined && groupId !== expectedGroupId)) return null;

  const bookmarkTag = event.tags.find((tag) => tag[0] === BOOKMARK_TAG);
  if (bookmarkTag) {
    const [, id, rawUrl, rawTitle, rawEmoji, rawFolderId] = bookmarkTag;
    const parsedUrl = rawUrl ? parseSafeHttpUrl(rawUrl) : null;
    const title = rawTitle?.trim().slice(0, MAX_TITLE) ?? "";
    if (!id || !ITEM_ID.test(id) || !parsedUrl || title === "") return null;
    const emoji = cleanEmoji(rawEmoji);
    const folderId = rawFolderId && ITEM_ID.test(rawFolderId) ? rawFolderId : undefined;
    return {
      _tag: "bookmark",
      id,
      url: parsedUrl.href,
      title,
      ...(emoji ? { emoji } : {}),
      ...(folderId ? { folderId } : {}),
      author: event.pubkey,
      createdAt: event.created_at,
      eventId: event.id,
    };
  }

  const folderTag = event.tags.find((tag) => tag[0] === BOOKMARK_FOLDER_TAG);
  if (folderTag) {
    const [, id, rawName, rawEmoji] = folderTag;
    const name = rawName?.trim().slice(0, MAX_FOLDER_NAME) ?? "";
    if (!id || !ITEM_ID.test(id) || name === "") return null;
    const emoji = cleanEmoji(rawEmoji);
    return {
      _tag: "folder",
      id,
      name,
      ...(emoji ? { emoji } : {}),
      author: event.pubkey,
      createdAt: event.created_at,
      eventId: event.id,
    };
  }

  return null;
};

interface ParsedRemoval {
  readonly itemId: string;
  readonly targetEventId?: string;
  readonly createdAt: number;
}

const parseBookmarkRemoval = (
  event: NostrEvent,
  expectedGroupId?: string,
): ParsedRemoval | null => {
  if (event.kind !== KIND.reaction) return null;
  const groupId = tagValue(event, "h");
  if (!groupId || (expectedGroupId !== undefined && groupId !== expectedGroupId)) return null;
  const stateTag = event.tags.find((tag) => tag[0] === BOOKMARK_STATE_TAG);
  if (!stateTag || !stateTag[1] || !ITEM_ID.test(stateTag[1]) || stateTag[2] !== "removed") {
    return null;
  }
  const targetEventId = tagValue(event, "e");
  return {
    itemId: stateTag[1],
    ...(targetEventId ? { targetEventId } : {}),
    createdAt: event.created_at,
  };
};

const isNewer = (
  candidate: { readonly createdAt: number; readonly eventId: string },
  current: { readonly createdAt: number; readonly eventId: string },
) =>
  candidate.createdAt > current.createdAt ||
  (candidate.createdAt === current.createdAt && candidate.eventId < current.eventId);

/**
 * Projects a channel's live bookmarks and folders from its bookmark events and removal reactions.
 * Bookmarks whose folder was removed stay visible at top level so links aren't silently lost.
 */
export function projectBookmarks(input: {
  readonly groupId: string;
  readonly events: ReadonlyArray<NostrEvent>;
  readonly reactions: ReadonlyArray<NostrEvent>;
  readonly deletedIds?: ReadonlySet<string>;
}): {
  readonly bookmarks: Array<PingBookmark>;
  readonly folders: Array<PingBookmarkFolder>;
} {
  const deleted = input.deletedIds ?? new Set<string>();
  const latestBookmarks = new Map<
    string,
    { readonly record: Extract<ParsedBookmarkEvent, { _tag: "bookmark" }>; firstAt: number }
  >();
  const latestFolders = new Map<
    string,
    { readonly record: Extract<ParsedBookmarkEvent, { _tag: "folder" }>; firstAt: number }
  >();

  for (const event of input.events) {
    if (deleted.has(event.id)) continue;
    const parsed = parseBookmarkEvent(event, input.groupId);
    if (!parsed) continue;
    if (parsed._tag === "bookmark") {
      const held = latestBookmarks.get(parsed.id);
      if (!held) {
        latestBookmarks.set(parsed.id, { record: parsed, firstAt: parsed.createdAt });
      } else {
        const firstAt = Math.min(held.firstAt, parsed.createdAt);
        latestBookmarks.set(parsed.id, {
          record: isNewer(parsed, held.record) ? parsed : held.record,
          firstAt,
        });
      }
    } else {
      const held = latestFolders.get(parsed.id);
      if (!held) {
        latestFolders.set(parsed.id, { record: parsed, firstAt: parsed.createdAt });
      } else {
        const firstAt = Math.min(held.firstAt, parsed.createdAt);
        latestFolders.set(parsed.id, {
          record: isNewer(parsed, held.record) ? parsed : held.record,
          firstAt,
        });
      }
    }
  }

  const removals = new Map<string, Array<ParsedRemoval>>();
  for (const reaction of input.reactions) {
    if (deleted.has(reaction.id)) continue;
    const parsed = parseBookmarkRemoval(reaction, input.groupId);
    if (!parsed) continue;
    const list = removals.get(parsed.itemId) ?? [];
    list.push(parsed);
    removals.set(parsed.itemId, list);
  }

  const isRemoved = (
    itemId: string,
    latest: { readonly createdAt: number; readonly eventId: string },
  ) => {
    const list = removals.get(itemId);
    if (!list) return false;
    return list.some(
      (removal) =>
        removal.targetEventId === latest.eventId || removal.createdAt >= latest.createdAt,
    );
  };

  const folders: Array<PingBookmarkFolder> = [];
  for (const { record, firstAt } of latestFolders.values()) {
    if (isRemoved(record.id, record)) continue;
    folders.push({
      id: record.id,
      name: record.name,
      ...(record.emoji ? { emoji: record.emoji } : {}),
      createdAt: firstAt,
      updatedAt: record.createdAt,
      author: record.author,
      eventId: record.eventId,
    });
  }
  folders.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const liveFolderIds = new Set(folders.map((folder) => folder.id));

  const bookmarks: Array<PingBookmark> = [];
  for (const { record, firstAt } of latestBookmarks.values()) {
    if (isRemoved(record.id, record)) continue;
    bookmarks.push({
      id: record.id,
      url: record.url,
      title: record.title,
      ...(record.emoji ? { emoji: record.emoji } : {}),
      ...(record.folderId && liveFolderIds.has(record.folderId)
        ? { folderId: record.folderId }
        : {}),
      createdAt: firstAt,
      updatedAt: record.createdAt,
      author: record.author,
      eventId: record.eventId,
    });
  }
  bookmarks.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));

  return { bookmarks, folders };
}
