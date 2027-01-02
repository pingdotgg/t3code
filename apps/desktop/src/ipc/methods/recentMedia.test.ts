import * as NodeServices from "@effect/platform-node/NodeServices";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  classifyRecentMediaFile,
  classifyRecentMediaImage,
  readBoundedRegularFile,
  readTrackedRecentMediaFile,
  registerTrackedMedia,
  scanRecentMediaDirectories,
} from "./recentMedia.ts";

const OLDER_TIME = DateTime.toDate(DateTime.makeUnsafe(1_700_000_000_000));
const NEWER_TIME = DateTime.toDate(DateTime.makeUnsafe(1_700_000_010_000));
const NEWEST_TIME = DateTime.toDate(DateTime.makeUnsafe(1_700_000_020_000));

describe("recentMedia", () => {
  it("classifies screenshots, screen recordings, images, and videos cleanly", () => {
    expect(classifyRecentMediaImage("Screenshot 2026-12-26 at 4.04.35 PM.png", "desktop")).toEqual({
      mimeType: "image/png",
      source: "screenshot",
    });
    expect(classifyRecentMediaImage("photo.HEIC", "downloads")).toEqual({
      mimeType: "image/heic",
      source: "downloads",
    });
    expect(classifyRecentMediaImage("notes.pdf", "desktop")).toBeNull();
    expect(
      classifyRecentMediaFile("Screen Recording 2026-12-29 at 9.45.00 AM.mov", "desktop", {
        includeVideos: true,
      }),
    ).toEqual({
      mimeType: "video/quicktime",
      mediaKind: "video",
      source: "screenshot",
    });
    expect(
      classifyRecentMediaFile("ScreenRecording_12-29-2026 09-41-10_1.mp4", "downloads", {
        includeVideos: true,
      }),
    ).toEqual({
      mimeType: "video/mp4",
      mediaKind: "video",
      source: "screenshot",
    });
    expect(classifyRecentMediaFile("demo.mp4", "movies", { includeVideos: true })).toEqual({
      mimeType: "video/mp4",
      mediaKind: "video",
      source: "movies",
    });
    expect(classifyRecentMediaFile("demo.mp4", "movies", { includeVideos: false })).toBeNull();
    expect(
      classifyRecentMediaFile("vitest.config.mts", "desktop", { includeVideos: true }),
    ).toBeNull();
  });

  it.effect(
    "scans directories shallowly, enforces video opt-in and size caps, and orders newest first",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-recent-media-" });
        const moviesDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-recent-movies-" });

        const older = path.join(dir, "older.jpg");
        const newer = path.join(dir, "Screenshot 2026-12-26.png");
        const recording = path.join(moviesDir, "ScreenRecording_12-29-2026_1.mp4");
        const oversizedVideo = path.join(moviesDir, "huge.mp4");
        const ignoredDoc = path.join(dir, "report.pdf");
        const hidden = path.join(dir, ".hidden.png");

        yield* fs.writeFile(older, new Uint8Array([1, 2, 3]));
        yield* fs.writeFile(newer, new Uint8Array([4, 5, 6]));
        yield* fs.writeFile(recording, new Uint8Array([9, 8, 7]));
        yield* fs.writeFile(oversizedVideo, new Uint8Array([1]));
        yield* fs.truncate(oversizedVideo, PROVIDER_SEND_TURN_MAX_FILE_BYTES + 1);
        yield* fs.writeFile(ignoredDoc, new TextEncoder().encode("pdf"));
        yield* fs.writeFile(hidden, new Uint8Array([7, 8]));

        yield* fs.utimes(older, OLDER_TIME, OLDER_TIME);
        yield* fs.utimes(newer, NEWER_TIME, NEWER_TIME);
        yield* fs.utimes(recording, NEWEST_TIME, NEWEST_TIME);
        yield* fs.utimes(oversizedVideo, NEWEST_TIME, NEWEST_TIME);

        const imageOnly = yield* scanRecentMediaDirectories(
          [
            { path: dir, source: "desktop" },
            { path: moviesDir, source: "movies" },
            { path: path.join(dir, "does-not-exist"), source: "downloads" },
          ],
          10,
          { includeVideos: false },
        );

        expect(imageOnly.map((item) => item.name)).toEqual([
          "Screenshot 2026-12-26.png",
          "older.jpg",
        ]);
        expect(imageOnly[0]?.source).toBe("screenshot");
        expect(imageOnly[0]?.mediaKind).toBe("image");
        expect(imageOnly[1]?.source).toBe("desktop");

        const withVideos = yield* scanRecentMediaDirectories(
          [
            { path: dir, source: "desktop" },
            { path: moviesDir, source: "movies" },
          ],
          10,
          { includeVideos: true },
        );
        expect(withVideos.map((item) => item.name)).toEqual([
          "ScreenRecording_12-29-2026_1.mp4",
          "Screenshot 2026-12-26.png",
          "older.jpg",
        ]);
        expect(withVideos[0]?.mediaKind).toBe("video");
        expect(withVideos[0]?.source).toBe("screenshot");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects symlinks ending in .mp4 or .png at both scan and read time", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const scanDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-recent-symlink-scan-" });
      const secretDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-recent-secret-" });

      const secretFile = path.join(secretDir, "id_rsa");
      const realVideo = path.join(scanDir, "real.mp4");
      const videoLink = path.join(scanDir, "key.mp4");
      const imageLink = path.join(scanDir, "key.png");

      yield* fs.writeFile(secretFile, new TextEncoder().encode("PRIVATE-KEY"));
      yield* fs.writeFile(realVideo, new Uint8Array([1, 2, 3, 4]));
      yield* fs.symlink(secretFile, videoLink);
      yield* fs.symlink(secretFile, imageLink);

      const scanned = yield* scanRecentMediaDirectories(
        [{ path: scanDir, source: "downloads" }],
        10,
        { includeVideos: true },
      );
      expect(scanned.map((item) => item.name)).toEqual(["real.mp4"]);

      expect(yield* readBoundedRegularFile(videoLink, 1024, { expectedDir: scanDir })).toBeNull();
      expect(yield* readBoundedRegularFile(imageLink, 1024, { expectedDir: scanDir })).toBeNull();
      expect(yield* readBoundedRegularFile(realVideo, 1024, { expectedDir: scanDir })).toEqual(
        new Uint8Array([1, 2, 3, 4]),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects files that exceed or grow past the byte cap during read", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-recent-bounded-" });

      const exact = path.join(dir, "exact.mp4");
      const over = path.join(dir, "over.mp4");
      const growing = path.join(dir, "growing.mp4");
      yield* fs.writeFile(exact, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
      yield* fs.writeFile(over, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]));
      yield* fs.writeFile(growing, new Uint8Array([1, 2, 3, 4]));

      expect(yield* readBoundedRegularFile(exact, 8, { expectedDir: dir })).toEqual(
        new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
      );
      expect(yield* readBoundedRegularFile(over, 8, { expectedDir: dir })).toBeNull();

      // Simulate TOCTOU growth: fstat reports 4 bytes, but reading streams 10 bytes (> maxBytes 8).
      const growingPayload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      const baseFs = fs;
      const growingFs: FileSystem.FileSystem = {
        ...baseFs,
        open: (filePath, options) =>
          baseFs.open(filePath, options).pipe(
            Effect.map((file) => {
              let cursor = 0;
              return {
                ...file,
                stat: file.stat,
                read: (buffer) =>
                  Effect.sync(() => {
                    if (cursor >= growingPayload.length) return 0;
                    const count = Math.min(buffer.length, growingPayload.length - cursor);
                    buffer.set(growingPayload.subarray(cursor, cursor + count), 0);
                    cursor += count;
                    return count;
                  }),
              };
            }),
          ),
      };

      const grownRead = yield* readBoundedRegularFile(growing, 8, { expectedDir: dir }).pipe(
        Effect.provideService(FileSystem.FileSystem, growingFs),
      );
      expect(grownRead).toBeNull();
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "evicts the previous clipboard token when a newer clipboard snapshot is registered",
    () =>
      Effect.gen(function* () {
        const firstToken = registerTrackedMedia("clip-1", {
          kind: "clipboard",
          name: "clipboard-image.png",
          bytes: new Uint8Array([1, 2, 3]),
        });
        const secondToken = registerTrackedMedia("clip-2", {
          kind: "clipboard",
          name: "clipboard-image.png",
          bytes: new Uint8Array([4, 5, 6]),
        });

        expect(yield* readTrackedRecentMediaFile(firstToken)).toBeNull();
        expect(yield* readTrackedRecentMediaFile(secondToken)).toEqual({
          name: "clipboard-image.png",
          mimeType: "image/png",
          bytes: new Uint8Array([4, 5, 6]),
        });
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
