import type { RecentPhoto } from "@t3tools/client-runtime/attachment-picker";

export type RecentsMode = "all" | "photos";

export interface RecentPhotosSnapshot {
  readonly photos: readonly RecentPhoto[];
  readonly loaded: boolean;
  readonly limit: number;
  readonly hasMore: boolean;
  readonly fetchingMore: boolean;
}

export interface RecentPhotosStore {
  readonly read: (mode: RecentsMode) => RecentPhotosSnapshot;
  readonly subscribe: (mode: RecentsMode, listener: () => void) => () => void;
  readonly fetchLimit: (mode: RecentsMode, limit: number, isMore: boolean) => Promise<void>;
  readonly loadMore: (mode: RecentsMode) => Promise<void>;
}

interface RecentsChannel {
  snapshot: RecentPhotosSnapshot;
  readonly listeners: Set<() => void>;
  fetchSerial: number;
}

export const RECENT_PHOTOS_PAGE_SIZE = 60;
const EMPTY_PHOTOS: readonly RecentPhoto[] = [];

export function recentsModeFor(includeVideos: boolean): RecentsMode {
  return includeVideos ? "all" : "photos";
}

function createInitialSnapshot(pageSize: number): RecentPhotosSnapshot {
  return {
    photos: EMPTY_PHOTOS,
    loaded: false,
    limit: pageSize,
    hasMore: true,
    fetchingMore: false,
  };
}

function createChannel(pageSize: number): RecentsChannel {
  return {
    snapshot: createInitialSnapshot(pageSize),
    listeners: new Set(),
    fetchSerial: 0,
  };
}

/**
 * Maintains separate recent-media caches for mixed media (`"all"`) and photo-only (`"photos"`)
 * callers so image-only sheets query PhotoKit directly with `includeVideos = false` and never
 * starve when the newest library entries are videos.
 */
export function createRecentPhotosStore(
  readPage: (limit: number, includeVideos: boolean) => Promise<readonly RecentPhoto[] | null>,
  pageSize = RECENT_PHOTOS_PAGE_SIZE,
): RecentPhotosStore {
  const channels: Record<RecentsMode, RecentsChannel> = {
    all: createChannel(pageSize),
    photos: createChannel(pageSize),
  };

  const publish = (mode: RecentsMode, next: RecentPhotosSnapshot) => {
    const channel = channels[mode];
    channel.snapshot = next;
    for (const listener of channel.listeners) listener();
  };

  const fetchLimit = async (mode: RecentsMode, limit: number, isMore: boolean): Promise<void> => {
    const channel = channels[mode];
    const includeVideos = mode === "all";
    const serial = ++channel.fetchSerial;
    if (isMore) {
      publish(mode, { ...channel.snapshot, fetchingMore: true });
    }
    try {
      const rows = await readPage(limit, includeVideos);
      if (rows === null || serial !== channel.fetchSerial) {
        if (isMore && serial === channel.fetchSerial) {
          publish(mode, { ...channel.snapshot, fetchingMore: false });
        }
        return;
      }
      const normalized = rows
        .map<RecentPhoto>((row) => ({
          id: row.id,
          createdAt: row.createdAt,
          isScreenshot: row.isScreenshot,
          mediaType: row.mediaType === "video" ? "video" : "photo",
          duration: row.mediaType === "video" ? (row.duration ?? null) : null,
        }))
        .filter((photo) => includeVideos || photo.mediaType !== "video");
      publish(mode, {
        photos: normalized,
        loaded: true,
        limit,
        hasMore: rows.length >= limit,
        fetchingMore: false,
      });
    } catch (error) {
      if (isMore && serial === channel.fetchSerial) {
        publish(mode, { ...channel.snapshot, fetchingMore: false });
      }
      throw error;
    }
  };

  return {
    read: (mode) => channels[mode].snapshot,
    subscribe: (mode, listener) => {
      const channel = channels[mode];
      channel.listeners.add(listener);
      return () => {
        channel.listeners.delete(listener);
      };
    },
    fetchLimit,
    loadMore: async (mode) => {
      const current = channels[mode].snapshot;
      if (!current.hasMore || current.fetchingMore) return;
      await fetchLimit(mode, current.limit + pageSize, true);
    },
  };
}
