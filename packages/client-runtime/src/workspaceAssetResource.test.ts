import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { workspaceAssetResource } from "./workspaceAssetResource.ts";

describe("workspaceAssetResource", () => {
  const threadId = ThreadId.make("thread-1");
  const input = {
    kind: "workspace-file" as const,
    workspaceRoot: "/repo",
    absolutePath: "/repo/docs/index.html",
  };

  // regression: #21067 images outside the workspace load through the host media resource
  it("serves a file outside the workspace as host media and keeps workspace files on workspace access", () => {
    expect(
      workspaceAssetResource({ ...input, threadId, absolutePath: "/tmp/screenshots/shot.png" }),
    ).toEqual({ _tag: "media-file", threadId, path: "/tmp/screenshots/shot.png" });
    expect(workspaceAssetResource({ ...input, threadId })).toEqual({
      _tag: "workspace-file",
      threadId,
      path: "/repo/docs/index.html",
    });
    expect(
      workspaceAssetResource({
        ...input,
        threadId,
        kind: "media-file",
        absolutePath: "/repo/clip.mp4",
      }),
    ).toEqual({ _tag: "media-file", threadId, path: "/repo/clip.mp4" });
  });

  it.each([
    ["/repo", "/repo/docs/index.html", "docs/index.html"],
    ["/repo", "/elsewhere/index.html", "/elsewhere/index.html"],
    ["/repo", "/repo/~/index.html", "./~/index.html"],
    ["C:\\repo", "C:\\repo\\docs\\index.html", "docs/index.html"],
  ])(
    "names the workspace %s for a draft and sends %s as %s",
    (workspaceRoot, absolutePath, path) => {
      expect(
        workspaceAssetResource({ ...input, threadId: null, workspaceRoot, absolutePath }),
      ).toEqual({ _tag: "draft-workspace-file", cwd: workspaceRoot, path });
    },
  );
});
