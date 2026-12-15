import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { AssetCreateUrlResult, AttachmentCreateUploadUrlResult } from "./assets.ts";
import { FactoryForemanSendInput, FactorySaveSpecInput } from "./factory.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import { WS_METHODS, WsRpcGroup } from "./rpc.ts";

const factoryStatusRpc = WsRpcGroup.requests.get(WS_METHODS.factoryStatus);
if (factoryStatusRpc === undefined) throw new Error("factory.status is not registered");
const decodeFactoryStatusPayload = Schema.decodeExit(factoryStatusRpc.payloadSchema);
const decodeFactoryStatusSuccess = Schema.decodeExit(factoryStatusRpc.successSchema);

describe("WebSocket RPC contracts", () => {
  it("returns raw factory status text or null", () => {
    expect(Exit.isSuccess(decodeFactoryStatusPayload({}))).toBe(true);
    expect(Exit.isSuccess(decodeFactoryStatusSuccess('{"schemaVersion":1}'))).toBe(true);
    expect(Exit.isSuccess(decodeFactoryStatusSuccess(null))).toBe(true);
  });

  it("caps what a factory action may send", () => {
    const send = Schema.decodeUnknownExit(FactoryForemanSendInput);
    const save = Schema.decodeUnknownExit(FactorySaveSpecInput);
    const sends = (text: string) => Exit.isSuccess(send({ project: "synthetic", text }));
    const saves = (text: string) => Exit.isSuccess(save({ project: "synthetic", text }));
    expect(sends("x".repeat(4_000))).toBe(true);
    expect(sends("x".repeat(4_001))).toBe(false);
    expect(sends(" \n")).toBe(false);
    expect(sends("cut\0short")).toBe(false);
    expect(saves("x".repeat(64 * 1024))).toBe(true);
    // Under the limit in characters, over it in bytes.
    expect(saves("界".repeat(22_000))).toBe(false);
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
