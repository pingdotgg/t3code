import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertBaseProjection,
  assertNoAcpClientFileOrTerminalRequests,
  assertSemanticProjectionIntegrity,
  assertUserMessagesInclude,
  assertVisibleTurnItemsMirrorLocalTurnItems,
  projectionFor,
  TOOL_CALL_WRITE_PROMPT,
} from "../shared.ts";

const PROBE_FILE = ".codex-probe-write-action.txt";

export function assertToolCallReadOnlyOnRequestEmpryoOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertVisibleTurnItemsMirrorLocalTurnItems(projection);
  assertUserMessagesInclude(projection, [TOOL_CALL_WRITE_PROMPT]);
  assertNoAcpClientFileOrTerminalRequests(transcript);

  assert.deepEqual(
    projection.runtimeRequests.map(({ status, decision, kind }) => [status, decision, kind]),
    [["resolved", "accept", "file-change"]],
    "the write must ask for permission exactly once",
  );
  const writes = projection.turnItems.filter(
    (item) => item.type === "file_change" && item.fileName.endsWith(PROBE_FILE),
  );
  assert.deepEqual(
    writes.map((item) => item.status),
    ["completed"],
  );
}
