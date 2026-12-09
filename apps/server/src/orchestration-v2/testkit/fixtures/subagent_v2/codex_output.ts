import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertBaseProjection,
  assertExecutionNodeKinds,
  assertNoExtraAppRunsForProviderChildren,
  assertRunProviderTurnCardinality,
  assertSemanticProjectionIntegrity,
  assertTurnItemTypes,
  assertUserMessagesInclude,
  projectionFor,
  SUBAGENT_V2_PROMPT,
} from "../shared.ts";

export function assertSubagentV2Output(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({
    result,
    transcript,
    runCount: 1,
    runStatuses: ["completed"],
  });

  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertTurnItemTypes(projection, ["user_message", "subagent", "assistant_message"]);
  assertExecutionNodeKinds(projection, ["root_turn", "subagent"]);
  assertRunProviderTurnCardinality({ projection, rootRunCount: 1 });
  assertNoExtraAppRunsForProviderChildren({ projection, expectedAppRuns: 1 });
  assertUserMessagesInclude(projection, [SUBAGENT_V2_PROMPT]);
  assert.lengthOf(projection.subagents, 1);
  assert.lengthOf(result.shellSnapshot.threads, 2);

  const subagent = projection.subagents[0]!;
  assert.equal(subagent.origin, "provider_native");
  assert.equal(subagent.createdBy, "agent");
  assert.equal(subagent.driver, "codex");
  // Codex names v2 agents by path from the root (`/root/say_hello`); the title is the readable leaf.
  assert.equal(subagent.title, "Say hello");
  assert.equal(subagent.prompt, "");
  assert.equal(subagent.status, "completed");
  assert.equal(subagent.result, "Hello.");
  assert.isNotNull(subagent.childThreadId);
  assert.isNotNull(subagent.providerThreadId);
  assert.isNotNull(subagent.nativeTaskRef);
  assert.isNotNull(subagent.completedAt);
  const parentItem = projection.turnItems.find(
    (item) => item.type === "subagent" && item.subagentId === subagent.id,
  );
  assert.isDefined(parentItem);
  if (parentItem?.type !== "subagent") {
    throw new Error(`Missing parent lifecycle item for subagent ${subagent.id}`);
  }
  assert.equal(parentItem.result, subagent.result);
  if (subagent.childThreadId === null) {
    throw new Error(`Subagent ${subagent.id} is missing its child thread`);
  }

  const providerThread = projection.providerThreads.find(
    (thread) => thread.id === subagent.providerThreadId,
  );
  assert.isDefined(providerThread);
  assert.equal(providerThread.appThreadId, subagent.childThreadId);
  assert.isNull(providerThread.ownerNodeId);

  const childProjection = result.projections.get(subagent.childThreadId);
  assert.isDefined(childProjection);
  assert.equal(childProjection.thread.title, "Say hello");
  assert.equal(childProjection.thread.lineage.parentThreadId, projection.thread.id);
  assert.equal(childProjection.thread.lineage.relationshipToParent, "subagent");
  assert.equal(childProjection.thread.activeProviderThreadId, providerThread.id);
  assert.lengthOf(childProjection.runs, 0);
  assert.lengthOf(childProjection.providerThreads, 1);
  assert.lengthOf(childProjection.providerTurns, 1);
  assertTurnItemTypes(childProjection, ["assistant_message"]);
  assert.isTrue(
    childProjection.turnItems.some(
      (item) => item.type === "assistant_message" && item.text.includes("Hello."),
    ),
    "child thread must contain the post-root subagent response",
  );
  assert.equal(childProjection.providerTurns[0]?.status, "completed");

  // Codex reports each agent's counts on its own turn. Only the root's model was reported.
  assert.deepInclude(projection.providerTurns[0]?.turnTokenUsage, {
    usageStatus: "complete",
    outputTokens: 69,
    models: ["gpt-6-luna"],
  });
  const childUsage = childProjection.providerTurns[0]?.turnTokenUsage;
  assert.deepInclude(childUsage, { usageStatus: "complete", outputTokens: 6 });
  assert.notProperty(childUsage, "models");
}
