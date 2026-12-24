import { describe, expect, it } from "vite-plus/test";

import { videoMimeType } from "./video.ts";

describe("videoMimeType", () => {
  it("distinguishes Go module files from Windows MPEG recordings", () => {
    expect(
      videoMimeType({ name: "src\\GO.MOD", mimeType: "VIDEO/MPEG; charset=utf-8" }),
    ).toBeNull();
    expect(videoMimeType({ name: "cargo.mod", mimeType: "video/mpeg" })).toBe("video/mpeg");
  });

  it("recognizes a saved video with a generic picker MIME type", () => {
    expect(videoMimeType({ name: "Recording.MOV", mimeType: "application/octet-stream" })).toBe(
      "video/quicktime",
    );
  });

  it("recognizes MPEG transport-stream recordings without treating TypeScript files as video", () => {
    expect(videoMimeType({ name: "clamp.ts", mimeType: "video/mp2t" })).toBeNull();
    expect(videoMimeType({ name: "clamp.ts", mimeType: "video/vnd.dlna.mpeg-tts" })).toBeNull();
    expect(videoMimeType({ name: "clamp.mts", mimeType: "video/mp2t" })).toBeNull();
    expect(videoMimeType({ name: "recording.m2t", mimeType: "video/mp2t" })).toBe("video/mp2t");
    expect(videoMimeType({ name: "clip.m2ts", mimeType: "video/mp2t" })).toBe("video/mp2t");
    expect(videoMimeType({ name: "recording.m2t", mimeType: "video/vnd.dlna.mpeg-tts" })).toBe(
      "video/mp2t",
    );
  });

  it("keeps ASX playlists out of video when Windows labels them video/x-ms-asf", () => {
    expect(videoMimeType({ name: "radio.asx", mimeType: "video/x-ms-asf" })).toBeNull();
    expect(videoMimeType({ name: "movie.asf", mimeType: "video/x-ms-asf" })).toBe("video/x-ms-asf");
  });
});
