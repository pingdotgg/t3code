import type { RecentPhoto } from "@t3tools/client-runtime/attachment-picker";
import { describe, expect, it } from "vite-plus/test";

import { createRecentPhotosStore, recentsModeFor } from "./recentPhotosStore";

describe("createRecentPhotosStore", () => {
  it("queries PhotoKit directly with includeVideos=false so image-only callers do not starve on video-heavy rolls", async () => {
    const calls: Array<{ readonly limit: number; readonly includeVideos: boolean }> = [];
    const videosOnlyRoll: RecentPhoto[] = Array.from({ length: 60 }, (_, index) => ({
      id: `vid-${index}`,
      createdAt: 1_700_000_000_000 - index * 1000,
      isScreenshot: false,
      mediaType: "video",
      duration: 12,
    }));
    const photosRoll: RecentPhoto[] = Array.from({ length: 60 }, (_, index) => ({
      id: `img-${index}`,
      createdAt: 1_699_000_000_000 - index * 1000,
      isScreenshot: false,
      mediaType: "photo",
      duration: null,
    }));

    const store = createRecentPhotosStore(async (limit, includeVideos) => {
      calls.push({ limit, includeVideos });
      return includeVideos ? videosOnlyRoll.slice(0, limit) : photosRoll.slice(0, limit);
    }, 60);

    await store.fetchLimit(recentsModeFor(true), 60, false);
    await store.fetchLimit(recentsModeFor(false), 60, false);

    expect(calls).toEqual([
      { limit: 60, includeVideos: true },
      { limit: 60, includeVideos: false },
    ]);
    expect(store.read("all").photos).toHaveLength(60);
    expect(store.read("all").photos[0]).toMatchObject({
      id: "vid-0",
      mediaType: "video",
      duration: 12,
    });
    expect(store.read("photos").photos).toHaveLength(60);
    expect(store.read("photos").photos[0]).toMatchObject({
      id: "img-0",
      mediaType: "photo",
      duration: null,
    });
  });

  it("defensively strips videos in photo-only mode if an older native binary ignores includeVideos", async () => {
    const store = createRecentPhotosStore(
      async () => [
        { id: "v1", createdAt: 2, isScreenshot: false, mediaType: "video", duration: 5 },
        { id: "p1", createdAt: 1, isScreenshot: true, mediaType: "photo", duration: null },
      ],
      60,
    );

    await store.fetchLimit("photos", 60, false);
    expect(store.read("photos").photos).toEqual([
      { id: "p1", createdAt: 1, isScreenshot: true, mediaType: "photo", duration: null },
    ]);
    expect(store.read("photos").hasMore).toBe(false);
  });

  it("tracks loadMore paging independently per mode", async () => {
    const seenLimits: Array<[string, number]> = [];
    const store = createRecentPhotosStore(async (limit, includeVideos) => {
      seenLimits.push([includeVideos ? "all" : "photos", limit]);
      return Array.from({ length: limit }, (_, index) => ({
        id: `${includeVideos ? "all" : "photos"}-${index}`,
        createdAt: index,
        isScreenshot: false,
        mediaType: includeVideos && index % 2 === 0 ? "video" : "photo",
        duration: includeVideos && index % 2 === 0 ? 4 : null,
      }));
    }, 20);

    await store.fetchLimit("photos", 20, false);
    await store.loadMore("photos");

    expect(seenLimits).toEqual([
      ["photos", 20],
      ["photos", 40],
    ]);
    expect(store.read("photos").photos).toHaveLength(40);
    expect(store.read("all").loaded).toBe(false);
  });
});
