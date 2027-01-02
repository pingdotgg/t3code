import { describe, expect, it } from "vite-plus/test";

import { videoMimeType } from "./video.ts";

describe("videoMimeType", () => {
  it("recognizes a saved video with a generic picker MIME type", () => {
    expect(videoMimeType({ name: "Recording.MOV", mimeType: "application/octet-stream" })).toBe(
      "video/quicktime",
    );
    expect(videoMimeType({ name: "mobile.3gp", mimeType: "" })).toBe("video/3gpp");
    expect(videoMimeType({ name: "mobile.3g2", mimeType: "application/octet-stream" })).toBe(
      "video/3gpp2",
    );
    expect(videoMimeType({ name: "clip.mpeg", mimeType: "" })).toBe("video/mpeg");
    expect(videoMimeType({ name: "clip.mpg", mimeType: "application/octet-stream" })).toBe(
      "video/mpeg",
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

  it("keeps text files out of video when Windows labels them as video", () => {
    expect(videoMimeType({ name: "go.mod", mimeType: "video/mpeg" })).toBeNull();
    expect(videoMimeType({ name: "radio.asx", mimeType: "video/x-ms-asf" })).toBeNull();
    expect(videoMimeType({ name: "movie.asf", mimeType: "video/x-ms-asf" })).toBe("video/x-ms-asf");
  });
});
