import { MessageId, ProviderInstanceId, ScheduledTaskId } from "@t3tools/contracts";
import { deriveTimelineEntriesFromVisibleTurnItems } from "../../session-logic";
import { makeStreamingTimelineFixture } from "../../test-fixtures";

export function scheduledTimelineTestFixture() {
  const fx = makeStreamingTimelineFixture();
  const instanceId = ProviderInstanceId.make("codex");
  const run = {
    id: fx.runId,
    ordinal: 1,
    userMessageId: MessageId.make("prompt"),
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "fixture" },
    status: "completed" as const,
  };
  const latestRun = {
    runId: run.id,
    status: run.status,
    startedAt: fx.time(0),
    completedAt: fx.time(4),
  };
  type Item = (typeof fx.visibleTurnItems)[number]["item"];
  const prompt: Extract<Item, { type: "user_message" }> = {
    ...fx.base("prompt", run.id, 0),
    type: "user_message",
    messageId: run.userMessageId,
    text: "Check the fixture.",
    inputIntent: "turn_start",
    attachments: [],
    createdBy: "user",
    creationSource: "web",
  };
  const scheduled = { ...prompt, scheduledTaskId: ScheduledTaskId.make("fixture-task") };
  const commentary: Extract<Item, { type: "assistant_message" }> = {
    ...fx.base("progress", run.id, 1),
    type: "assistant_message",
    phase: "commentary",
    messageId: MessageId.make("progress"),
    text: "Checking the fixture.",
    streaming: false,
  };
  const final: typeof commentary = {
    ...fx.base("final", run.id, 3),
    type: "assistant_message",
    phase: "final_answer",
    messageId: MessageId.make("final"),
    text: "",
    streaming: false,
  };
  const entries = (...items: Item[]) =>
    deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: items.map((item, position) => ({
        item,
        position,
        visibility: "local",
        sourceThreadId: fx.threadId,
        sourceItemId: item.id,
      })),
      optimisticMessages: [],
    });

  return { fx, run, latestRun, prompt, scheduled, commentary, final, entries };
}
