import {
  MessageId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { resolveV2ItemSupport } from "./itemSupport.ts";
import { v2Projection } from "./orchestrationV2TestFixtures.ts";
import { resolveReplyModel } from "./replyModel.ts";

const now = DateTime.makeUnsafe("2026-07-28T10:00:00.000Z");
const providerInstanceId = ProviderInstanceId.make("pi");
const provider = {
  driver: ProviderDriverKind.make("pi"),
  models: [{ slug: "router/auto", name: "Auto", isCustom: false, capabilities: null }],
};

type Turn = OrchestrationV2ThreadProjection["providerTurns"][number];

/** One run per report, all requesting Auto. */
function threadOf(reports: ReadonlyArray<Pick<Turn, "model" | "effort">>) {
  const providerThreadId = ProviderThreadId.make("provider-thread");
  const projection: OrchestrationV2ThreadProjection = {
    ...v2Projection,
    runs: reports.map((_, index) => ({
      id: RunId.make(`run-${index}`),
      threadId: v2Projection.thread.id,
      ordinal: index + 1,
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "router/auto" },
      providerThreadId,
      userMessageId: MessageId.make(`message-${index}`),
      rootNodeId: null,
      activeAttemptId: RunAttemptId.make(`attempt-${index}`),
      status: "completed",
      requestedAt: now,
      startedAt: now,
      completedAt: now,
      checkpointId: null,
      contextHandoffId: null,
    })),
    providerTurns: reports.map((report, index) => ({
      id: ProviderTurnId.make(`turn-${index}`),
      providerThreadId,
      nodeId: NodeId.make(`node-${index}`),
      runAttemptId: RunAttemptId.make(`attempt-${index}`),
      nativeTurnRef: null,
      ordinal: index + 1,
      status: "completed",
      startedAt: now,
      completedAt: now,
      ...report,
    })),
    turnItems: reports.map((_, index) => ({
      id: TurnItemId.make(`reply-${index}`),
      threadId: v2Projection.thread.id,
      runId: RunId.make(`run-${index}`),
      nodeId: null,
      providerThreadId: null,
      providerTurnId: ProviderTurnId.make(`turn-${index}`),
      nativeItemRef: null,
      parentItemId: null,
      ordinal: index + 1,
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "assistant_message",
      messageId: MessageId.make(`reply-${index}`),
      text: "",
      streaming: false,
    })),
  };
  return reports.map((_, index) =>
    resolveReplyModel(
      resolveV2ItemSupport(projection, TurnItemId.make(`reply-${index}`)),
      provider,
    ),
  );
}

it("marks a routed reply only where the model or effort changed, across a gap in reports", () => {
  const haiku = { model: "anthropic/claude-haiku-5-5", effort: "low" };
  const [first, same, unreported, afterGap, noEffort, changed] = threadOf([
    haiku,
    haiku,
    {},
    haiku,
    { model: haiku.model },
    { model: "anthropic/claude-opus-5-6" },
  ]);
  expect(first).toMatchObject({ label: "Auto → Claude Haiku 5.5 · low", rerouted: true });
  expect(same?.rerouted).toBe(false);
  // Auto is what was asked for, so it is never shown as what ran.
  expect(unreported).toEqual({
    label: "Requested Auto",
    details: ["The provider did not report which model ran", "Requested router/auto"],
    rerouted: false,
  });
  expect(afterGap?.rerouted).toBe(false);
  expect(noEffort).toEqual({
    label: "Auto → Claude Haiku 5.5",
    details: [
      "Ran on anthropic/claude-haiku-5-5 (reasoning not reported)",
      "Requested router/auto",
    ],
    rerouted: false,
  });
  expect(changed).toEqual({
    label: "Auto → Claude Opus 5.6",
    details: [
      "Ran on anthropic/claude-opus-5-6 (reasoning not reported)",
      "Requested router/auto",
      "Previously ran on anthropic/claude-haiku-5-5",
    ],
    rerouted: true,
  });
});
