import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { AssetCreateUrlResult, AttachmentCreateUploadUrlResult } from "./assets.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import { ReviewDiffPreviewResult, ReviewRepositoriesResult } from "./review.ts";
import { WS_METHODS, WsRpcGroup } from "./rpc.ts";

const decodeReviewRepositories = Schema.decodeUnknownSync(ReviewRepositoriesResult);
const decodeReviewDiffPreview = Schema.decodeUnknownSync(ReviewDiffPreviewResult);

describe("WebSocket RPC contracts", () => {
  it("preserves a discovered repository path across review, status and ref RPCs", () => {
    const cwd = "/work/packages/auth ";
    const path = "packages/auth ";
    const discovered = decodeReviewRepositories({
      repositories: [{ cwd, path, name: "auth ", branch: "release\u00a0" }],
      truncated: false,
    });
    const repository = discovered.repositories[0]!;
    expect(repository).toMatchObject({ cwd, path, branch: "release\u00a0" });

    for (const [method, fields] of [
      [WS_METHODS.subscribeVcsBranch, {}],
      [WS_METHODS.subscribeVcsStatus, { includeRemote: false }],
      [WS_METHODS.vcsListRefs, { refKind: "local", requireRepositoryRoot: true }],
      [WS_METHODS.reviewGetRepositories, {}],
      [WS_METHODS.reviewGetBranchCommits, { requireRepositoryRoot: true }],
      [WS_METHODS.reviewGetDiffPreview, { requireRepositoryRoot: true }],
      [
        WS_METHODS.reviewGetDiffFileContents,
        {
          requireRepositoryRoot: true,
          sourceKind: "working-tree",
          changeType: "change",
          baseRef: "HEAD",
          headRef: null,
          oldPath: "README.md",
          newPath: "README.md",
        },
      ],
    ] as const) {
      const rpc = WsRpcGroup.requests.get(method);
      if (rpc === undefined) throw new Error(`Missing RPC ${method}`);
      const decode = Schema.decodeUnknownExit(rpc.payloadSchema);
      const valid = decode({ cwd: repository.cwd, ...fields });
      expect(Exit.isSuccess(valid) && valid.value).toMatchObject({ cwd, ...fields });
      expect(Exit.isFailure(decode({ cwd: "", ...fields }))).toBe(true);
    }

    expect(
      decodeReviewDiffPreview({
        cwd: repository.cwd,
        generatedAt: DateTime.makeUnsafe("2026-12-01T00:00:00.000Z"),
        sources: [],
      }).cwd,
    ).toBe(cwd);
  });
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
