import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertBaseProjection,
  assertSemanticProjectionIntegrity,
  assertVisibleTurnItemsMirrorLocalTurnItems,
  field,
  projectionFor,
} from "../shared.ts";
import { MUSE_PERMISSION_APPROVED_FILE, MUSE_PERMISSION_DECLINED_FILE } from "./input.ts";

/** Decline uses Muse Reject (abort); the command never runs and the turn can settle. */
export function assertMusePermissionOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertVisibleTurnItemsMirrorLocalTurnItems(projection);
  assert.lengthOf(projection.runs, 2);
  assert.equal(projection.runs[0]?.status, "completed");
  assert.include(["completed", "interrupted"], projection.runs[1]?.status);
  assertBaseProjection({
    result,
    transcript,
    runCount: 2,
    runStatuses: projection.runs.map((run) => run.status),
  });

  const requests = projection.runtimeRequests.toSorted((left, right) =>
    left.createdAt < right.createdAt ? -1 : 1,
  );
  assert.deepEqual(
    requests.map((request) => [request.kind, request.status, request.decision]),
    [
      ["command", "resolved", "accept"],
      ["command", "resolved", "decline"],
    ],
  );
  for (const request of requests) {
    const status = request.decision === "decline" ? "cancelled" : "completed";
    assert.equal(projection.nodes.find((node) => node.id === request.nodeId)?.status, status);
    assert.equal(
      projection.turnItems.find((item) => item.nodeId === request.nodeId)?.status,
      status,
    );
  }
  const approval = projection.turnItems.find((item) => item.type === "approval_request");
  const options = approval?.type === "approval_request" ? (approval.options ?? []) : [];
  assert.includeDeepMembers(
    options.map((option) => option.decision),
    ["accept", "decline"],
  );
  assert.notInclude(
    options.map((option) => option.decision),
    "cancel",
  );

  const decisions = transcript.entries.flatMap((entry) =>
    entry.type === "expect_outbound" &&
    typeof entry.frame === "object" &&
    entry.frame !== null &&
    Reflect.get(entry.frame, "method") === "approval/decide"
      ? [Reflect.get(Reflect.get(entry.frame, "params") as object, "choiceId")]
      : [],
  );
  assert.deepEqual(decisions, ["allow_once", "abort"]);

  const shells = projection.turnItems.filter((item) => item.type === "command_execution");
  const approved = shells.find(
    (item) => item.input.includes(MUSE_PERMISSION_APPROVED_FILE) && item.status === "completed",
  );
  assert.isDefined(approved);
  const itemId = approved.nativeItemRef?.nativeId;
  assert.isDefined(itemId);
  let args: string | undefined;
  for (const entry of transcript.entries) {
    if (entry.type !== "emit_inbound") continue;
    const item = field(field(entry.frame, "params"), "item");
    if (field(item, "itemId") !== itemId) continue;
    const value = field(item, "args");
    if (typeof value === "string") args = value;
  }
  const description = args ? field(JSON.parse(args), "description") : undefined;
  assert.equal(
    approved.description,
    typeof description === "string" && description.trim() ? description : undefined,
  );
  assert.isFalse(
    shells.some(
      (item) =>
        item.type === "command_execution" &&
        item.input.includes(MUSE_PERMISSION_DECLINED_FILE) &&
        item.status === "completed",
    ),
  );
}
