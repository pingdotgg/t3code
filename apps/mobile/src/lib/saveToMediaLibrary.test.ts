import { expect, it, vi } from "vite-plus/test";

const native = vi.hoisted(() => ({ saveToMediaLibrary: vi.fn(async () => {}) }));

vi.mock("expo", () => ({ requireNativeModule: () => native }));
vi.mock("react-native", () => ({ Platform: { OS: "android", Version: 34 } }));

import { mediaLibraryKind, saveToMediaLibrary } from "./saveToMediaLibrary";

it("hands the native module a lowercase MIME type, which picks the gallery folder", async () => {
  expect(mediaLibraryKind("Video/MP4")).toBe("video");

  await saveToMediaLibrary("file:///cache/clip.mp4", "Video/MP4; codecs=avc1", "clip.mp4");

  expect(native.saveToMediaLibrary).toHaveBeenCalledWith(
    "file:///cache/clip.mp4",
    "video/mp4",
    "clip.mp4",
  );
});
