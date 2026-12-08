import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { NodeId, RunId, ThreadId, TurnItemId } from "./baseSchemas.ts";
import { DesktopApprovalAnswerInput } from "./desktopApprovalRequest.ts";
import {
  OrchestrationV2TurnItem,
  OrchestrationV2TurnItemJson,
  type OrchestrationV2DesktopApprovalStatus,
} from "./orchestrationV2.ts";

describe("desktopApprovalRequest contracts", () => {
  const encodeItemJson = Schema.encodeSync(OrchestrationV2TurnItemJson);
  const decodeItemJson = Schema.decodeUnknownSync(OrchestrationV2TurnItemJson);
  const decodeItem = Schema.decodeUnknownSync(OrchestrationV2TurnItem);

  const statuses: ReadonlyArray<OrchestrationV2DesktopApprovalStatus> = [
    "pending",
    "approved",
    "declined",
    "timed_out",
    "cancelled",
  ];

  it.each(statuses)(
    "round-trips desktop_approval_request turn item through JSON for status %s",
    (approvalStatus) => {
      const now = DateTime.makeUnsafe("2026-12-08T12:00:00.000Z");
      const item: Extract<OrchestrationV2TurnItem, { readonly type: "desktop_approval_request" }> =
        {
          id: TurnItemId.make("turn-item:desktop-approval:t1:k1"),
          threadId: ThreadId.make("thread-1"),
          runId: RunId.make("run-1"),
          nodeId: NodeId.make("node-1"),
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 3,
          status:
            approvalStatus === "pending"
              ? "waiting"
              : approvalStatus === "approved"
                ? "completed"
                : "cancelled",
          title: "Click on notepad",
          startedAt: now,
          completedAt: approvalStatus === "pending" ? null : now,
          updatedAt: now,
          type: "desktop_approval_request",
          tool: "Click",
          mode: "left",
          summary: 'Desktop level is "read"; act call "Click" requires approval.',
          targetProcess: "notepad",
          floorRule: "password_field",
          level: "read",
          approvalStatus,
        };

      const encoded = encodeItemJson(item);
      expect(typeof encoded.startedAt).toBe("string");
      const decodedFromJson = decodeItemJson(encoded);
      expect(decodedFromJson).toEqual(item);

      const decoded = decodeItem(item);
      expect(decoded).toEqual(item);
    },
  );

  it("round-trips desktop_approval_request without optional fields", () => {
    const now = DateTime.makeUnsafe("2026-12-08T12:00:00.000Z");
    const item: Extract<OrchestrationV2TurnItem, { readonly type: "desktop_approval_request" }> = {
      id: TurnItemId.make("turn-item:desktop-approval:t1:k2"),
      threadId: ThreadId.make("thread-1"),
      runId: RunId.make("run-1"),
      nodeId: NodeId.make("node-1"),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "waiting",
      title: "Screenshot",
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "desktop_approval_request",
      tool: "Screenshot",
      summary: "Screen capture requires screenshot consent for this thread.",
      level: "read",
      approvalStatus: "pending",
    };

    const decoded = decodeItemJson(encodeItemJson(item));
    expect(decoded).toEqual(item);
  });

  it("validates DesktopApprovalAnswerInput", () => {
    const decodeAnswer = Schema.decodeUnknownSync(DesktopApprovalAnswerInput);
    expect(
      decodeAnswer({
        threadId: "thread-1",
        turnItemId: "turn-item:desktop-approval:1",
        answer: "approve",
      }),
    ).toEqual({
      threadId: ThreadId.make("thread-1"),
      turnItemId: TurnItemId.make("turn-item:desktop-approval:1"),
      answer: "approve",
    });
    expect(
      decodeAnswer({
        threadId: "thread-1",
        turnItemId: "turn-item:desktop-approval:1",
        answer: "decline",
      }).answer,
    ).toBe("decline");
    expect(() =>
      decodeAnswer({
        threadId: "thread-1",
        turnItemId: "turn-item:desktop-approval:1",
        answer: "maybe",
      }),
    ).toThrow();
  });
});
