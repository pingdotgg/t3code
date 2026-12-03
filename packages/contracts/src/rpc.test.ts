import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { AssetCreateUrlResult, AttachmentCreateUploadUrlResult } from "./assets.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { WS_METHODS, WsRpcGroup } from "./rpc.ts";
import { USAGE_CONTRACT_VERSION, UsageAccessRequest, UsageDay, UsageSummary } from "./usage.ts";

const encodeUsageSummary = Schema.encodeSync(UsageSummary);
const decodeUsageSummary = Schema.decodeSync(UsageSummary);
const decodeUsageAccessRequest = Schema.decodeUnknownExit(UsageAccessRequest);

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

  it("preserves literal edge whitespace in UsageAccessRequest paths over server.getUsageSummary", () => {
    const getUsageSummary = WsRpcGroup.requests.get(WS_METHODS.serverGetUsageSummary);
    if (getUsageSummary === undefined) throw new Error("server.getUsageSummary is not registered");
    expect(getUsageSummary.successSchema).toBe(UsageSummary);
    const paths = [" /tmp/pi-sessions", "/tmp/pi-sessions "];
    const summary = {
      contractVersion: USAGE_CONTRACT_VERSION,
      readAt: "2026-10-05T00:00:00.000Z",
      timeZone: "UTC",
      sinceDay: UsageDay.make("2026-10-01"),
      untilDay: UsageDay.make("2026-10-05"),
      buckets: [],
      sources: [],
      pricing: {
        status: "fresh" as const,
        source: "test",
        fetchedAt: null,
        knownModels: 0,
      },
      scanDurationMs: 1,
      accessRequests: [
        {
          instanceId: ProviderInstanceId.make("pi"),
          driver: ProviderDriverKind.make("pi"),
          provider: "pi" as const,
          paths,
        },
      ],
    };

    const encoded = encodeUsageSummary(summary);
    const decoded = decodeUsageSummary(encoded);
    expect(encoded.accessRequests?.[0]?.paths).toEqual(paths);
    expect(decoded.accessRequests?.[0]?.paths).toEqual(paths);

    expect(
      Exit.isFailure(
        decodeUsageAccessRequest({
          instanceId: "pi",
          driver: "pi",
          provider: "pi",
          paths: ["   "],
        }),
      ),
    ).toBe(true);
  });
});
