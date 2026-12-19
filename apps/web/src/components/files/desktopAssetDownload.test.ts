import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { desktopAssetDownloadDedupeKey } from "./desktopAssetDownload";

const environmentId = "env-1" as EnvironmentId;
const threadId = "thread-1" as ThreadId;

describe("desktopAssetDownloadDedupeKey", () => {
  it("joins every entry point that saves the same host file", () => {
    const keys = new Set([
      desktopAssetDownloadDedupeKey(environmentId, {
        _tag: "draft-workspace-file",
        cwd: "/repo",
        path: "/repo/media/clip.mp4",
        disposition: "attachment",
      }),
      desktopAssetDownloadDedupeKey(environmentId, {
        _tag: "draft-workspace-file",
        cwd: "/repo",
        path: "media/clip.mp4",
      }),
      desktopAssetDownloadDedupeKey(environmentId, {
        _tag: "media-file",
        threadId,
        path: "/repo/media/clip.mp4",
      }),
      desktopAssetDownloadDedupeKey(environmentId, {
        _tag: "workspace-file",
        threadId,
        path: "/repo/media/clip.mp4",
      }),
    ]);
    expect(keys.size).toBe(1);
    expect(
      desktopAssetDownloadDedupeKey(environmentId, { _tag: "attachment", attachmentId: "clip" }),
    ).not.toBe([...keys][0]);
  });
});
