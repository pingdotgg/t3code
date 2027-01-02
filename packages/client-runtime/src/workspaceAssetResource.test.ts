import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { workspaceAssetResource } from "./workspaceAssetResource.ts";

describe("workspaceAssetResource", () => {
  const threadId = ThreadId.make("thread-1");

  // regression: #21067 images outside the workspace load through the host media resource
  it.each([
    ["docs/index.html", "workspace-file", "/repo/docs/index.html"],
    ["clip.mp4", "media-file", "/repo/clip.mp4"],
    ["/tmp/screenshots/shot.png", "media-file", "/tmp/screenshots/shot.png"],
  ])("serves a thread's %s as a %s", (path, _tag, absolutePath) => {
    expect(workspaceAssetResource({ threadId, workspaceRoot: "/repo", path })).toEqual({
      _tag,
      threadId,
      path: absolutePath,
    });
  });

  it("keeps workspace access only inside the workspace when the viewer asks for it", () => {
    const input = { kind: "workspace-file", threadId, workspaceRoot: "/repo" } as const;
    expect(workspaceAssetResource({ ...input, path: "/repo/a.png" })._tag).toBe("workspace-file");
    expect(workspaceAssetResource({ ...input, path: "/tmp/a.png" })._tag).toBe("media-file");
  });

  it("serves a thread's absolute path while its workspace is unknown", () => {
    const path = "/repo/diagram.png";
    expect(workspaceAssetResource({ threadId, workspaceRoot: null, path })).toEqual({
      _tag: "media-file",
      threadId,
      path,
    });
  });

  it.each(["docs/index.html", "clip.mp4", "/tmp/shot.png"])(
    "names the workspace for a draft's %s, which the server cannot resolve from a thread",
    (path) => {
      expect(workspaceAssetResource({ threadId: null, workspaceRoot: "/repo", path })).toEqual({
        _tag: "draft-workspace-file",
        cwd: "/repo",
        path,
      });
    },
  );
});
