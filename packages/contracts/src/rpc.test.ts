import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { isStreamSchema } from "effect/rpc/RpcSchema";

import { AssetCreateUrlResult, AttachmentCreateUploadUrlResult } from "./assets.ts";
import { AuthSourceControlWriteScope } from "./auth.ts";
import { clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import { IssueSnapshotInput, IssueSnapshotResult } from "./issue.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import {
  PluginBoardMoveInput,
  PluginBoardMoveResult,
  PluginDispatchReadiness,
  PluginInitiativeCloseInput,
  PluginInitiativeCloseResult,
  PluginInitiativeDropInput,
  PluginInitiativeDropResult,
  PluginInitiativeReopenInput,
  PluginInitiativeReopenResult,
  PluginRunMessageRef,
  PluginRunSendInput,
  PluginRunSendResult,
  PluginRunSessionsInput,
  PluginRunSessionsPage,
} from "./pluginCards.ts";
import {
  ReviewAskRecord,
  ReviewAskSearchPeopleInput,
  ReviewAskSendInput,
  ReviewAskSuggestInput,
  ReviewAskThreadInput,
  ReviewerSuggestions,
} from "./reviewAsk.ts";
import { WS_METHODS, WsRpcGroup } from "./rpc.ts";

const decodeSearchPeopleSuccess = Schema.decodeSync(
  WsRpcGroup.requests.get("reviewAsk.searchPeople")!.successSchema,
);

describe("WebSocket RPC contracts", () => {
  it.each([
    ["projectActions.suggest", ["settings:write"]],
    ["threads.moveWorkspace", ["orchestration:operate"]],
    ["threads.futureAction", []],
  ])("requires the declared client scopes for %s", (method, scopes) => {
    expect(clientRpcRequiredScopes(method, undefined)).toStrictEqual(scopes);
  });

  it.each([
    ["pluginCards.sendRunMessage", PluginRunSendInput, PluginRunSendResult],
    ["pluginCards.cancelRunMessage", PluginRunMessageRef, Schema.Void],
    ["pluginCards.retryRunMessage", PluginRunMessageRef, PluginRunSendResult],
    ["pluginCards.dropInitiative", PluginInitiativeDropInput, PluginInitiativeDropResult],
    ["pluginCards.closeInitiative", PluginInitiativeCloseInput, PluginInitiativeCloseResult],
    ["pluginCards.reopenInitiative", PluginInitiativeReopenInput, PluginInitiativeReopenResult],
    ["pluginCards.moveBoardInitiative", PluginBoardMoveInput, PluginBoardMoveResult],
    ["pluginCards.refreshDispatchReadiness", null, PluginDispatchReadiness],
    ["pluginCards.listRunSessions", PluginRunSessionsInput, PluginRunSessionsPage],
  ] as const)("binds the unary wire schemas for %s", (method, payload, success) => {
    const rpc = WsRpcGroup.requests.get(method);
    if (rpc === undefined) throw new Error(`${method} is not registered`);
    if (payload === null) {
      const decodePayload = Schema.decodeUnknownSync(rpc.payloadSchema);
      expect(decodePayload({})).toStrictEqual({});
    } else {
      expect(rpc.payloadSchema).toBe(payload);
    }
    expect(rpc.successSchema).toBe(success);

    const decodeError = Schema.decodeUnknownSync(rpc.errorSchema);
    const pluginError = { _tag: "PluginCardError", reason: "unavailable" };
    const authError = {
      _tag: "EnvironmentAuthorizationError",
      message: "Scope required.",
      requiredScope: "orchestration:read",
    };
    expect(decodeError(pluginError)).toMatchObject(pluginError);
    expect(decodeError(authError)).toMatchObject(authError);
  });

  describe("review ask", () => {
    const reviewAskError = { _tag: "ReviewAskError", reason: "disabled", message: "Disabled." };
    const authError = {
      _tag: "EnvironmentAuthorizationError",
      message: "Scope required.",
      requiredScope: "orchestration:operate",
    };

    it.each([
      ["reviewAskSuggest", "reviewAsk.suggest", ReviewAskSuggestInput, ReviewerSuggestions],
      ["reviewAskSearchPeople", "reviewAsk.searchPeople", ReviewAskSearchPeopleInput, null],
      ["reviewAskSend", "reviewAsk.send", ReviewAskSendInput, ReviewAskRecord],
      ["reviewAskDismiss", "reviewAsk.dismiss", ReviewAskThreadInput, Schema.Void],
      ["reviewAskUndismiss", "reviewAsk.undismiss", ReviewAskThreadInput, Schema.Void],
      ["reviewAskStop", "reviewAsk.stop", ReviewAskThreadInput, Schema.Void],
    ] as const)("binds %s to its unary wire schemas", (key, method, payload, success) => {
      expect(WS_METHODS[key]).toBe(method);
      const rpc = WsRpcGroup.requests.get(method);
      if (rpc === undefined) throw new Error(`${method} is not registered`);
      expect(rpc.payloadSchema).toBe(payload);
      if (success === null) {
        const people = [{ slackUserId: "U01", name: "Ada", title: "Engineer" }];
        expect(decodeSearchPeopleSuccess(people)).toStrictEqual(people);
      } else {
        expect(rpc.successSchema).toBe(success);
      }

      const decodeError = Schema.decodeUnknownSync(rpc.errorSchema);
      expect(decodeError(reviewAskError)).toMatchObject(reviewAskError);
      expect(decodeError(authError)).toMatchObject(authError);
    });

    it("streams review ask records for a required thread ID", () => {
      expect(WS_METHODS.reviewAskSubscribe).toBe("reviewAsk.subscribe");
      const rpc = WsRpcGroup.requests.get("reviewAsk.subscribe");
      if (rpc === undefined) throw new Error("reviewAsk.subscribe is not registered");
      const decodePayload = Schema.decodeUnknownSync(rpc.payloadSchema);
      expect(decodePayload({ threadId: "thread-1" })).toStrictEqual({ threadId: "thread-1" });
      expect(() => decodePayload({})).toThrow(/threadId/);
      if (!isStreamSchema(rpc.successSchema))
        throw new Error("reviewAsk.subscribe is not a stream");
      expect(rpc.successSchema.success).toBe(ReviewAskRecord);
      const decodeError = Schema.decodeUnknownSync(rpc.successSchema.error);
      expect(decodeError(authError)).toMatchObject(authError);
      expect(() => decodeError(reviewAskError)).toThrow(/EnvironmentAuthorizationError/);
    });

    it.each(["reviewAsk.send", "reviewAsk.dismiss", "reviewAsk.undismiss", "reviewAsk.stop"])(
      "requires the operate scope for %s",
      (method) => {
        expect(clientRpcRequiredScopes(method, undefined)).toStrictEqual(["orchestration:operate"]);
      },
    );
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
  describe("issues.snapshot", () => {
    it("is registered as issues.snapshot with the snapshot wire schemas", () => {
      expect(WS_METHODS.issuesSnapshot).toBe("issues.snapshot");
      const rpc = WsRpcGroup.requests.get("issues.snapshot");
      if (rpc === undefined) throw new Error("issues.snapshot is not registered");
      expect(rpc.payloadSchema).toBe(IssueSnapshotInput);
      expect(rpc.successSchema).toBe(IssueSnapshotResult);
    });

    it("fails with the same error schema as issues.create", () => {
      const snapshot = WsRpcGroup.requests.get(WS_METHODS.issuesSnapshot);
      const create = WsRpcGroup.requests.get(WS_METHODS.issuesCreate);
      if (snapshot === undefined || create === undefined) throw new Error("not registered");
      expect(snapshot.errorSchema).toBe(create.errorSchema);
    });

    it("requires the source control write scope, as issues.create does", () => {
      expect(clientRpcRequiredScopes(WS_METHODS.issuesSnapshot, undefined)).toStrictEqual([
        AuthSourceControlWriteScope,
      ]);
      expect(clientRpcRequiredScopes(WS_METHODS.issuesSnapshot, undefined)).toStrictEqual(
        clientRpcRequiredScopes(WS_METHODS.issuesCreate, undefined),
      );
    });

    it("leaves a read-only issue method unguarded, so the guard above is not a default", () => {
      expect(clientRpcRequiredScopes(WS_METHODS.issuesDetail, undefined)).toStrictEqual([]);
    });
  });
});
