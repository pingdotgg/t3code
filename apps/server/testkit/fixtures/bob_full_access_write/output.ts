import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertBaseProjection,
  assertSemanticProjectionIntegrity,
  assertUserMessagesInclude,
  assertVisibleTurnItemsMirrorLocalTurnItems,
  field,
  projectionFor,
} from "../shared.ts";
import {
  BOB_FULL_ACCESS_WRITE_CONTENT,
  BOB_FULL_ACCESS_WRITE_FILE,
  BOB_FULL_ACCESS_WRITE_PROMPT,
} from "./input.ts";

/**
 * Bob runs a Full access thread with `--auto-approve` and asks T3 nothing
 * about a write inside the workspace, so no approval reaches the user.
 */
export function assertBobFullAccessWriteOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertVisibleTurnItemsMirrorLocalTurnItems(projection);
  assertUserMessagesInclude(projection, [BOB_FULL_ACCESS_WRITE_PROMPT]);

  assert.deepEqual(
    transcript.entries.filter(
      (entry) =>
        entry.type === "emit_inbound" &&
        field(entry.frame, "method") === "session/request_permission",
    ),
    [],
    "Bob must not ask before a workspace write under --auto-approve",
  );
  assert.lengthOf(projection.runtimeRequests, 0, "Full access never asks the user");

  const writes = projection.turnItems.flatMap((item) =>
    item.type === "file_change" && item.fileName.endsWith(BOB_FULL_ACCESS_WRITE_FILE) ? [item] : [],
  );
  assert.deepEqual(
    writes.map((item) => item.status),
    ["completed"],
  );
  assert.include(writes[0]?.newStr ?? writes[0]?.diffStr, BOB_FULL_ACCESS_WRITE_CONTENT);
}
