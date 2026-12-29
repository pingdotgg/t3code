import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import {
  AssetCreateUrlInput,
  AssetCreateUrlResult,
  AttachmentCreateUploadUrlResult,
  SOURCE_CONTROL_MEDIA_ASSET,
} from "./assets.ts";
import { ThreadId } from "./baseSchemas.ts";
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

  it("preserves leading and trailing spaces in asset resource paths and workspaces", () => {
    const encodeInput = Schema.encodeUnknownSync(AssetCreateUrlInput);
    const decodeInput = Schema.decodeUnknownSync(AssetCreateUrlInput);
    const decodeInputExit = Schema.decodeUnknownExit(AssetCreateUrlInput);
    const decodeResult = Schema.decodeUnknownSync(AssetCreateUrlResult);
    const threadId = ThreadId.make("thread-1");

    const resources = [
      { _tag: "workspace-file" as const, threadId, path: " report.png" },
      { _tag: "workspace-file" as const, threadId, path: " dir /report.png" },
      {
        _tag: "media-file" as const,
        threadId,
        path: "/tmp/project/ report.png ",
        disposition: "attachment" as const,
      },
      { _tag: "media-file" as const, threadId, path: " " },
      {
        _tag: "draft-workspace-file" as const,
        cwd: "/tmp/project ",
        path: " report.png ",
        disposition: "attachment" as const,
      },
      {
        _tag: "project-favicon" as const,
        cwd: "/tmp/project ",
        path: " icon.png",
      },
      {
        _tag: "native-app-icon" as const,
        app: { _tag: "app-path" as const, path: "/Applications/My.app " },
      },
      {
        _tag: SOURCE_CONTROL_MEDIA_ASSET,
        cwd: "/tmp/project ",
        url: "https://raw.githubusercontent.com/owner/repo/main/shot.png",
      },
    ];

    for (const resource of resources) {
      const encoded = encodeInput({ resource });
      expect(encoded.resource).toEqual(resource);
      expect(decodeInput(encoded).resource).toEqual(resource);
    }

    expect(
      decodeResult({
        relativeUrl: "/api/assets/token.sig/%20icon.png",
        expiresAt: 10_000,
        sourcePath: " icon.png",
      }).sourcePath,
    ).toBe(" icon.png");

    expect(
      Exit.isFailure(decodeInputExit({ resource: { _tag: "workspace-file", threadId, path: "" } })),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeInputExit({
          resource: { _tag: "draft-workspace-file", cwd: "   ", path: " report.png" },
        }),
      ),
    ).toBe(true);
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
});
