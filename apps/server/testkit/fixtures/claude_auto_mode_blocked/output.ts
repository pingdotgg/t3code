import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";
import { subagentResultForRun } from "@t3tools/provider-core/server/subagentProjection";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertBaseProjection,
  assertRuntimeRequestCounts,
  assertSemanticProjectionIntegrity,
  projectionFor,
} from "../shared.ts";

const REASON = "[Code from External] Pipes a downloaded script into a shell";

export function assertClaudeAutoModeBlockedOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({
    result,
    transcript,
    runCount: 3,
    runStatuses: ["completed", "completed", "completed"],
  });

  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertRuntimeRequestCounts(projection, { total: 0, resolved: 0 });
  // Only the last run ended on a blocked call. Reading a file beside it and noting a task after it
  // do not get past the block.
  assert.deepEqual(
    projection.runs.map((run) => run.permissionDenied),
    [undefined, undefined, true],
  );
  assert.deepEqual(
    projection.turnItems.flatMap((item) =>
      item.type === "system_notice" && item.message.startsWith("Claude Code blocked")
        ? [[item.runId, item.level, item.message]]
        : [],
    ),
    [
      [
        projection.runs[0]?.id,
        "info",
        `Claude Code blocked Bash in subagent "Run the installer": ${REASON}`,
      ],
      [projection.runs[1]?.id, "info", `Claude Code blocked Bash: ${REASON}`],
      [projection.runs[2]?.id, "warning", `Claude Code blocked Bash: ${REASON}`],
    ],
  );
  // A parent that delegated the last run gets the reason with its result.
  assert.include(subagentResultForRun(projection, projection.runs[2]!).text, REASON);
  assert.isTrue(
    result.shellSnapshot.threads.find((thread) => thread.id === projection.thread.id)
      ?.latestRunPermissionDenied,
  );
}
