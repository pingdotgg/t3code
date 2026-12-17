import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import {
  AssetCreateUrlInput,
  AssetCreateUrlResult,
  AttachmentCreateUploadUrlResult,
  SOURCE_CONTROL_MEDIA_ASSET,
} from "./assets.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import { WS_METHODS, WsRpcGroup } from "./rpc.ts";

describe("WebSocket RPC contracts", () => {
  it("only accepts asset and upload URLs on their own server routes", () => {
    const decodeAsset = Schema.decodeUnknownExit(AssetCreateUrlResult);
    const decodeUpload = Schema.decodeUnknownExit(AttachmentCreateUploadUrlResult);
    const expiresAt = 10_000;

    expect(
      Exit.isSuccess(
        decodeAsset({ relativeUrl: "/api/assets/token.sig/my%20file.png", expiresAt }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decodeUpload({
          relativeUrl: "/api/attachments/upload/token.sig",
          expiresAt,
          attachmentId: "attachment",
        }),
      ),
    ).toBe(true);

    for (const relativeUrl of [
      "data:text/plain,hello",
      "file:///tmp/document",
      "https://other.example/document",
      "//other.example/document",
      "/api/assets/token/../../../other",
    ]) {
      expect(Exit.isFailure(decodeAsset({ relativeUrl, expiresAt }))).toBe(true);
      expect(
        Exit.isFailure(decodeUpload({ relativeUrl, expiresAt, attachmentId: "attachment" })),
      ).toBe(true);
    }
  });

  it("rejects server-internal commands sent to dispatchCommand", () => {
    const dispatchCommand = WsRpcGroup.requests.get(ORCHESTRATION_V2_WS_METHODS.dispatchCommand);
    if (dispatchCommand === undefined) throw new Error("dispatchCommand is not registered");
    const decode = Schema.decodeUnknownExit(dispatchCommand.payloadSchema);

    expect(
      Exit.isFailure(
        decode({
          type: "checkpoint.rollback.fail",
          commandId: "forged-rollback-failure",
          threadId: "thread-1",
          requestId: "rollback-1",
          message: "Forged failure.",
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decode({
          type: "checkpoint.rollback",
          commandId: "rollback-1",
          threadId: "thread-1",
          scopeId: "scope-1",
          checkpointId: "checkpoint-1",
        }),
      ),
    ).toBe(true);
  });

  it("lets the server pick a new worktree's folder", () => {
    const createWorktree = WsRpcGroup.requests.get(WS_METHODS.vcsCreateWorktree);
    if (createWorktree === undefined) throw new Error("vcs.createWorktree is not registered");
    const decode = Schema.decodeUnknownExit(createWorktree.payloadSchema);
    const request = { cwd: "/repo", refName: "main", newRefName: "feature/x" };

    expect(Exit.isSuccess(decode({ ...request, path: null }))).toBe(true);
    expect(Exit.isFailure(decode({ ...request, path: "/repo/.git/hooks" }))).toBe(true);
  });

  it("project-favicon asset resource keeps leading whitespace in file names", () => {
    const decodeAssetInput = Schema.decodeUnknownSync(AssetCreateUrlInput);
    const decoded = decodeAssetInput({
      resource: {
        _tag: "project-favicon",
        cwd: "/tmp/repo",
        path: " logo.png",
      },
    });
    expect(decoded.resource._tag === "project-favicon" ? decoded.resource.path : null).toBe(
      " logo.png",
    );
  });

  it("workspace and media asset resources keep edge whitespace in file paths and cwd", () => {
    const decodeAssetInput = Schema.decodeUnknownSync(AssetCreateUrlInput);
    const spacedCwd = "/tmp/wt ";
    const spacedFile = " logo.png";

    const draft = decodeAssetInput({
      resource: {
        _tag: "draft-workspace-file",
        cwd: spacedCwd,
        path: spacedFile,
      },
    });
    const workspace = decodeAssetInput({
      resource: {
        _tag: "workspace-file",
        threadId: "thread-1",
        path: spacedFile,
      },
    });
    const media = decodeAssetInput({
      resource: {
        _tag: "media-file",
        threadId: "thread-1",
        path: spacedFile,
      },
    });
    const hostMedia = decodeAssetInput({
      resource: {
        _tag: SOURCE_CONTROL_MEDIA_ASSET,
        cwd: spacedCwd,
        url: "https://example.com/image.png",
      },
    });
    const favicon = decodeAssetInput({
      resource: { _tag: "project-favicon", cwd: spacedCwd },
    });

    expect(draft.resource._tag === "draft-workspace-file" ? draft.resource.cwd : null).toBe(
      spacedCwd,
    );
    expect(draft.resource._tag === "draft-workspace-file" ? draft.resource.path : null).toBe(
      spacedFile,
    );
    expect(workspace.resource._tag === "workspace-file" ? workspace.resource.path : null).toBe(
      spacedFile,
    );
    expect(media.resource._tag === "media-file" ? media.resource.path : null).toBe(spacedFile);
    expect(
      hostMedia.resource._tag === SOURCE_CONTROL_MEDIA_ASSET ? hostMedia.resource.cwd : null,
    ).toBe(spacedCwd);
    expect(favicon.resource._tag === "project-favicon" ? favicon.resource.cwd : null).toBe(
      spacedCwd,
    );
  });
});
