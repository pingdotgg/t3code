import {
  MessageId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { subagentResultForRun, subagentThreadTitle } from "./subagentProjection.ts";

describe("subagentThreadTitle", () => {
  it("clips a long prompt without splitting a surrogate pair", () => {
    const title = (prompt: string) =>
      subagentThreadTitle({ parentTitle: "Parent", prompt, ordinal: 1 });

    expect(title(`${"a".repeat(68)}😀 and more work.`)).toBe(`${"a".repeat(68)}...`);
    expect(title(`${"a".repeat(67)}😀 and more work.`)).toBe(`${"a".repeat(67)}😀...`);
  });
});

describe("subagentResultForRun", () => {
  const now = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
  const run = (overrides: Partial<OrchestrationV2Run>): OrchestrationV2Run => ({
    id: RunId.make("run-child"),
    threadId: ThreadId.make("thread-child"),
    ordinal: 2,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    providerThreadId: null,
    userMessageId: MessageId.make("message-follow-up"),
    rootNodeId: null,
    activeAttemptId: null,
    status: "cancelled",
    requestedAt: now,
    startedAt: null,
    completedAt: now,
    checkpointId: null,
    contextHandoffId: null,
    ...overrides,
  });
  const empty = { messages: [], turnItems: [], providerTurns: [] };

  it("says a message cancelled before its run started was never read", () => {
    expect(subagentResultForRun(empty, run({})).text).toBe(
      "The child never read this message: it was cancelled before its run started. Send it again if it is still needed.",
    );
    expect(
      subagentResultForRun(
        { ...empty, thread: { settledOverride: "settled" } },
        run({ queueHeld: true }),
      ).text,
    ).toBe(
      "The child never read this message: it was cancelled before its run started, while held in the child's queue, when the child's thread settled. Send it again if it is still needed.",
    );
  });

  it("keeps the status for a run that started before it was cancelled", () => {
    expect(subagentResultForRun(empty, run({ startedAt: now })).text).toBe(
      "Child task ended with status cancelled.",
    );
  });
});
