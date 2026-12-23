import { assert } from "@effect/vitest";
import type { OrchestrationV2ThreadProjection, ProviderReplayTranscript } from "@t3tools/contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertBaseProjection,
  assertSemanticProjectionIntegrity,
  assertUserMessagesInclude,
  backgroundNotifications,
  projectionFor,
} from "../shared.ts";
import { CLAUDE_BACKGROUND_MCP_TASK_PROMPT } from "./input.ts";

const runTexts = (projection: OrchestrationV2ThreadProjection, runId: string | undefined) =>
  projection.turnItems.flatMap((item) =>
    item.type === "assistant_message" && item.runId === runId ? [item.text] : [],
  );

export function assertClaudeBackgroundMcpTaskOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({
    result,
    transcript,
    runCount: 2,
    runStatuses: ["completed", "completed"],
  });
  assert.equal(result.projections.size, 1, "a backgrounded MCP call must not open a child thread");
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertUserMessagesInclude(projection, [CLAUDE_BACKGROUND_MCP_TASK_PROMPT]);
  assert.lengthOf(projection.subagents, 0);
  assert.isFalse(projection.nodes.some((node) => node.kind === "subagent"));

  const [rootRun, wakeRun] = projection.runs;
  assert.deepEqual(runTexts(projection, rootRun?.id), ["STARTED"]);
  assert.deepEqual(runTexts(projection, wakeRun?.id), ["EXPORT_DONE"]);

  const calls = projection.turnItems.flatMap((item) =>
    item.type === "dynamic_tool" && item.toolName === "mcp__files__export" ? [item] : [],
  );
  assert.lengthOf(calls, 1);
  assert.equal(calls[0]?.status, "completed");
  assert.include(JSON.stringify(calls[0]?.output), "It was moved to the background as task");

  const rosters = result.domainEvents.flatMap((event) =>
    event.type === "provider-thread.updated" ? [event.payload.pendingBackgroundTasks ?? []] : [],
  );
  const running = rosters.flat()[0];
  assert.deepInclude(running, { kind: "background_task", description: "files/export" });
  assert.deepEqual(rosters.at(-1), []);
  assert.deepEqual(backgroundNotifications(projection), [
    {
      summary: 'Background task "files/export" finished',
      outcome: "completed",
      source: { kind: "background_task" },
    },
  ]);
}
