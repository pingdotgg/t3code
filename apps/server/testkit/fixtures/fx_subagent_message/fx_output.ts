import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { projectionFor } from "../shared.ts";

/** The child thread holds the report fx sends after `message` returns, not fx's note to the parent. */
export function assertFxSubagentMessageOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  const projection = projectionFor(result, transcript.scenario);
  assert.lengthOf(projection.subagents, 1);
  const subagent = projection.subagents[0]!;
  assert.equal(subagent.status, "completed");
  assert.include(subagent.result ?? "", "REPORT_ONE");
  assert.notInclude(subagent.result ?? "", "Sent to reviewer");
  if (subagent.childThreadId === null) throw new Error("The subagent has no child thread");
  const child = result.projections.get(subagent.childThreadId);
  assert.isDefined(child);
  const replies = child.turnItems.flatMap((item) =>
    item.type === "assistant_message" ? [item.text] : [],
  );
  assert.isTrue(
    replies.some((text) => text.includes("REPORT_ONE")),
    `the child thread shows the report, got ${JSON.stringify(replies)}`,
  );
}
