import { assert } from "@effect/vitest";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadProjection,
  ProviderReplayTranscript,
} from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertSemanticProjectionIntegrity,
  assertUserMessagesInclude,
  assistantTexts,
  backgroundNotifications,
  projectionFor,
} from "../shared.ts";
import { CLAUDE_BACKGROUND_SUBAGENT_AFTER_ROOT_PROMPT } from "./input.ts";

const SUBAGENT_TEXTS = ["SUB_STEP_1", "SUB_STEP_2", "SUB_FINAL_REPORT"];
const SUBAGENT_COMMANDS = ["sleep 3 && echo SUB_DONE_1", "sleep 3 && echo SUB_DONE_2"];
const SUBAGENT_PROGRESS = [
  "Running Sleep 3 seconds then echo SUB_DONE_1",
  "Running Sleep 3 seconds then echo SUB_DONE_2",
];

function commandTexts(projection: OrchestrationV2ThreadProjection): ReadonlyArray<string> {
  return projection.turnItems.flatMap((item) =>
    item.type === "command_execution" ? [JSON.stringify(item.input)] : [],
  );
}

export function assertClaudeBackgroundSubagentAfterRootOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertUserMessagesInclude(projection, [CLAUDE_BACKGROUND_SUBAGENT_AFTER_ROOT_PROMPT]);

  const parentTexts = assistantTexts(projection.turnItems).map((text) => text.trim());
  assert.includeMembers(parentTexts, ["ROOT_STARTED", "ROOT_WAKE_DONE"]);
  for (const text of SUBAGENT_TEXTS) {
    assert.notInclude(parentTexts, text, `subagent text ${text} leaked into the parent thread`);
  }
  for (const command of SUBAGENT_COMMANDS) {
    assert.isFalse(
      commandTexts(projection).some((input) => input.includes(command)),
      `subagent command ${command} leaked into the parent thread`,
    );
  }

  assert.lengthOf(projection.subagents, 1);
  const subagent = projection.subagents[0];
  assert.equal(subagent?.status, "completed");
  assert.equal(subagent?.origin, "provider_native");
  assert.lengthOf(projection.runs, 2);
  assert.equal(subagent?.runId, projection.runs[0]?.id);
  const subagentNode = projection.nodes.find((node) => node.id === subagent?.id);
  assert.equal(subagentNode?.status, "completed");
  assert.equal(subagentNode?.runId, projection.runs[0]?.id);
  const wakeMessage = projection.messages.find(
    (message) => message.id === projection.runs[1]?.userMessageId,
  );
  assert.equal(wakeMessage?.text, "SUB_FINAL_REPORT");
  if (subagent?.childThreadId == null) {
    throw new Error("The background subagent is missing its child thread.");
  }
  assert.deepEqual(backgroundNotifications(projection), [
    {
      summary: 'Subagent "Background subagent test" finished',
      outcome: "completed",
      source: { kind: "subagent", childThreadId: subagent.childThreadId },
    },
  ]);
  const childProjection = result.projections.get(subagent.childThreadId);
  assert.isDefined(childProjection);
  assert.deepEqual(
    assistantTexts(childProjection.turnItems)
      .map((text) => text.trim())
      .filter((text) => SUBAGENT_TEXTS.includes(text)),
    SUBAGENT_TEXTS,
    "the child thread shows the subagent's narration in order and its final report once",
  );
  for (const command of SUBAGENT_COMMANDS) {
    assert.isTrue(
      commandTexts(childProjection).some((input) => input.includes(command)),
      `subagent command ${command} must be in the child thread`,
    );
  }
  const continuationStartIndex = result.domainEvents.findIndex(
    (event) =>
      event.type === "run.updated" &&
      event.payload.id === projection.runs[1]?.id &&
      event.payload.status === "starting",
  );
  assert.isAtLeast(continuationStartIndex, 0);
  // Only the ended subagent's owed wake is pending, and only until its continuation runs.
  const continuationEndIndex = result.domainEvents.findIndex(
    (event) =>
      event.type === "run.updated" &&
      event.payload.id === projection.runs[1]?.id &&
      event.payload.status === "completed",
  );
  const rosters = result.domainEvents.flatMap((event, index) =>
    event.type === "provider-thread.updated"
      ? [{ index, tasks: event.payload.pendingBackgroundTasks ?? [] }]
      : [],
  );
  for (const { index, tasks } of rosters) {
    if (tasks.length === 0) continue;
    assert.isBelow(index, continuationEndIndex, "pending work outlives the wake's run");
    assert.deepEqual(
      tasks.map((task) => task.kind),
      ["background_task"],
      "only the subagent's owed wake is pending",
    );
  }
  assert.deepEqual(rosters.at(-1)?.tasks, []);
  const assertStoredWhileIdle = (
    label: string,
    matches: (event: OrchestrationV2DomainEvent) => boolean,
  ) => {
    const index = result.domainEvents.findIndex(matches);
    assert.isAtLeast(index, 0, `${label} is stored`);
    assert.isBelow(index, continuationStartIndex, `${label} is stored before the root wakes`);
  };
  for (const text of SUBAGENT_TEXTS) {
    assertStoredWhileIdle(
      `subagent text ${text}`,
      (event) =>
        event.type === "message.updated" &&
        event.payload.threadId === subagent.childThreadId &&
        event.payload.text.trim() === text,
    );
  }
  for (const command of SUBAGENT_COMMANDS) {
    assertStoredWhileIdle(
      `completed subagent command ${command}`,
      (event) =>
        event.type === "turn-item.updated" &&
        event.payload.threadId === subagent.childThreadId &&
        event.payload.type === "command_execution" &&
        event.payload.status === "completed" &&
        event.payload.input.includes(command),
    );
  }
  for (const progress of SUBAGENT_PROGRESS) {
    assertStoredWhileIdle(
      `subagent progress "${progress}"`,
      (event) =>
        event.type === "subagent.updated" &&
        event.payload.id === subagent.id &&
        event.payload.progress === progress,
    );
  }
  // The provider's own per-request figures, one report per request.
  const contextReports = result.domainEvents.flatMap((event, index) =>
    event.type === "provider-thread.updated" && event.payload.appThreadId === subagent.childThreadId
      ? [{ index, usage: event.payload.contextUsage }]
      : [],
  );
  assert.deepEqual(
    contextReports.map(({ usage }) => [usage?.usedTokens, usage?.maxTokens]),
    [
      [44_060, 200_000],
      [45_187, 200_000],
      [45_322, 200_000],
    ],
  );
  assert.isBelow(
    contextReports[0]!.index,
    result.domainEvents.findIndex(
      (event) =>
        event.type === "subagent.updated" &&
        event.payload.id === subagent.id &&
        event.payload.status === "completed",
    ),
    "the child shows context usage while it runs",
  );
  // The apps read a thread's context from its active provider thread.
  assert.equal(
    childProjection.providerThreads.find(
      (thread) => thread.id === childProjection.thread.activeProviderThreadId,
    )?.contextUsage?.usedTokens,
    45_322,
  );
  assert.isFalse(
    result.domainEvents
      .slice(continuationStartIndex)
      .some(
        (event) =>
          (event.type === "message.updated" || event.type === "turn-item.updated") &&
          event.payload.threadId === subagent.childThreadId,
      ),
    "the continuation run stores none of the subagent's work",
  );
}
