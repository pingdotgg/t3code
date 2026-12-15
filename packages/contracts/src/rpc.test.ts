import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { AssetCreateUrlResult, AttachmentCreateUploadUrlResult } from "./assets.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import { AuthOrchestrationOperateScope, AuthSourceControlWriteScope } from "./auth.ts";
import { clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import { ThreadHandoffStartInput, WS_METHODS, WsRpcGroup } from "./rpc.ts";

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
});

describe("thread handoff start", () => {
  const decode = Schema.decodeUnknownExit(ThreadHandoffStartInput);
  const move = { threadId: "thread-1", environmentId: "environment-box" };
  const provisionProject = {
    action: "clone",
    repository: "git@github.com:octocat/t3code.git",
    workspaceRoot: "/home/me/t3code",
  };

  it("names a project there or a repository to provision, never both", () => {
    expect(Exit.isSuccess(decode(move))).toBe(true);
    expect(Exit.isSuccess(decode({ ...move, projectId: "project-1" }))).toBe(true);
    expect(Exit.isSuccess(decode({ ...move, provisionProject }))).toBe(true);
    expect(Exit.isFailure(decode({ ...move, projectId: "project-1", provisionProject }))).toBe(
      true,
    );
  });

  it("needs source control write only to provision the project", () => {
    const both = [AuthOrchestrationOperateScope, AuthSourceControlWriteScope];
    expect(clientRpcRequiredScopes(WS_METHODS.threadHandoffStart, move)).toEqual([
      AuthOrchestrationOperateScope,
    ]);
    expect(
      clientRpcRequiredScopes(WS_METHODS.threadHandoffStart, { ...move, provisionProject }),
    ).toEqual(both);
    expect(clientRpcRequiredScopes(WS_METHODS.threadHandoffPreviewProvision, move)).toEqual(both);
  });
});
