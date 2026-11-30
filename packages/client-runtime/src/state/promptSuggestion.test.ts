import {
  EnvironmentId,
  MessageId,
  type OrchestrationV2Run,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { offeredPromptSuggestion, promptSuggestionToShow } from "./promptSuggestion.ts";

const now = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
const run = (
  id: RunId,
  ordinal: number,
  status: OrchestrationV2Run["status"],
  started = true,
): OrchestrationV2Run => ({
  id,
  threadId: ThreadId.make("thread-1"),
  ordinal,
  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-haiku-4-5" },
  providerThreadId: null,
  userMessageId: MessageId.make(`message-${ordinal}`),
  rootNodeId: null,
  activeAttemptId: null,
  status,
  requestedAt: now,
  startedAt: started ? now : null,
  completedAt: now,
  checkpointId: null,
  contextHandoffId: null,
});
const summary = (value: OrchestrationV2Run) => ({
  runId: value.id,
  status: value.status,
  requestedAt: null,
  startedAt: value.startedAt === null ? null : "2026-06-20T00:00:00.000Z",
  completedAt: "2026-06-20T00:00:00.000Z",
  assistantMessageId: null,
});

describe("offeredPromptSuggestion", () => {
  it("offers the finished turn's suggestion after a queued message was promoted to Steer", () => {
    const turn = run(RunId.make("run-1"), 1, "completed");
    const steered = run(RunId.make("run-2"), 2, "cancelled", false);
    const suggestion = { runId: turn.id, text: "run the tests" };

    expect(offeredPromptSuggestion(suggestion, summary(steered), [turn, steered])).toBe(suggestion);

    // A later run that did start still replaces the earlier turn's suggestion.
    const stopped = run(RunId.make("run-2"), 2, "cancelled");
    expect(offeredPromptSuggestion(suggestion, summary(stopped), [turn, stopped])).toBeNull();

    // Several never-started runs in a row still fall back to the turn that ran.
    const removed = run(RunId.make("run-3"), 3, "cancelled", false);
    expect(offeredPromptSuggestion(suggestion, summary(removed), [turn, steered, removed])).toBe(
      suggestion,
    );

    // A newer turn that completed behind the cancelled run owns the suggestion slot.
    const next = run(RunId.make("run-2"), 2, "completed");
    expect(offeredPromptSuggestion(suggestion, summary(removed), [turn, next, removed])).toBeNull();

    // Cached detail that predates the shell's cancelled run cannot vouch for what ran in between.
    const unseen = run(RunId.make("run-3"), 3, "cancelled", false);
    expect(offeredPromptSuggestion(suggestion, summary(unseen), [turn])).toBeNull();
  });
});

describe("promptSuggestionToShow", () => {
  const environmentId = EnvironmentId.make("env-1");
  const latestRunId = RunId.make("run-2");
  const base = {
    environmentId,
    predicted: null,
    running: false,
    latestRunId,
    quickPrompt: "$bro where we at",
    dismissed: new Set<string>(),
  };

  it("offers the quick prompt after a turn when nothing was predicted", () => {
    expect(promptSuggestionToShow(base)?.text).toBe("$bro where we at");
    expect(promptSuggestionToShow({ ...base, latestRunId: undefined })).toBeNull();
    expect(promptSuggestionToShow({ ...base, quickPrompt: "  " })).toBeNull();
  });

  it("puts the predicted prompt first, and Escape on it reveals the quick prompt", () => {
    const predicted = { runId: latestRunId, text: "Run the tests" };
    const first = promptSuggestionToShow({ ...base, predicted });
    expect(first?.text).toBe("Run the tests");
    const second = promptSuggestionToShow({
      ...base,
      predicted,
      dismissed: new Set([first!.key]),
    });
    expect(second?.text).toBe("$bro where we at");
    expect(
      promptSuggestionToShow({ ...base, predicted, dismissed: new Set([first!.key, second!.key]) }),
    ).toBeNull();
  });

  it("offers only the quick prompt while the chat is working", () => {
    const predicted = { runId: latestRunId, text: "Run the tests" };
    expect(promptSuggestionToShow({ ...base, predicted, running: true })?.text).toBe(
      "$bro where we at",
    );
    expect(promptSuggestionToShow({ ...base, running: true, quickPrompt: "" })).toBeNull();
  });
});
