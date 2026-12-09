import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { AssetCreateUrlResult, AttachmentCreateUploadUrlResult } from "./assets.ts";
import { AuthSourceControlWriteScope } from "./auth.ts";
import { CLIENT_GUARDED_RPC_SCOPES } from "./clientRpcPermissions.ts";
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

  it("validates pull request check logs and rerun checks payloads and write scope guard", () => {
    const checkLogs = WsRpcGroup.requests.get(WS_METHODS.pullRequestsCheckLogs);
    const rerunChecks = WsRpcGroup.requests.get(WS_METHODS.pullRequestsRerunChecks);
    if (checkLogs === undefined || rerunChecks === undefined) {
      throw new Error("pullRequests checkLogs/rerunChecks RPCs are not registered");
    }
    const decodeLogs = Schema.decodeUnknownExit(checkLogs.payloadSchema);
    const decodeRerun = Schema.decodeUnknownExit(rerunChecks.payloadSchema);
    const ref = { projectId: "project-1", repository: "pingdotgg/t3code", number: 42 };

    expect(Exit.isSuccess(decodeLogs(ref))).toBe(true);
    expect(
      Exit.isSuccess(
        decodeLogs({
          ...ref,
          check: "Test",
          url: "https://github.com/pingdotgg/t3code/runs/1",
          tailLines: 200,
        }),
      ),
    ).toBe(true);
    expect(Exit.isSuccess(decodeLogs({ ...ref, tailLines: 1 }))).toBe(true);
    expect(Exit.isSuccess(decodeLogs({ ...ref, tailLines: 2000 }))).toBe(true);
    expect(Exit.isFailure(decodeLogs({ ...ref, tailLines: 0 }))).toBe(true);
    expect(Exit.isFailure(decodeLogs({ ...ref, tailLines: 2001 }))).toBe(true);
    expect(Exit.isFailure(decodeLogs({ ...ref, tailLines: 10.5 }))).toBe(true);
    expect(Exit.isFailure(decodeLogs({ ...ref, check: "" }))).toBe(true);
    expect(Exit.isFailure(decodeLogs({ ...ref, url: "" }))).toBe(true);

    expect(Exit.isSuccess(decodeRerun(ref))).toBe(true);
    expect(
      Exit.isSuccess(
        decodeRerun({ ...ref, check: "Test", url: "https://github.com/pingdotgg/t3code/runs/1" }),
      ),
    ).toBe(true);
    expect(Exit.isFailure(decodeRerun({ ...ref, check: "" }))).toBe(true);
    expect(Exit.isFailure(decodeRerun({ ...ref, url: "" }))).toBe(true);

    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.pullRequestsRerunChecks]).toBe(
      AuthSourceControlWriteScope,
    );
  });
});
