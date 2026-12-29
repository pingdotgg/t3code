import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ComposerContextId,
  type OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import { describe, expect, it } from "vite-plus/test";

import {
  computeOutboxLeaseRemainingMs,
  groupOutboxMessagesByThread,
  isOutboxClaimClockSkewed,
  rebindOutboxContextAttachments,
  shouldRetryThreadOutboxDelivery,
  type OrderedOutboxMessage,
} from "./threadOutbox.ts";

const env1 = EnvironmentId.make("env-1");
const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");

function makeMsg(
  id: string,
  threadId: ThreadId,
  order: number | undefined,
  createdAt = "2026-12-29T10:00:00.000Z",
): OrderedOutboxMessage & { readonly text: string } {
  return {
    environmentId: env1,
    threadId,
    messageId: MessageId.make(id),
    ...(order !== undefined ? { order } : {}),
    createdAt,
    text: id,
  };
}

describe("shared threadOutbox helpers", () => {
  it("classifies upload HTTP and transport failures accurately for retry", () => {
    expect(
      shouldRetryThreadOutboxDelivery({ _tag: "OutboxAttachmentTransferError", status: 503 }),
    ).toBe(true);
    expect(
      shouldRetryThreadOutboxDelivery({ _tag: "OutboxAttachmentTransferError", status: 429 }),
    ).toBe(true);
    expect(
      shouldRetryThreadOutboxDelivery({ _tag: "OutboxAttachmentTransferError", status: 408 }),
    ).toBe(true);
    expect(
      shouldRetryThreadOutboxDelivery({ _tag: "OutboxAttachmentTransferError", status: 413 }),
    ).toBe(false);
    expect(
      shouldRetryThreadOutboxDelivery({
        _tag: "OutboxAttachmentTransferError",
        cause: new TypeError("Failed to fetch"),
      }),
    ).toBe(true);
    expect(shouldRetryThreadOutboxDelivery({ _tag: "OrchestrationDispatchCommandError" })).toBe(
      false,
    );
    expect(shouldRetryThreadOutboxDelivery({ _tag: "EnvironmentAuthorizationError" })).toBe(false);
  });

  it("groups by thread in FIFO order while preserving array identity for unchanged threads", () => {
    const a1 = makeMsg("a1", threadA, 2, "2026-12-29T10:00:01.000Z");
    const a0 = makeMsg("a0", threadA, 1, "2026-12-29T10:00:02.000Z");
    const b0 = makeMsg("b0", threadB, 3, "2026-12-29T10:00:03.000Z");

    const first = groupOutboxMessagesByThread([a1, b0, a0]);
    const keyA = Object.keys(first).find((key) => key.includes("thread-a"))!;
    const keyB = Object.keys(first).find((key) => key.includes("thread-b"))!;
    expect(first[keyA]!.map((m) => m.messageId)).toEqual(["a0", "a1"]);
    expect(first[keyB]!.map((m) => m.messageId)).toEqual(["b0"]);

    // Updating thread A must preserve the exact array reference for thread B.
    const a2 = makeMsg("a2", threadA, 4, "2026-12-29T10:00:04.000Z");
    const second = groupOutboxMessagesByThread([a0, a1, a2, b0], first);
    expect(second[keyA]!.map((m) => m.messageId)).toEqual(["a0", "a1", "a2"]);
    expect(second[keyB]).toBe(first[keyB]);

    // Identical input returns the exact same map reference.
    const third = groupOutboxMessagesByThread([a0, a1, a2, b0], second);
    expect(third).toBe(second);
  });

  it("rebinds attachment IDs in context records without allocating when unchanged", () => {
    const context: OrchestrationMessageContext = {
      version: 1,
      records: [
        {
          version: 1,
          kind: "image",
          label: "shot.png",
          contextId: ComposerContextId.make("ctx-1"),
          attachmentId: "local-1",
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 128,
        },
        {
          version: 1,
          kind: "file",
          label: "notes.txt",
          contextId: ComposerContextId.make("ctx-2"),
          attachmentId: "local-2",
          name: "notes.txt",
          mimeType: "text/plain",
          sizeBytes: 64,
        },
      ],
    };
    expect(rebindOutboxContextAttachments(context, new Map())).toBe(context);
    expect(rebindOutboxContextAttachments(context, new Map([["local-1", "local-1"]]))).toBe(
      context,
    );

    const rebound = rebindOutboxContextAttachments(context, new Map([["local-1", "server-att-1"]]));
    expect(rebound).not.toBe(context);
    expect(rebound?.records[0]).toMatchObject({ attachmentId: "server-att-1" });
    expect(rebound?.records[1]).toBe(context.records[1]);
  });

  it("detects backwards clock skew and reclaims after one normalized lease window", () => {
    expect(computeOutboxLeaseRemainingMs(undefined, 100_000, 60_000)).toBe(0);
    expect(computeOutboxLeaseRemainingMs(10_000, 70_000, 60_000)).toBe(0);
    expect(computeOutboxLeaseRemainingMs(50_000, 70_000, 60_000)).toBe(40_000);
    // Clock stepped backwards by 1 hour: detect skew, normalize claimedAt to now, then expire in 60s.
    expect(isOutboxClaimClockSkewed(3_700_000, 100_000)).toBe(true);
    expect(computeOutboxLeaseRemainingMs(3_700_000, 100_000, 60_000)).toBe(60_000);
    const normalizedClaimedAt = 100_000;
    expect(isOutboxClaimClockSkewed(normalizedClaimedAt, 160_000)).toBe(false);
    expect(computeOutboxLeaseRemainingMs(normalizedClaimedAt, 160_000, 60_000)).toBe(0);
  });
});
